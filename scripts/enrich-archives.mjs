// Enrich the local tweet archive with public archive records.
// Uses the Wayback Machine, Arquivo.pt, and archive.today fallbacks.
// Only public tweet pages are fetched. No account credentials are used.

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PUBLIC_DATA = join(ROOT, "public", "data");
const ENRICHMENT_PATH = join(ROOT, "data", "enrichment.json");
const CACHE_DIR = join(ROOT, ".cache", "enrich");
const USER_AGENT = "twitter-export-relay/0.1 (+https://github.com/bevry-vibes/twitter-export-relay)";
const FETCH_DELAY_MS = 200;

let stopRequested = false;

function archiveFetchUrl(url) {
  const proxy = process.env.WAYBACK_PROXY_URL;
  if (!proxy) return url;
  const separator = proxy.includes("?") ? "&" : "?";
  return proxy + separator + "url=" + encodeURIComponent(url);
}

export function parseArgs(argv = process.argv.slice(2)) {
  const args = {
    limit: 120,
    contextLimit: 60,
    maxCaptures: 2,
    refresh: false,
    quiet: false,
    wildcard: true,
    apiLimit: 60,
    apiMaxPages: 2,
    fxStatusLimit: 100,
    concurrency: 8,
    all: false,
    skipArchives: false,
    skipFxStatus: false,
    skipConversations: false,
    withArquivo: false,
    archiveLive: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === "--limit" && argv[i + 1]) args.limit = Math.max(0, Number(argv[++i]) || 0);
    else if (value === "--context-limit" && argv[i + 1]) args.contextLimit = Math.max(0, Number(argv[++i]) || 0);
    else if (value === "--max-captures" && argv[i + 1]) args.maxCaptures = Math.max(1, Number(argv[++i]) || 1);
    else if (value === "--refresh") args.refresh = true;
    else if (value === "--quiet") args.quiet = true;
    else if (value === "--no-wildcard") args.wildcard = false;
    else if (value === "--api-limit" && argv[i + 1]) args.apiLimit = Math.max(0, Number(argv[++i]) || 0);
    else if (value === "--api-max-pages" && argv[i + 1]) args.apiMaxPages = Math.max(1, Number(argv[++i]) || 1);
    else if (value === "--fx-status-limit" && argv[i + 1]) args.fxStatusLimit = Math.max(0, Number(argv[++i]) || 0);
    else if (value === "--concurrency" && argv[i + 1]) args.concurrency = Math.max(1, Math.min(24, Number(argv[++i]) || 8));
    else if (value === "--all") args.all = true;
    else if (value === "--skip-archives") args.skipArchives = true;
    else if (value === "--skip-fx-status") args.skipFxStatus = true;
    else if (value === "--skip-conversations") args.skipConversations = true;
    else if (value === "--with-arquivo") args.withArquivo = true;
    else if (value === "--archive-live") args.archiveLive = true;
  }
  return args;
}

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

function cachePath(key, extension = ".txt") {
  const hash = createHash("sha256").update(key).digest("hex");
  return join(CACHE_DIR, hash + extension);
}

async function fetchCached(url, options = {}) {
  const {
    cacheKey = url,
    extension = ".txt",
    refresh = false,
    timeoutMs = 30000,
    retries = 2,
    allowedStatuses = [],
    delayMs = FETCH_DELAY_MS,
  } = options;
  const path = cachePath(cacheKey, extension);
  if (!refresh && existsSync(path)) {
    return { text: readFileSync(path, "utf8"), fromCache: true, status: null };
  }
  if (stopRequested) throw new Error("rate limit stop");
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const marker = "\n__CURL_STATUS__";
      const maxSeconds = Math.max(5, Math.round(timeoutMs / 1000));
      const args = ["-sS", "-L", "--compressed", "--max-time", String(maxSeconds), "-A", USER_AGENT, "-H", "Accept: text/html,application/json,application/xml;q=0.9,*/*;q=0.8", "-w", marker + "%{http_code}", url];
      let output;
      try {
        const result = await execFileAsync("curl", args, { encoding: "utf8", maxBuffer: 40 * 1024 * 1024 });
        output = result.stdout;
      } catch (error) {
        const detail = error?.stderr || error?.stdout || error?.message || String(error);
        throw new Error("curl failed: " + String(detail).toString().trim().slice(0, 180));
      }
      const markerIndex = output.lastIndexOf(marker);
      if (markerIndex < 0) throw new Error("missing curl status");
      const status = Number(output.slice(markerIndex + marker.length).trim());
      const text = output.slice(0, markerIndex);
      if (!Number.isFinite(status)) throw new Error("invalid HTTP status");
      if (status === 429 && process.env.WAYBACK_STOP_ON_429 === "1") {
        throw new Error("HTTP 429 rate limited");
      }
      const ok = status >= 200 && status < 300;
      if (!ok && !allowedStatuses.includes(status)) throw new Error("HTTP " + status);
      if (/Internet Archive: Temporarily Offline/i.test(text)) throw new Error("archive offline");
      if (!refresh) {
        mkdirSync(CACHE_DIR, { recursive: true });
        writeFileSync(path, text);
      }
      if (delayMs > 0) await sleep(delayMs);
      return { text, fromCache: false, status };
    } catch (error) {
      lastError = error;
      if (attempt < retries) {
        const rateLimited = /HTTP 429/.test(String(error?.message || error));
        await sleep(rateLimited ? 15000 * (attempt + 1) : 1500 * (attempt + 1));
      }
    }
  }
  if (lastError && process.env.WAYBACK_STOP_ON_429 === "1" && /HTTP 429/.test(String(lastError.message || ""))) {
    stopRequested = true;
  }
  throw lastError || new Error("request failed");
}

async function mapPool(items, concurrency, worker) {
  let nextIndex = 0;
  const list = Array.from(items);
  const count = Math.max(1, Math.min(Number(concurrency) || 1, list.length || 1));
  const runners = Array.from({ length: count }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= list.length) return;
      await worker(list[index], index);
    }
  });
  await Promise.all(runners);
}

