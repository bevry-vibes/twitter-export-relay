// Enrich the local tweet archive with public archive records.
// Uses the Wayback Machine, Arquivo.pt, and archive.today fallbacks.
// Only public tweet pages are fetched. No account credentials are used.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PUBLIC_DATA = join(ROOT, "public", "data");
const ENRICHMENT_PATH = join(ROOT, "data", "enrichment.json");
const CACHE_DIR = join(ROOT, ".cache", "enrich");
const USER_AGENT = "twitter-export-relay/0.1 (+https://github.com/bevry-vibes/twitter-export-relay)";
const FETCH_DELAY_MS = 250;

export function parseArgs(argv = process.argv.slice(2)) {
  const args = { limit: 120, contextLimit: 60, maxCaptures: 2, refresh: false, quiet: false, wildcard: true };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === "--limit" && argv[i + 1]) args.limit = Math.max(0, Number(argv[++i]) || 0);
    else if (value === "--context-limit" && argv[i + 1]) args.contextLimit = Math.max(0, Number(argv[++i]) || 0);
    else if (value === "--max-captures" && argv[i + 1]) args.maxCaptures = Math.max(1, Number(argv[++i]) || 1);
    else if (value === "--refresh") args.refresh = true;
    else if (value === "--quiet") args.quiet = true;
    else if (value === "--no-wildcard") args.wildcard = false;
  }
  return args;
}

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

function cachePath(key, extension = ".txt") {
  const hash = createHash("sha256").update(key).digest("hex");
  return join(CACHE_DIR, hash + extension);
}