export function decodeHtml(value) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return String(value ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith("#x")) return String.fromCodePoint(parseInt(lower.slice(2), 16));
    if (lower.startsWith("#")) return String.fromCodePoint(parseInt(lower.slice(1), 10));
    return Object.prototype.hasOwnProperty.call(named, lower) ? named[lower] : match;
  });
}

function stripTags(html) {
  return decodeHtml(String(html || "")
    .replace(/<img[^>]*class="[^"]*(?:Emoji|emoji)[^"]*"[^>]*alt="([^"]*)"[^>]*>/gi, "$1")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li)>/gi, "\n")
    .replace(/<[^>]+>/g, ""))
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeIso(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function extractLegacyTweet(block, tag) {
  const idMatch = tag.match(/data-tweet-id="(\d+)"/);
  if (!idMatch) return null;
  const id = idMatch[1];
  const screenName = (tag.match(/data-screen-name="([^"]*)"/) || [])[1] || null;
  const name = decodeHtml((tag.match(/data-name="([^"]*)"/) || [])[1] || "");
  const userId = (tag.match(/data-user-id="([^"]*)"/) || [])[1] || null;
  const conversationId = (tag.match(/data-conversation-id="(\d+)"/) || block.match(/data-conversation-id="(\d+)"/) || [])[1] || null;
  const textMatch = block.match(/<p[^>]*class="[^"]*js-tweet-text[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
  const text = textMatch ? stripTags(textMatch[1]) : "";
  const timeMsMatch = block.match(/data-time-ms="(\d+)"/);
  const timeSecMatch = block.match(/data-time="(\d+)"/);
  const titleMatch = block.match(/title="([^"]*(?:AM|PM)[^"]*\d{4})"/i);
  let createdAt = null;
  if (timeMsMatch) createdAt = normalizeIso(Number(timeMsMatch[1]));
  else if (timeSecMatch) createdAt = normalizeIso(Number(timeSecMatch[1]) * 1000);
  else if (titleMatch) {
    const cleaned = titleMatch[1].replace(/\s+-\s+/, " ");
    createdAt = normalizeIso(cleaned);
  }
  const mediaUrls = new Set();
  for (const match of block.matchAll(/https?:\/\/pbs\.twimg\.com\/media\/[A-Za-z0-9_-]+\.[A-Za-z0-9]+/g)) mediaUrls.add(match[0]);
  for (const match of block.matchAll(/data-image-url="([^"]+)"/g)) {
    const url = decodeHtml(match[1]);
    if (/pbs\.twimg\.com\/media\//.test(url)) mediaUrls.add(url);
  }
  const media = [...mediaUrls].map((url) => {
    const keyMatch = url.split("?")[0].match(/\/([^/]+?)(\.[A-Za-z0-9]+)$/);
    return {
      id: null,
      type: /\.(mp4|mov|webm)$/i.test(url) ? "video" : "photo",
      url: url.split("?")[0],
      mediaKey: keyMatch ? keyMatch[1] : null,
      ext: keyMatch ? keyMatch[2].toLowerCase() : "",
      expandedUrl: null,
      displayUrl: null,
    };
  });
  const parent = /data-(?:has-parent-tweet|is-reply-to)="true"/.test(tag);
  return {
    id,
    author: {
      id: userId,
      screenName,
      name,
    },
    createdAt,
    text,
    media,
    url: screenName ? `https://twitter.com/${screenName}/status/${id}` : `https://twitter.com/i/status/${id}`,
    hasParent: parent,
    conversationId,
  };
}

export function parseLegacyTweetPage(html, requestedId = null) {
  const matches = [...html.matchAll(/<div[^>]*\bdata-tweet-id="(\d+)"[^>]*>/g)];
  const tweets = [];
  const seen = new Set();
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    const start = match.index;
    const end = index + 1 < matches.length ? matches[index + 1].index : html.length;
    const block = html.slice(start, end);
    const tweet = extractLegacyTweet(block, match[0]);
    if (!tweet || !tweet.text || seen.has(tweet.id)) continue;
    seen.add(tweet.id);
    tweets.push(tweet);
  }
  if (!tweets.length) return null;
  const main = requestedId ? tweets.find((tweet) => tweet.id === requestedId) || null : tweets[0];
  const replies = main ? tweets.filter((tweet) => tweet.id !== main.id) : tweets.slice(1);
  return { main, replies, all: tweets };
}

export function parseMetaTweetPage(html, requestedId = null) {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtml(titleMatch[1]).trim() : "";
  const descriptionMatch = html.match(/<meta[^>]+(?:property|name)="(?:og:description|twitter:description|description)"[^>]+content="([^"]*)"/i)
    || html.match(/<meta[^>]+content="([^"]*)"[^>]+(?:property|name)="(?:og:description|twitter:description|description)"/i);
  const imageMatch = html.match(/<meta[^>]+(?:property|name)="(?:og:image|twitter:image)"[^>]+content="([^"]*)"/i);
  const titleTweet = title.match(/^(.+?) on (?:Twitter|X):\s*["“]([\s\S]*)["”]$/i);
  const authorMatch = title.match(/^(.+?) \(@([A-Za-z0-9_]+)\)/);
  let text = "";
  if (titleTweet) text = decodeHtml(titleTweet[2]);
  else if (descriptionMatch) text = decodeHtml(descriptionMatch[1]);
  if (!text) return null;
  const media = imageMatch ? [{
    id: null,
    type: "photo",
    url: decodeHtml(imageMatch[1]).split("?")[0],
    mediaKey: null,
    ext: "",
    expandedUrl: null,
    displayUrl: null,
  }] : [];
  return {
    main: {
      id: requestedId,
      author: {
        id: null,
        screenName: authorMatch ? authorMatch[2] : "balupton",
        name: titleTweet ? decodeHtml(titleTweet[1]) : "Benjamin Lupton",
      },
      createdAt: null,
      text,
      media,
      url: requestedId ? `https://twitter.com/balupton/status/${requestedId}` : null,
      hasParent: false,
    },
    replies: [],
    all: [],
  };
}

export function parseArchivedTweetPage(html, requestedId = null) {
  return parseLegacyTweetPage(html, requestedId) || parseMetaTweetPage(html, requestedId);
}

function normalizeCaptureRow(provider, row, targetUrl) {
  const timestamp = String(row.timestamp || row[0] || "");
  const originalUrl = String(row.original || row.url || row[1] || targetUrl);
  const statusCode = String(row.statuscode || row.status || row[2] || "200");
  if (!timestamp || !originalUrl) return null;
  if (statusCode !== "200" && statusCode !== "-") return null;
  const archiveUrl = provider === "wayback"
    ? `https://web.archive.org/web/${timestamp}/${originalUrl}`
    : provider === "arquivo"
      ? `https://arquivo.pt/wayback/${timestamp}/${originalUrl}`
      : originalUrl;
  return { provider, timestamp, originalUrl, archiveUrl };
}

async function fetchWaybackCdx(targetUrl, options = {}) {
  const params = new URLSearchParams({
    url: targetUrl,
    output: "json",
    fl: "timestamp,original,statuscode,mimetype",
    filter: "statuscode:200",
    limit: String(options.limit || 20),
  });
  if (options.collapse) params.set("collapse", "urlkey");
  const url = archiveFetchUrl(`http://web.archive.org/cdx/search/cdx?${params.toString().replace(/\*/g, "%2A")}`);
  const { text } = await fetchCached(url, { cacheKey: "cdx:wayback:" + targetUrl + ":" + (options.limit || 20), extension: ".json", refresh: options.refresh, timeoutMs: options.timeoutMs || 20000, retries: options.retries ?? 0 });
  if (!text.trim().startsWith("[")) throw new Error("Wayback CDX non-JSON response");
  const rows = JSON.parse(text);
  if (!Array.isArray(rows) || rows.length <= 1) return [];
  return rows.slice(1).map((row) => normalizeCaptureRow("wayback", row, targetUrl)).filter(Boolean);
}

async function fetchArquivoCdx(targetUrl, options = {}) {
  const params = new URLSearchParams({ url: targetUrl, output: "json", filter: "statuscode:200" });
  const url = `https://arquivo.pt/wayback/cdx?${params.toString()}`;
  const { text } = await fetchCached(url, { cacheKey: "cdx:arquivo:" + targetUrl, extension: ".json", refresh: options.refresh, timeoutMs: 30000, retries: 1 });
  const trimmed = text.trim();
  if (!trimmed) return [];
  let rows = [];
  if (trimmed.startsWith("[")) {
    rows = JSON.parse(trimmed);
  } else {
    rows = trimmed.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  }
  return rows.map((row) => normalizeCaptureRow("arquivo", row, targetUrl)).filter(Boolean);
}

async function fetchArchivePage(capture, options = {}) {
  const playbackUrl = capture.provider === "wayback"
    ? `http://web.archive.org/web/${capture.timestamp}id_/${capture.originalUrl}`
    : capture.provider === "arquivo"
      ? `https://arquivo.pt/wayback/${capture.timestamp}id_/${capture.originalUrl}`
      : capture.originalUrl;
  const fetchUrl = capture.provider === "wayback" ? archiveFetchUrl(playbackUrl) : playbackUrl;
  try {
    const { text } = await fetchCached(fetchUrl, {
      cacheKey: "page:" + capture.provider + ":" + capture.timestamp + ":" + capture.originalUrl,
      extension: ".html",
      refresh: options.refresh,
      timeoutMs: 40000,
      retries: 2,
    });
    return { html: text, playbackUrl };
  } catch (error) {
    return { html: null, playbackUrl, error: error.message };
  }
}

function mediaFromTweet(tweet) {
  return (tweet.media || []).map((item) => ({
    id: item.id || null,
    type: item.type || "photo",
    url: item.url || null,
    mediaKey: item.mediaKey || null,
    ext: item.ext || "",
    expandedUrl: item.expandedUrl || null,
    displayUrl: item.displayUrl || null,
  }));
}

function toExternalTweet(tweet, capture, source, context = {}) {
  return {
    id: tweet.id,
    source: source || "wayback",
    author: {
      id: tweet.author?.id || null,
      screenName: tweet.author?.screenName || null,
      name: tweet.author?.name || "",
    },
    createdAt: tweet.createdAt || null,
    text: tweet.text,
    media: mediaFromTweet(tweet),
    url: tweet.url,
    hasParent: Boolean(tweet.hasParent),
    inReplyToStatusId: context.parentId || null,
    inReplyToScreenName: context.parentScreen || null,
    threadId: context.threadId || null,
    conversationId: tweet.conversationId || context.threadId || null,
    captures: capture ? [{
      provider: capture.provider,
      timestamp: capture.timestamp,
      archiveUrl: capture.archiveUrl,
      source,
    }] : [],
  };
}

function toOwnTweet(tweet, capture, source) {
  return {
    id: tweet.id,
    createdAt: tweet.createdAt || null,
    text: tweet.text,
    lang: null,
    source: null,
    sourceUrl: null,
    favoriteCount: 0,
    retweetCount: 0,
    possiblySensitive: false,
    isRetweet: false,
    retweet: null,
    inReplyToStatusId: null,
    inReplyToUserId: null,
    inReplyToScreenName: null,
    quotedStatusId: null,
    quotedScreenName: null,
    hashtags: [],
    mentions: [],
    urls: [],
    media: mediaFromTweet(tweet),
    metrics: { favorites: 0, retweets: 0 },
    entities: { hashtags: [], mentions: [], urls: [] },
    raw: { recoveredFromArchive: true },
    captures: capture ? [{
      provider: capture.provider,
      timestamp: capture.timestamp,
      archiveUrl: capture.archiveUrl,
      source,
    }] : [],
  };
}