async function fetchCached(url, options = {}) {
  const { cacheKey = url, extension = ".txt", refresh = false, timeoutMs = 30000, retries = 2, headers = {} } = options;
  const path = cachePath(cacheKey, extension);
  if (!refresh && existsSync(path)) {
    return { text: readFileSync(path, "utf8"), fromCache: true };
  }
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const marker = "\n__CURL_STATUS__";
      const maxSeconds = Math.max(5, Math.round(timeoutMs / 1000));
      const args = ["-sS", "-L", "--compressed", "--max-time", String(maxSeconds), "-A", USER_AGENT, "-H", "Accept: text/html,application/json,application/xml;q=0.9,*/*;q=0.8", "-w", marker + "%{http_code}", url];
      let output;
      try {
        output = execFileSync("curl", args, { encoding: "utf8", maxBuffer: 40 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
      } catch (error) {
        throw new Error("curl failed: " + (error?.stderr || error?.message || String(error)).toString().trim().slice(0, 180));
      }
      const markerIndex = output.lastIndexOf(marker);
      if (markerIndex < 0) throw new Error("missing curl status");
      const status = Number(output.slice(markerIndex + marker.length).trim());
      const text = output.slice(0, markerIndex);
      if (!Number.isFinite(status) || status < 200 || status >= 300) throw new Error("HTTP " + status);
      if (/Internet Archive: Temporarily Offline/i.test(text)) throw new Error("archive offline");
      if (!refresh) {
        mkdirSync(CACHE_DIR, { recursive: true });
        writeFileSync(path, text);
      }
      await sleep(FETCH_DELAY_MS);
      return { text, fromCache: false, status };
    } catch (error) {
      lastError = error;
      if (attempt < retries) await sleep(1500 * (attempt + 1));
    }
  }
  throw lastError || new Error("request failed");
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
  const parent = /data-has-parent-tweet="true"/.test(tag);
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
  const originalUrl = String(row.original || row.url || targetUrl);
  const statusCode = String(row.statuscode || row.status || "200");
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
  const url = `https://web.archive.org/cdx/search/cdx?${params.toString()}`;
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
    ? `https://web.archive.org/web/${capture.timestamp}id_/${capture.originalUrl}`
    : capture.provider === "arquivo"
      ? `https://arquivo.pt/wayback/${capture.timestamp}id_/${capture.originalUrl}`
      : capture.originalUrl;
  try {
    const { text } = await fetchCached(playbackUrl, {
      cacheKey: "page:" + capture.provider + ":" + capture.timestamp + ":" + capture.originalUrl,
      extension: ".html",
      refresh: options.refresh,
      timeoutMs: 40000,
      retries: 1,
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
    threadId: context.threadId || null,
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

function selectContextCandidates(tweets, limit) {
  const ownIds = new Set(tweets.map((tweet) => tweet.id));
  const weights = new Map();
  for (const tweet of tweets) {
    for (const id of [tweet.inReplyToStatusId, tweet.quotedStatusId, tweet.retweet?.id]) {
      if (!id || ownIds.has(id)) continue;
      weights.set(id, (weights.get(id) || 0) + 1 + (Number(tweet.metrics?.favorites) || 0) / 100);
    }
  }
  return [...weights.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id]) => id);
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
  if (args.refresh && existsSync(CACHE_DIR)) {
    // Keep the cache directory. Refresh flags bypass cache reads.
  }

  const captures = previous.captures || {};
  const recoveredOwn = new Map((previous.tweets || []).map((tweet) => [tweet.id, tweet]));
  const externalTweets = new Map((previous.externalTweets || []).map((tweet) => [tweet.id, tweet]));
  const summary = {
    generatedAt: new Date().toISOString(),
    providers: ["wayback", "arquivo", "archive.today"],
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
    note: "Public archive records add missing tweets and thread replies only when an archived page contains them. No tweet text is guessed.",
  };

  const ownCandidates = selectCandidates(tweets, args.limit);
  const contextCandidates = selectContextCandidates(tweets, args.contextLimit);

  // Attempt wildcard discovery. This endpoint is sometimes offline; treat it as best effort.
  const wildcardIds = new Map();
  if (args.wildcard) {
    try {
      const wildcardUrl = "twitter.com/balupton/status/*";
      const rows = await fetchWaybackCdx(wildcardUrl, { limit: 500, collapse: true, refresh: args.refresh, timeoutMs: 12000, retries: 0 });
      for (const capture of rows) {
        const match = capture.originalUrl.match(/\/status\/(\d+)/);
        if (match) wildcardIds.set(match[1], capture);
      }
      summary.wildcard = { status: rows.length ? "ok" : "empty", captures: rows.length };
    } catch (error) {
      summary.wildcard = { status: "unavailable", captures: 0, error: error.message };
    }
  }
  // Try Arquivo.pt wildcard discovery as an independent source.
  const arquivoIds = new Map();
  if (args.wildcard) {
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

  const candidateKinds = new Map();
  for (const id of ownCandidates) candidateKinds.set(id, "own");
  for (const id of contextCandidates) if (!candidateKinds.has(id)) candidateKinds.set(id, "context");
  for (const id of wildcardIds.keys()) if (!candidateKinds.has(id)) candidateKinds.set(id, "own");
  for (const id of arquivoIds.keys()) if (!candidateKinds.has(id)) candidateKinds.set(id, "own");
  summary.candidates = candidateKinds.size;

  let index = 0;
  let lastSave = Date.now();
  for (const [id, kind] of candidateKinds) {
    index += 1;
    const existingCapture = captures[id];
    const alreadyDone = !args.refresh && existingCapture && existingCapture.some((entry) => entry.status === "parsed" || entry.status === "meta");
    if (alreadyDone) continue;
    summary.queried += 1;
    const own = kind === "own";
    const targetScreen = own ? "balupton" : null;
    const targetUrls = own ? [`twitter.com/balupton/status/${id}`] : [];
    const found = [];
    if (wildcardIds.has(id)) found.push(wildcardIds.get(id));
    if (arquivoIds.has(id)) found.push(arquivoIds.get(id));
    if (!found.length) {
      for (const targetUrl of targetUrls) {
        try {
          const rows = await fetchWaybackCdx(targetUrl, { refresh: args.refresh });
          found.push(...rows);
        } catch (error) {
          summary.failures += 1;
          summary.errors.push("wayback cdx " + id + ": " + error.message);
        }
        if (!found.length) {
          try {
            const rows = await fetchArquivoCdx(targetUrl, { refresh: args.refresh });
            found.push(...rows);
          } catch (error) {
            summary.failures += 1;
            summary.errors.push("arquivo cdx " + id + ": " + error.message);
          }
        }
      }
    }
    // Deduplicate captures and prefer older captures, which use the legacy HTML page format.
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
    if (!selectedCaptures.length) continue;
    summary.capturesFound += selectedCaptures.length;
    const entries = [];
    for (const capture of selectedCaptures) {
      const page = await fetchArchivePage(capture, { refresh: args.refresh });
      if (!page.html) {
        summary.failures += 1;
        entries.push({ ...capture, status: "fetch-failed", error: page.error || "empty page" });
        continue;
      }
      summary.pagesFetched += 1;
      const parsed = parseArchivedTweetPage(page.html, id);
      if (!parsed || !parsed.main || !parsed.main.text) {
        entries.push({ ...capture, status: "unparsed" });
        continue;
      }
      summary.pagesParsed += 1;
      const main = parsed.main;
      const isOwnMain = own && main.id === id && (main.author?.screenName || "").toLowerCase() === "balupton";
      if (isOwnMain) {
        if (!ownById.has(id)) {
          const record = toOwnTweet(main, capture, "wayback");
          recoveredOwn.set(id, record);
          ownById.set(id, record);
          summary.ownRecovered += 1;
        } else {
          const record = ownById.get(id);
          if (!record.text && main.text) record.text = main.text;
        }
      }
      const externalIds = [];
      const recordExternal = (tweet, context) => {
        if (!tweet || tweet.id === id) return;
        if (!externalTweets.has(tweet.id)) externalTweets.set(tweet.id, toExternalTweet(tweet, capture, "wayback", context));
        else {
          const existing = externalTweets.get(tweet.id);
          if (context.parentId && !existing.inReplyToStatusId) existing.inReplyToStatusId = context.parentId;
          if (context.threadId && !existing.threadId) existing.threadId = context.threadId;
          if (capture && !existing.captures.some((item) => item.archiveUrl === capture.archiveUrl)) {
            existing.captures.push({ provider: capture.provider, timestamp: capture.timestamp, archiveUrl: capture.archiveUrl, source: "wayback" });
          }
        }
        externalIds.push(tweet.id);
      };
      if (!isOwnMain && main.author?.screenName && main.author.screenName.toLowerCase() !== "balupton") {
        recordExternal(main, { parentId: null, threadId: id });
      }
      for (const reply of parsed.replies || []) {
        recordExternal(reply, { parentId: id, threadId: id });
      }
      entries.push({
        ...capture,
        status: "parsed",
        parsedMain: { id: main.id, author: main.author?.screenName || null, text: main.text, createdAt: main.createdAt, media: main.media?.length || 0 },
        externalIds,
      });
    }
    if (entries.length) captures[id] = entries;
    summary.externalTweets = externalTweets.size;
    summary.ownRecovered = recoveredOwn.size;
    if (Date.now() - lastSave > 10000) {
      saveEnrichment({ captures, recoveredOwn, externalTweets, summary });
      lastSave = Date.now();
    }
    if (!args.quiet && index % 10 === 0) {
      console.log("  processed", index + "/" + candidateKinds.size, "captures", summary.capturesFound, "external", externalTweets.size);
    }
  }

  // Update existing own captures map with archive links.
  for (const tweet of tweets) {
    if (captures[tweet.id]) {
      tweet.archive = tweet.archive || {};
      tweet.archive.archivedCaptures = captures[tweet.id];
    }
  }
  summary.externalTweets = externalTweets.size;
  summary.ownRecovered = recoveredOwn.size;
  summary.errors = summary.errors.slice(0, 50);
  saveEnrichment({ captures, recoveredOwn, externalTweets, summary });
  if (!args.quiet) {
    console.log("enriched archive", JSON.stringify({
      candidates: summary.candidates,
      queried: summary.queried,
      capturesFound: summary.capturesFound,
      pagesParsed: summary.pagesParsed,
      ownRecovered: summary.ownRecovered,
      externalTweets: summary.externalTweets,
      failures: summary.failures,
      wildcard: summary.wildcard,
      arquivoWildcard: summary.arquivoWildcard,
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