function selectCandidates(tweets, limit) {
  if (limit <= 0) return [];
  const scored = tweets
    .filter((tweet) => !tweet.archive?.recoveredFromArchives)
    .map((tweet) => ({
      tweet,
      score: (Number(tweet.metrics?.favorites) || 0) * 5
        + (Number(tweet.metrics?.retweets) || 0) * 3
        + (tweet.media?.length ? 2 : 0)
        + (tweet.inReplyToStatusId ? 1 : 0),
    }))
    .sort((a, b) => b.score - a.score || String(b.tweet.createdAt || "").localeCompare(String(a.tweet.createdAt || "")));
  const selected = [];
  const seen = new Set();
  // Top by engagement.
  for (const row of scored.slice(0, limit)) {
    if (seen.has(row.tweet.id)) continue;
    seen.add(row.tweet.id);
    selected.push(row.tweet.id);
  }
  // Add a spread across years so the archive is not only high-engagement tweets.
  const byYear = new Map();
  for (const tweet of tweets) {
    const year = String(tweet.createdAt || "").slice(0, 4);
    if (!year) continue;
    if (!byYear.has(year)) byYear.set(year, []);
    byYear.get(year).push(tweet);
  }
  for (const [year, list] of byYear) {
    list.sort((a, b) => (Number(b.metrics?.favorites) || 0) - (Number(a.metrics?.favorites) || 0));
    for (const tweet of list.slice(0, 2)) {
      if (seen.has(tweet.id)) continue;
      seen.add(tweet.id);
      selected.push(tweet.id);
    }
  }
  return selected;
}

function parseFxDate(status) {
  if (status.created_timestamp) {
    const ms = Number(status.created_timestamp) * 1000;
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return normalizeIso(status.created_at);
}

function fxMedia(status) {
  const media = [];
  const source = status.media || {};
  const photos = Array.isArray(source.photos) ? source.photos : [];
  const videos = Array.isArray(source.videos) ? source.videos : [];
  for (const photo of photos) {
    const url = photo.url || photo.url_original || null;
    if (!url) continue;
    const clean = String(url).split("?")[0];
    const match = clean.match(/\/([^/]+?)(\.[A-Za-z0-9]+)$/);
    media.push({
      id: null,
      type: "photo",
      url: clean,
      mediaKey: match ? match[1] : null,
      ext: match ? match[2].toLowerCase() : "",
      expandedUrl: null,
      displayUrl: null,
      altText: photo.altText || photo.alt_text || null,
    });
  }
  for (const video of videos) {
    const url = video.url || video.thumbnail_url || null;
    if (!url) continue;
    media.push({
      id: null,
      type: "video",
      url: String(url).split("?")[0],
      mediaKey: null,
      ext: ".mp4",
      expandedUrl: null,
      displayUrl: null,
      videoInfo: video.url ? { durationMs: video.duration_millis || null, variants: [{ contentType: "video/mp4", bitrate: video.bitrate || null, url: video.url }] } : null,
    });
  }
  return media;
}

function fxParent(status) {
  const replyingTo = status.replying_to;
  if (replyingTo && typeof replyingTo === "object") {
    return {
      id: replyingTo.status ? String(replyingTo.status) : null,
      screenName: replyingTo.screen_name || null,
    };
  }
  if (typeof replyingTo === "string" && replyingTo) {
    return {
      id: status.replying_to_status ? String(status.replying_to_status) : null,
      screenName: replyingTo,
    };
  }
  if (status.replying_to_status) {
    return { id: String(status.replying_to_status), screenName: null };
  }
  return { id: null, screenName: null };
}

function fxStatusToExternal(status, context = {}) {
  const author = status.author || {};
  const screenName = author.screen_name || context.screenName || null;
  const parent = fxParent(status);
  const parentId = parent.id || context.parentId || null;
  const parentScreen = parent.screenName || context.parentScreen || null;
  const url = status.url || (screenName ? "https://twitter.com/" + screenName + "/status/" + status.id : null);
  return {
    id: String(status.id),
    author: {
      id: author.id != null ? String(author.id) : null,
      screenName,
      name: author.name || "",
      avatar: author.avatar_url || null,
    },
    createdAt: parseFxDate(status),
    text: String(status.text || ""),
    media: fxMedia(status),
    url,
    hasParent: Boolean(parentId),
    inReplyToStatusId: parentId,
    inReplyToScreenName: parentScreen,
    threadId: context.threadId || null,
    conversationId: context.threadId || null,
    metrics: {
      favorites: Number(status.likes) || 0,
      retweets: Number(status.reposts ?? status.retweets) || 0,
      replies: Number(status.replies) || 0,
      quotes: Number(status.quotes) || 0,
    },
    source: "fxtwitter",
    captures: url ? [{
      provider: "fxtwitter",
      timestamp: new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14),
      archiveUrl: url,
      source: "fxtwitter",
    }] : [],
  };
}

function mergeExternalTweet(externalTweets, record) {
  if (!record || !record.id || !record.text) return { added: false, updated: false };
  const existing = externalTweets.get(record.id);
  if (!existing) {
    externalTweets.set(record.id, record);
    return { added: true, updated: false };
  }
  let updated = false;
  existing.author = existing.author || {};
  for (const key of ["id", "screenName", "name", "avatar"]) {
    if (!existing.author[key] && record.author && record.author[key]) {
      existing.author[key] = record.author[key];
      updated = true;
    }
  }
  for (const key of ["createdAt", "url", "inReplyToStatusId", "inReplyToScreenName", "threadId", "conversationId", "source"]) {
    if (!existing[key] && record[key]) {
      existing[key] = record[key];
      updated = true;
    }
  }
  if (!existing.text && record.text) {
    existing.text = record.text;
    updated = true;
  }
  if (!existing.hasParent && record.hasParent) {
    existing.hasParent = true;
    updated = true;
  }
  if (record.media && record.media.length && !(existing.media && existing.media.length)) {
    existing.media = record.media;
    updated = true;
  }
  if (record.metrics) {
    existing.metrics = existing.metrics || {};
    for (const [key, value] of Object.entries(record.metrics)) {
      if (Number(existing.metrics[key] || 0) === 0 && Number(value || 0) !== 0) {
        existing.metrics[key] = value;
        updated = true;
      }
    }
  }
  existing.captures = Array.isArray(existing.captures) ? existing.captures : [];
  for (const capture of record.captures || []) {
    const duplicate = existing.captures.some((item) => item.provider === capture.provider && item.archiveUrl === capture.archiveUrl);
    if (!duplicate) {
      existing.captures.push(capture);
      updated = true;
    }
  }
  return { added: false, updated };
}

async function fetchFxConversation(seedId, options = {}) {
  const pages = [];
  const seenCursors = new Set();
  const seenStatusIds = new Set();
  let cursor = null;
  for (let page = 0; page < (options.maxPages || 2); page += 1) {
    const params = new URLSearchParams({ ranking_mode: "recency" });
    if (cursor) params.set("cursor", cursor);
    const url = "https://api.fxtwitter.com/2/conversation/" + encodeURIComponent(seedId) + "?" + params.toString();
    const { text } = await fetchCached(url, {
      cacheKey: "fx:conversation:" + url,
      extension: ".json",
      refresh: options.refresh,
      timeoutMs: 30000,
      retries: 1,
      allowedStatuses: [401, 404],
      delayMs: options.delayMs ?? 120,
    });
    let json;
    try { json = JSON.parse(text); } catch { throw new Error("invalid FxTwitter conversation JSON"); }
    pages.push(json);
    if (!json || !json.status || (json.code && json.code !== 200)) break;
    const items = [...(json.thread || []), ...(json.replies || [])];
    let newCount = 0;
    for (const item of items) {
      const itemId = String(item && item.id || "");
      if (itemId && !seenStatusIds.has(itemId)) {
        seenStatusIds.add(itemId);
        newCount += 1;
      }
    }
    const next = json.cursor && json.cursor.bottom ? String(json.cursor.bottom) : null;
    if (!next || next === cursor || seenCursors.has(next)) break;
    if (page > 0 && newCount === 0) break;
    seenCursors.add(next);
    cursor = next;
    if (!Array.isArray(json.replies) || json.replies.length === 0) break;
  }
  return pages;
}

async function enrichFxConversations({ tweets, ownById, externalTweets, contextTargets, summary, args, onProgress }) {
  const seeds = new Map();
  if (!args.skipFxStatus) {
    for (const target of contextTargets) {
      const kind = target.kinds.includes("parent") ? "parent" : "other";
      seeds.set(target.id, { seedId: target.id, kind });
    }
  }
  const presentOwn = tweets
    .filter((tweet) => tweet.archive?.presentInLatest)
    .sort((a, b) => (Number(b.metrics?.favorites) || 0) - (Number(a.metrics?.favorites) || 0));
  for (const tweet of presentOwn) {
    if (!seeds.has(tweet.id)) seeds.set(tweet.id, { seedId: tweet.id, kind: "own-present" });
  }
  let seedList = [...seeds.values()];
  if (!args.all && args.apiLimit >= 0) seedList = seedList.slice(0, args.apiLimit);
  const fxSummary = {
    seeds: seedList.length,
    conversations: 0,
    live: 0,
    pages: 0,
    externalAdded: 0,
    externalUpdated: 0,
    failures: 0,
    missing: 0,
    errors: [],
  };
  let done = 0;
  let lastSave = Date.now();
  const maybeSave = () => {
    done += 1;
    if (!onProgress) return;
    if (done % 25 === 0 || Date.now() - lastSave > 12000) {
      lastSave = Date.now();
      summary.externalTweets = externalTweets.size;
      onProgress();
    }
  };
  await mapPool(seedList, Math.min(args.concurrency, 10), async (seed) => {
    try {
      const pages = await fetchFxConversation(seed.seedId, { maxPages: args.apiMaxPages, refresh: args.refresh });
      if (!pages.length || !pages[0].status) {
        fxSummary.missing += 1;
      } else {
        fxSummary.live += 1;
        fxSummary.conversations += 1;
        fxSummary.pages += pages.length;
      }
      const threadFirst = pages.find((page) => Array.isArray(page.thread) && page.thread.length)?.thread[0];
      const rootThreadId = String(threadFirst?.id || seed.seedId);
      const seenLocal = new Set();
      for (const page of pages) {
        const items = seed.kind === "other"
          ? [page.status].filter(Boolean)
          : [page.status, ...(page.thread || []), ...(page.replies || [])].filter(Boolean);
        for (const status of items) {
          if (!status || !status.id || status.type === "tombstone") continue;
          const id = String(status.id);
          if (seenLocal.has(id)) continue;
          seenLocal.add(id);
          const screenName = status.author && status.author.screen_name ? String(status.author.screen_name).toLowerCase() : "";
          if (!screenName || screenName === "balupton" || ownById.has(id)) continue;
          if (!status.text) continue;
          const inReplies = Array.isArray(page.replies) && page.replies.includes(status);
          const parent = fxParent(status);
          const context = {
            parentId: parent.id || (inReplies ? seed.seedId : null),
            parentScreen: parent.screenName || (inReplies ? null : null),
            threadId: seed.kind === "other" ? null : rootThreadId,
          };
          const record = fxStatusToExternal(status, context);
          const result = mergeExternalTweet(externalTweets, record);
          if (result.added) fxSummary.externalAdded += 1;
          else if (result.updated) fxSummary.externalUpdated += 1;
        }
      }
    } catch (error) {
      fxSummary.failures += 1;
      if (fxSummary.errors.length < 50) fxSummary.errors.push("fxtwitter conversation " + seed.seedId + ": " + error.message);
    }
    maybeSave();
  });
  summary.fxtwitter = fxSummary;
  summary.externalTweets = externalTweets.size;
  if (onProgress) onProgress();
  return fxSummary;
}

function buildContextTargets(tweets) {
  const ownIds = new Set(tweets.map((tweet) => tweet.id));
  const map = new Map();
  const add = (id, screenName, kind, tweet) => {
    if (!id || ownIds.has(id)) return;
    const key = String(id);
    if (!map.has(key)) {
      map.set(key, { id: key, screenName: null, kinds: [], weight: 0, ownTweetIds: [] });
    }
    const row = map.get(key);
    if (screenName && !row.screenName) row.screenName = String(screenName).replace(/^@/, "");
    if (!row.kinds.includes(kind)) row.kinds.push(kind);
    if (tweet && !row.ownTweetIds.includes(tweet.id)) row.ownTweetIds.push(tweet.id);
    row.weight += 1 + (Number(tweet?.metrics?.favorites) || 0) / 100;
  };
  for (const tweet of tweets) {
    if (tweet.inReplyToStatusId) add(tweet.inReplyToStatusId, tweet.inReplyToScreenName, "parent", tweet);
    if (tweet.quotedStatusId) add(tweet.quotedStatusId, tweet.quotedScreenName, "quote", tweet);
    if (tweet.retweet?.id) add(tweet.retweet.id, tweet.retweet.author, "retweet", tweet);
  }
  return [...map.values()].sort((a, b) => b.weight - a.weight || String(b.id).localeCompare(String(a.id)));
}

async function enrichArchives({ candidates, wildcardIds, prefoundCaptures, arquivoIds, ownById, captures, recoveredOwn, externalTweets, summary, args, onProgress }) {
  const list = [...candidates.values()].filter((candidate) => {
    if (args.refresh) return true;
    const existingCapture = captures[candidate.id];
    const alreadyDone = existingCapture && existingCapture.some((entry) => entry.status === "parsed" || entry.status === "meta");
    return !alreadyDone;
  });
  let done = 0;
  let lastSave = Date.now();
  await mapPool(list, args.concurrency, async (candidate) => {
    if (stopRequested) return;
    const { id, kind, screenName } = candidate;
    const own = kind === "own";
    summary.queried += 1;
    try {
      const targetScreen = own ? "balupton" : (screenName || "i");
      const targetUrl = `twitter.com/${targetScreen}/status/${id}`;
      const found = [];
      if (wildcardIds.has(id)) found.push(wildcardIds.get(id));
      if (prefoundCaptures && prefoundCaptures.has(id)) found.push(prefoundCaptures.get(id));
      if (arquivoIds.has(id)) found.push(arquivoIds.get(id));
      if (!found.length) {
        try {
          const rows = await fetchWaybackCdx(targetUrl, { refresh: args.refresh, retries: 2 });
          found.push(...rows);
        } catch (error) {
          summary.failures += 1;
          if (summary.errors.length < 100) summary.errors.push("wayback cdx " + id + ": " + error.message);
        }
        if (!found.length && args.withArquivo) {
          try {
            const rows = await fetchArquivoCdx(targetUrl, { refresh: args.refresh });
            found.push(...rows);
          } catch (error) {
            summary.failures += 1;
            if (summary.errors.length < 100) summary.errors.push("arquivo cdx " + id + ": " + error.message);
          }
        }
      }
      const uniqueFound = [];
      const seenCap = new Set();
      for (const capture of found) {
        const key = capture.provider + ":" + capture.timestamp + ":" + capture.originalUrl;
        if (seenCap.has(key)) continue;
        seenCap.add(key);
        uniqueFound.push(capture);
      }
      uniqueFound.sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
      const selectedCaptures = uniqueFound.slice(0, args.maxCaptures);
      if (selectedCaptures.length) {
        summary.capturesFound += selectedCaptures.length;
        const entries = [];
        for (const capture of selectedCaptures) {
          const page = await fetchArchivePage(capture, { refresh: args.refresh });
          if (!page.html) {
            summary.failures += 1;
            continue;
          }
          summary.pagesFetched += 1;
          const parsed = parseArchivedTweetPage(page.html, id);
          if (!parsed || !parsed.main || !parsed.main.text) {
            continue;
          }
          summary.pagesParsed += 1;
          const main = parsed.main;
          const mainAuthor = (main.author?.screenName || "").toLowerCase();
          const isOwnMain = own && main.id === id && mainAuthor === "balupton";
          if (isOwnMain) {
            if (!ownById.has(id)) {
              if (main.createdAt && main.text) {
                const record = toOwnTweet(main, capture, "wayback");
                recoveredOwn.set(id, record);
                ownById.set(id, record);
                summary.ownRecovered += 1;
              }
            } else {
              const record = ownById.get(id);
              if (!record.text && main.text) record.text = main.text;
            }
          }
          const externalIds = [];
          const recordExternal = (tweet, context = {}) => {
            if (!tweet || tweet.id === id) return;
            if (ownById.has(tweet.id) || (tweet.author?.screenName || "").toLowerCase() === "balupton") return;
            if (!externalTweets.has(tweet.id)) {
              const record = toExternalTweet(tweet, capture, "wayback", context);
              externalTweets.set(tweet.id, record);
            } else {
              const existing = externalTweets.get(tweet.id);
              if (context.parentId && !existing.inReplyToStatusId) existing.inReplyToStatusId = context.parentId;
              if (context.parentScreen && !existing.inReplyToScreenName) existing.inReplyToScreenName = context.parentScreen;
              if (context.threadId && !existing.threadId) existing.threadId = context.threadId;
              if (context.conversationId && !existing.conversationId) existing.conversationId = context.conversationId;
              existing.captures = Array.isArray(existing.captures) ? existing.captures : [];
              if (capture && !existing.captures.some((item) => item.provider === capture.provider && item.archiveUrl === capture.archiveUrl)) {
                existing.captures.push({ provider: capture.provider, timestamp: capture.timestamp, archiveUrl: capture.archiveUrl, source: "wayback" });
              }
            }
            externalIds.push(tweet.id);
          };
          if (!isOwnMain && mainAuthor && mainAuthor !== "balupton") {
            recordExternal(main, { parentId: null, threadId: null, conversationId: main.conversationId || null });
          }
          const focal = own ? ownById.get(id) : null;
          const focalDate = focal?.createdAt || main.createdAt;
          const focalParentId = focal?.inReplyToStatusId || null;
          for (const reply of parsed.replies || []) {
            let parentId = isOwnMain ? id : (main.id || id);
            const threadId = main.conversationId || id;
            if (reply.id === focalParentId) parentId = null;
            else if (own && focalDate && reply.createdAt && String(reply.createdAt) < String(focalDate)) parentId = null;
            recordExternal(reply, { parentId, threadId });
          }
          entries.push({
            ...capture,
            status: "parsed",
            parsedMain: { id: main.id, author: main.author?.screenName || null, text: main.text, createdAt: main.createdAt, media: main.media?.length || 0 },
            externalIds,
          });
        }
        if (entries.length) captures[id] = entries;
      }
    } catch (error) {
      summary.failures += 1;
      if (summary.errors.length < 100) summary.errors.push("archive " + id + ": " + error.message);
    }
    done += 1;
    summary.externalTweets = externalTweets.size;
    summary.ownRecovered = recoveredOwn.size;
    if (!args.quiet && done % 100 === 0) {
      console.log("  archive", done + "/" + list.length, "captures", summary.capturesFound, "external", externalTweets.size);
    }
    if (onProgress && (done % 50 === 0 || Date.now() - lastSave > 15000)) {
      lastSave = Date.now();
      onProgress();
    }
  });
  if (onProgress) onProgress();
}

async function main() {
  const args = parseArgs();
  const tweetsPath = join(PUBLIC_DATA, "tweets.json");
  if (!existsSync(tweetsPath)) throw new Error("Run npm run build first: " + tweetsPath + " is missing");
  const tweets = JSON.parse(readFileSync(tweetsPath, "utf8"));
  const ownById = new Map(tweets.map((tweet) => [tweet.id, tweet]));
  let previous = { captures: {}, tweets: [], externalTweets: [] };
  if (existsSync(ENRICHMENT_PATH)) {
    try { previous = JSON.parse(readFileSync(ENRICHMENT_PATH, "utf8")); } catch {}
  }
  mkdirSync(CACHE_DIR, { recursive: true });

  const previousSummary = previous.summary || {};
  const captures = previous.captures || {};
  for (const [id, entries] of Object.entries(captures)) {
    if (!Array.isArray(entries)) {
      delete captures[id];
      continue;
    }
    const valid = entries.filter((entry) => entry && (entry.status === "parsed" || entry.status === "meta" || !entry.status));
    if (valid.length) captures[id] = valid;
    else delete captures[id];
  }
  const recoveredOwn = new Map((previous.tweets || []).map((tweet) => [tweet.id, tweet]));
  const externalTweets = new Map((previous.externalTweets || []).map((tweet) => [tweet.id, tweet]));
  const summary = {
    generatedAt: new Date().toISOString(),
    providers: ["wayback", "fxtwitter"],
    candidates: 0,
    queried: 0,
    capturesFound: 0,
    pagesFetched: 0,
    pagesParsed: 0,
    ownRecovered: 0,
    externalTweets: 0,
    failures: 0,
    errors: [],
    wildcard: { status: "skipped", captures: 0 },
    archiveToday: { status: "not-attempted" },
    note: "Public archive records add missing tweets and thread replies only when an archived page or the public X API contains them. No tweet text is guessed.",
  };
  if (args.withArquivo) summary.providers.push("arquivo");

  const contextTargets = buildContextTargets(tweets);
  const targetById = new Map(contextTargets.map((target) => [target.id, target]));
  const ownCandidates = args.skipArchives || args.limit <= 0 ? [] : (args.all ? tweets.map((tweet) => tweet.id) : selectCandidates(tweets, args.limit));
  const archiveContextIds = args.skipArchives || args.contextLimit <= 0 && !args.all ? [] : (args.all ? contextTargets.map((target) => target.id) : contextTargets.slice(0, args.contextLimit).map((target) => target.id));

  const saveProgress = () => {
    summary.generatedAt = new Date().toISOString();
    summary.externalTweets = externalTweets.size;
    summary.ownRecovered = recoveredOwn.size;
    saveEnrichment({ captures, recoveredOwn, externalTweets, summary });
  };

  // FxTwitter conversation lookups resolve external targets, ancestors, replies from other accounts, and own present threads.
  if (!args.skipConversations) {
    await enrichFxConversations({
      tweets,
      ownById,
      externalTweets,
      contextTargets,
      summary,
      args,
      onProgress: saveProgress,
    });
  } else if (!summary.fxtwitter) {
    summary.fxtwitter = previousSummary.fxtwitter || { status: "skipped", seeds: 0 };
  }

  // Wayback/CDX archive checks for own tweets and external targets.
  const wildcardIds = new Map();
  const arquivoIds = new Map();
  if (!args.skipArchives && args.wildcard) {
    try {
      const wildcardUrl = "twitter.com/balupton/status/*";
      const rows = await fetchWaybackCdx(wildcardUrl, { limit: 100000, collapse: true, refresh: args.refresh, timeoutMs: 30000, retries: 1 });
      for (const capture of rows) {
        const match = capture.originalUrl.match(/\/status\/(\d+)/);
        if (match) wildcardIds.set(match[1], capture);
      }
      summary.wildcard = { status: rows.length ? "ok" : "empty", captures: rows.length };
    } catch (error) {
      summary.wildcard = { status: "unavailable", captures: 0, error: error.message };
    }
    if (args.withArquivo) {
      try {
        const rows = await fetchArquivoCdx("twitter.com/balupton/status/*", { refresh: args.refresh });
        for (const capture of rows) {
          const match = capture.originalUrl.match(/\/status\/(\d+)/);
          if (match) arquivoIds.set(match[1], capture);
        }
        summary.arquivoWildcard = { status: rows.length ? "ok" : "empty", captures: rows.length };
      } catch (error) {
        summary.arquivoWildcard = { status: "unavailable", captures: 0, error: error.message };
      }
    }
  }

  if (!args.skipArchives) {
    const wildcardComplete = args.wildcard && (summary.wildcard?.status === "ok" || summary.wildcard?.status === "empty");
    const candidateMap = new Map();
    for (const id of ownCandidates) {
      if (wildcardComplete && !wildcardIds.has(id) && !arquivoIds.has(id)) continue;
      candidateMap.set(id, { id, kind: "own", screenName: "balupton" });
    }
    for (const id of wildcardIds.keys()) if (!candidateMap.has(id)) candidateMap.set(id, { id, kind: "own", screenName: "balupton" });
    for (const id of arquivoIds.keys()) if (!candidateMap.has(id)) candidateMap.set(id, { id, kind: "own", screenName: "balupton" });
    let archiveLiveSkipped = 0;
    const contextCandidates = [];
    const screenGroups = new Map();
    for (const id of archiveContextIds) {
      if (candidateMap.has(id)) continue;
      const existing = externalTweets.get(id);
      const isLive = existing && (existing.source === "fxtwitter" || (existing.captures || []).some((capture) => capture.provider === "fxtwitter"));
      if (isLive && !args.archiveLive) {
        archiveLiveSkipped += 1;
        continue;
      }
      const target = targetById.get(id);
      const screenName = target?.screenName || null;
      contextCandidates.push({ id, screenName });
      const key = screenName ? screenName.toLowerCase() : "";
      if (!screenGroups.has(key)) screenGroups.set(key, []);
      screenGroups.get(key).push(id);
    }
    const prefoundCaptures = new Map();
    const completeScreens = new Set();
    const screenGroupList = [...screenGroups.entries()].filter(([key, ids]) => key && ids.length >= 2).sort((a, b) => b[1].length - a[1].length);
    await mapPool(screenGroupList, args.concurrency, async ([key, ids]) => {
      if (stopRequested) return;
      const screenName = (targetById.get(ids[0])?.screenName || key);
      try {
        const rows = await fetchWaybackCdx(`twitter.com/${screenName}/status/*`, {
          limit: 20000,
          collapse: true,
          refresh: args.refresh,
          timeoutMs: 30000,
          retries: 1,
        });
        const matches = new Map();
        for (const capture of rows) {
          const match = capture.originalUrl.match(/\/status\/(\d+)/);
          if (match) matches.set(match[1], capture);
        }
        for (const id of ids) if (matches.has(id)) prefoundCaptures.set(id, matches.get(id));
        if (rows.length < 20000) completeScreens.add(key);
      } catch (error) {
        summary.failures += 1;
        if (summary.errors.length < 100) summary.errors.push("wayback cdx screen " + screenName + ": " + error.message);
      }
    });
    let archiveScreenResolved = 0;
    let archiveNoCapture = 0;
    for (const item of contextCandidates) {
      const key = item.screenName ? item.screenName.toLowerCase() : "";
      if (completeScreens.has(key)) {
        if (prefoundCaptures.has(item.id)) archiveScreenResolved += 1;
        else {
          archiveNoCapture += 1;
          continue;
        }
      }
      candidateMap.set(item.id, { id: item.id, kind: "context", screenName: item.screenName });
    }
    summary.candidates = candidateMap.size;
    summary.archiveLiveSkipped = archiveLiveSkipped;
    summary.archiveScreenResolved = archiveScreenResolved;
    summary.archiveNoCapture = archiveNoCapture;
    await enrichArchives({
      candidates: candidateMap,
      wildcardIds,
      prefoundCaptures,
      arquivoIds,
      ownById,
      captures,
      recoveredOwn,
      externalTweets,
      summary,
      args,
      onProgress: saveProgress,
    });
  }

  for (const tweet of tweets) {
    if (captures[tweet.id]) {
      tweet.archive = tweet.archive || {};
      tweet.archive.archivedCaptures = captures[tweet.id];
    }
  }
  summary.externalTweets = externalTweets.size;
  summary.ownRecovered = recoveredOwn.size;
  summary.failures = (summary.failures || 0);
  summary.errors = (summary.errors || []).slice(0, 100);
  saveProgress();
  if (!args.quiet) {
    console.log("enriched archive", JSON.stringify({
      candidates: summary.candidates,
      archiveLiveSkipped: summary.archiveLiveSkipped,
      archiveScreenResolved: summary.archiveScreenResolved,
      archiveNoCapture: summary.archiveNoCapture,
      queried: summary.queried,
      capturesFound: summary.capturesFound,
      pagesParsed: summary.pagesParsed,
      ownRecovered: summary.ownRecovered,
      externalTweets: summary.externalTweets,
      failures: summary.failures,
      wildcard: summary.wildcard,
      arquivoWildcard: summary.arquivoWildcard,
      fxtwitter: summary.fxtwitter,
    }));
  }
}

function saveEnrichment({ captures, recoveredOwn, externalTweets, summary }) {
  mkdirSync(join(ROOT, "data"), { recursive: true });
  const payload = {
    generatedAt: new Date().toISOString(),
    summary,
    captures,
    tweets: [...recoveredOwn.values()],
    externalTweets: [...externalTweets.values()],
  };
  writeFileSync(ENRICHMENT_PATH, JSON.stringify(payload, null, 2) + "\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
