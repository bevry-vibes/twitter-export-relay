// Build the normalized public tweet archive from local Twitter exports.
// Reads tweet files only. Never reads direct-message files.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, rmSync, statSync, copyFileSync } from "node:fs";
import { join, resolve, basename, extname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { inflateRawSync } from "node:zlib";
import { isShortUrl, trimUrlToken } from "./resolve-links.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PUBLIC_DATA = join(ROOT, "public", "data");
const PUBLIC_MEDIA = join(ROOT, "public", "media");
const ENRICHMENT_PATH = join(ROOT, "data", "enrichment.json");
const URL_EXPANSIONS_PATH = join(ROOT, "data", "url-expansions.json");
const DEFAULT_SOCIAL_EXPORT_DIR = join(homedir(), "Social");
const FALLBACK_EXPORT_DIRS = [
  join(DEFAULT_SOCIAL_EXPORT_DIR, "archives", "twitter"),
  "/Volumes/Faro/Documents/Archive/Twitter",
  "/Volumes/Faro/Documents2/Twitter",
];
const AUTHOR = {
  id: "49753661",
  screenName: "balupton",
  name: "Benjamin Lupton",
};
// Cloudflare Workers static assets cap each file at 25 MiB.
const MAX_WORKER_ASSET_BYTES = 25 * 1024 * 1024;

export function socialExportSources(socialDir = process.env.SOCIAL_EXPORT_DIR || DEFAULT_SOCIAL_EXPORT_DIR) {
  const root = resolve(socialDir);
  const manifestPath = join(root, "manifest.json");
  if (!existsSync(manifestPath)) return [];
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    return [];
  }
  const units = Array.isArray(manifest.units) ? manifest.units : [];
  return units
    .filter((unit) => unit && unit.platform === "twitter" && typeof unit.path === "string")
    .map((unit) => resolve(root, unit.path))
    .filter((entry) => existsSync(entry));
}

export function parseArgs(argv = process.argv.slice(2)) {
  const args = { exports: [], skipMedia: false, quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i];
    if (value === "--exports" && argv[i + 1]) {
      args.exports.push(resolve(argv[++i]));
    } else if (value.startsWith("--exports=")) {
      args.exports.push(resolve(value.slice("--exports=".length)));
    } else if (value === "--skip-media") {
      args.skipMedia = true;
    } else if (value === "--quiet") {
      args.quiet = true;
    }
  }
  if (args.exports.length === 0 && process.env.TWITTER_EXPORT_DIRS) {
    args.exports.push(...process.env.TWITTER_EXPORT_DIRS.split(":").map((entry) => resolve(entry.trim())).filter(Boolean));
  }
  if (args.exports.length === 0) {
    const socialSources = socialExportSources();
    args.exports.push(...(socialSources.length ? socialSources : FALLBACK_EXPORT_DIRS));
  }
  return args;
}

// ---- Minimal zip reader -------------------------------------------------

function readZip64Value(buf, offset) {
  const value = buf.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Zip64 value exceeds safe integer range");
  return Number(value);
}

function applyZip64Extra(buf, extraStart, extraLen, entry) {
  const end = extraStart + extraLen;
  let cursor = extraStart;
  while (cursor + 4 <= end) {
    const id = buf.readUInt16LE(cursor);
    const size = buf.readUInt16LE(cursor + 2);
    const fieldStart = cursor + 4;
    const fieldEnd = Math.min(fieldStart + size, end);
    if (id === 0x0001) {
      let valueCursor = fieldStart;
      if (entry.uncompSize === 0xffffffff && valueCursor + 8 <= fieldEnd) {
        entry.uncompSize = readZip64Value(buf, valueCursor);
        valueCursor += 8;
      }
      if (entry.compSize === 0xffffffff && valueCursor + 8 <= fieldEnd) {
        entry.compSize = readZip64Value(buf, valueCursor);
        valueCursor += 8;
      }
      if (entry.localOffset === 0xffffffff && valueCursor + 8 <= fieldEnd) {
        entry.localOffset = readZip64Value(buf, valueCursor);
      }
      return;
    }
    cursor = fieldStart + size;
  }
}

export function readZipIndex(filePath) {
  const buf = readFileSync(filePath);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Zip end record not found in " + filePath);
  let entryCount = buf.readUInt16LE(eocd + 10);
  let centralDirOffset = buf.readUInt32LE(eocd + 16);
  if (eocd >= 20 && buf.readUInt32LE(eocd - 20) === 0x07064b50) {
    const zip64EocdOffset = readZip64Value(buf, eocd - 12);
    if (buf.readUInt32LE(zip64EocdOffset) === 0x06064b50) {
      entryCount = readZip64Value(buf, zip64EocdOffset + 32);
      centralDirOffset = readZip64Value(buf, zip64EocdOffset + 48);
    }
  }
  const entries = [];
  let cursor = centralDirOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) throw new Error("Invalid zip central directory in " + filePath);
    const dosTime = buf.readUInt16LE(cursor + 12);
    const dosDate = buf.readUInt16LE(cursor + 14);
    const method = buf.readUInt16LE(cursor + 10);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const entry = {
      name: buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8"),
      method,
      compSize: buf.readUInt32LE(cursor + 20),
      uncompSize: buf.readUInt32LE(cursor + 24),
      localOffset: buf.readUInt32LE(cursor + 42),
      modifiedAt: dosToIso(dosDate, dosTime),
    };
    if (entry.compSize === 0xffffffff || entry.uncompSize === 0xffffffff || entry.localOffset === 0xffffffff) {
      applyZip64Extra(buf, cursor + 46 + nameLen, extraLen, entry);
    }
    entries.push(entry);
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return { filePath, buffer: buf, entries };
}

function dosToIso(date, time) {
  const year = 1980 + ((date >> 9) & 0x7f);
  const month = (date >> 5) & 0x0f;
  const day = date & 0x1f;
  const hour = (time >> 11) & 0x1f;
  const minute = (time >> 5) & 0x3f;
  const second = (time & 0x1f) * 2;
  return new Date(Date.UTC(year, Math.max(0, month - 1), Math.max(1, day), hour, minute, second)).toISOString();
}

export function extractZipEntry(zip, entry) {
  const { buffer } = zip;
  const local = entry.localOffset;
  if (buffer.readUInt32LE(local) !== 0x04034b50) throw new Error("Invalid zip local header for " + entry.name);
  const nameLen = buffer.readUInt16LE(local + 26);
  const extraLen = buffer.readUInt16LE(local + 28);
  const start = local + 30 + nameLen + extraLen;
  const compressed = buffer.subarray(start, start + entry.compSize);
  if (entry.method === 0) return compressed;
  if (entry.method === 8) return inflateRawSync(compressed);
  throw new Error("Unsupported zip compression method " + entry.method + " for " + entry.name);
}

function readZipEntryText(zip, entry) {
  return extractZipEntry(zip, entry).toString("utf8");
}

// ---- Parsers ------------------------------------------------------------

export function parseYtd(code) {
  const marker = code.indexOf("window.YTD");
  if (marker < 0) throw new Error("Missing window.YTD assignment");
  const equals = code.indexOf("=", marker);
  const start = code.indexOf("[", equals);
  const end = code.lastIndexOf("]");
  if (equals < 0 || start < 0 || end < start) throw new Error("Invalid YTD assignment");
  return JSON.parse(code.slice(start, end + 1));
}

export function parseGrailbird(code) {
  const context = { Grailbird: { data: {} } };
  vm.runInNewContext(code, context, { timeout: 5000 });
  const tweets = [];
  for (const value of Object.values(context.Grailbird.data || {})) {
    if (Array.isArray(value)) tweets.push(...value);
  }
  return tweets;
}

export function parseUserDetails(code) {
  const context = {};
  vm.runInNewContext(code + "\nthis.__user = typeof user_details !== 'undefined' ? user_details : null;", context, { timeout: 2000 });
  return context.__user || null;
}

export function decodeHtml(value) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…", rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™" };
  return String(value ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith("#x")) return String.fromCodePoint(parseInt(lower.slice(2), 16));
    if (lower.startsWith("#")) return String.fromCodePoint(parseInt(lower.slice(1), 10));
    return Object.prototype.hasOwnProperty.call(named, lower) ? named[lower] : match;
  });
}

export function normalizeDate(value) {
  if (!value) return null;
  if (typeof value === "number") return new Date(value).toISOString();
  const date = new Date(value);
  if (!Number.isNaN(date.getTime())) return date.toISOString();
  // Grailbird format: YYYY-MM-DD HH:MM:SS +0000
  const match = String(value).match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?: ([+-]\d{4}))?$/);
  if (match) {
    const date2 = new Date(match[1] + "T" + match[2] + (match[3] || "+00:00"));
    if (!Number.isNaN(date2.getTime())) return date2.toISOString();
  }
  return null;
}

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, number) : 0;
}

function cleanText(value) {
  return decodeHtml(String(value ?? "")).replace(/\r\n/g, "\n");
}

function sourceInfo(source) {
  const raw = String(source || "");
  const text = raw.replace(/<[^>]+>/g, "").trim();
  const urlMatch = raw.match(/href=["']([^"']+)["']/i);
  return { name: decodeHtml(text) || null, url: urlMatch ? decodeHtml(urlMatch[1]) : null };
}

function normalizeUrlEntities(entities) {
  const urls = Array.isArray(entities?.urls) ? entities.urls : [];
  return urls.map((url) => ({
    url: decodeHtml(url.url || ""),
    expandedUrl: decodeHtml(url.expanded_url || url.expandedUrl || ""),
    displayUrl: decodeHtml(url.display_url || url.displayUrl || ""),
    indices: Array.isArray(url.indices) ? url.indices.map(Number) : null,
  })).filter((url) => url.url || url.expandedUrl);
}

function normalizeMediaList(media) {
  return (Array.isArray(media) ? media : []).map((item) => {
    if (typeof item === "string") {
      const keyMatch = basename(item.split("?")[0]).match(/^(.*?)(\.[A-Za-z0-9]+)$/);
      return {
        id: null,
        type: /\.(mp4|mov|webm)$/i.test(item) ? "video" : "photo",
        url: item,
        mediaKey: keyMatch ? keyMatch[1] : null,
        ext: keyMatch ? keyMatch[2].toLowerCase() : "",
        expandedUrl: null,
        displayUrl: null,
      };
    }
    const url = item.media_url_https || item.media_url || item.url || null;
    const cleanUrl = url ? String(url).split("?")[0] : null;
    const keyMatch = cleanUrl ? basename(cleanUrl).match(/^(.*?)(\.[A-Za-z0-9]+)$/) : null;
    const type = item.type || (item.video_info ? "video" : "photo");
    return {
      id: item.id_str || (item.id != null ? String(item.id) : null),
      type,
      url: cleanUrl,
      mediaKey: keyMatch ? keyMatch[1] : null,
      ext: keyMatch ? keyMatch[2].toLowerCase() : "",
      expandedUrl: decodeHtml(item.expanded_url || item.expandedUrl || ""),
      displayUrl: decodeHtml(item.display_url || item.displayUrl || ""),
      videoInfo: item.video_info ? {
        durationMs: item.video_info.duration_millis ?? null,
        variants: (item.video_info.variants || []).map((variant) => ({
          contentType: variant.content_type || null,
          bitrate: variant.bitrate ?? null,
          url: variant.url || null,
        })).filter((variant) => variant.url),
      } : null,
      sizes: item.sizes || null,
    };
  }).filter((item) => item.url || item.mediaKey);
}

function statusReferenceFromUrls(urls) {
  for (const url of urls) {
    const match = String(url.expandedUrl || url.expanded_url || "").match(/^(?:https?:\/\/)?(?:www\.)?(?:twitter\.com|x\.com)\/([A-Za-z0-9_]+)\/status\/(\d+)/i);
    if (match) return { screenName: match[1], id: match[2] };
  }
  return null;
}

export function normalizeTweet(item, { fallbackId = null } = {}) {
  const t = item?.tweet || item || {};
  const id = String(t.id_str || t.id || fallbackId || "");
  if (!id) return null;
  const createdAt = normalizeDate(t.created_at || t.createdAt || t.createdAtMs);
  const text = cleanText(t.full_text || t.text || "");
  const entities = t.entities || {};
  const extendedEntities = t.extended_entities || {};
  const mediaRaw = extendedEntities.media || entities.media || t.media || [];
  const media = normalizeMediaList(mediaRaw);
  const hashtags = (Array.isArray(entities.hashtags) ? entities.hashtags : []).map((h) => cleanText(h.text || h.tag || "")).filter(Boolean);
  const mentions = (Array.isArray(entities.user_mentions) ? entities.user_mentions : []).map((m) => ({
    id: m.id_str || (m.id != null ? String(m.id) : null),
    screenName: m.screen_name || m.screenName || null,
    name: decodeHtml(m.name || ""),
    indices: Array.isArray(m.indices) ? m.indices.map(Number) : null,
  })).filter((m) => m.screenName);
  const urls = normalizeUrlEntities(entities);
  const replyToStatusId = t.in_reply_to_status_id_str || (t.in_reply_to_status_id != null ? String(t.in_reply_to_status_id) : null);
  const replyToUserId = t.in_reply_to_user_id_str || (t.in_reply_to_user_id != null ? String(t.in_reply_to_user_id) : null);
  const replyToScreenName = t.in_reply_to_screen_name || null;
  const retweetedStatus = t.retweeted_status || null;
  const rtTextMatch = !retweetedStatus ? text.match(/^RT @([A-Za-z0-9_]+):\s?/) : null;
  const isRetweet = Boolean(retweetedStatus) || Boolean(rtTextMatch) || Boolean(t.retweeted);
  let retweet = null;
  if (retweetedStatus) {
    const original = normalizeTweet({ tweet: retweetedStatus });
    if (original) {
      retweet = {
        id: original.id,
        author: retweetedStatus.user?.screen_name || retweetedStatus.user?.screenName || null,
        authorName: decodeHtml(retweetedStatus.user?.name || ""),
        createdAt: original.createdAt,
        text: original.text,
        media: original.media,
        url: retweetedStatus.user?.screen_name ? `https://twitter.com/${retweetedStatus.user.screen_name}/status/${original.id}` : null,
      };
    }
  } else if (rtTextMatch) {
    retweet = {
      id: null,
      author: rtTextMatch[1],
      authorName: null,
      createdAt: null,
      text: text.replace(/^RT @[A-Za-z0-9_]+:\s?/, ""),
      media: [],
      url: null,
    };
  }
  const statusReference = !isRetweet || retweetedStatus ? statusReferenceFromUrls(urls) : null;
  const source = sourceInfo(t.source);
  return {
    id,
    createdAt,
    text,
    lang: t.lang || null,
    source: source.name,
    sourceUrl: source.url,
    favoriteCount: count(t.favorite_count ?? t.favoriteCount),
    retweetCount: count(t.retweet_count ?? t.retweetCount),
    possiblySensitive: Boolean(t.possibly_sensitive ?? t.possiblySensitive),
    isRetweet,
    retweet,
    inReplyToStatusId: replyToStatusId ? String(replyToStatusId) : null,
    inReplyToUserId: replyToUserId ? String(replyToUserId) : null,
    inReplyToScreenName: replyToScreenName,
    quotedStatusId: statusReference && statusReference.id !== id ? statusReference.id : null,
    quotedScreenName: statusReference && statusReference.id !== id ? statusReference.screenName : null,
    hashtags: [...new Set(hashtags)],
    mentions,
    urls,
    media,
    metrics: {
      favorites: count(t.favorite_count ?? t.favoriteCount),
      retweets: count(t.retweet_count ?? t.retweetCount),
    },
    entities: {
      hashtags: hashtags.map((text) => ({ text })),
      mentions: mentions.map(({ id: mentionId, screenName, name }) => ({ id: mentionId, screenName, name })),
      urls: urls.map(({ url, expandedUrl, displayUrl }) => ({ url, expandedUrl, displayUrl })),
    },
    raw: {
      truncated: Boolean(t.truncated),
      displayTextRange: Array.isArray(t.display_text_range) ? t.display_text_range.map(Number) : null,
    },
  };
}

function normalizeExplicitDeleted(item) {
  const t = item?.tweet || item || {};
  const id = String(t.id_str || t.id || "");
  if (!id) return null;
  const createdAt = normalizeDate(t.created_at);
  const deletedAt = normalizeDate(t.deleted_at);
  const text = cleanText(t.text || t.full_text || "");
  const media = normalizeMediaList(t.media || []);
  return {
    id,
    createdAt,
    text,
    lang: null,
    source: null,
    sourceUrl: null,
    favoriteCount: 0,
    retweetCount: 0,
    possiblySensitive: false,
    isRetweet: false,
    retweet: null,
    inReplyToStatusId: t.in_reply_to_status_id_str || null,
    inReplyToUserId: null,
    inReplyToScreenName: null,
    quotedStatusId: null,
    quotedScreenName: null,
    hashtags: [],
    mentions: [],
    urls: [],
    media,
    metrics: { favorites: 0, retweets: 0 },
    entities: { hashtags: [], mentions: [], urls: [] },
    raw: { explicitlyDeleted: true },
    explicitlyDeletedAt: deletedAt,
    explicitDeletedUserId: t.user_id || null,
  };
}

function redactEmails(value) {
  return String(value || "").replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email redacted]");
}

export function loadUrlExpansions() {
  if (!existsSync(URL_EXPANSIONS_PATH)) return {};
  try {
    const data = JSON.parse(readFileSync(URL_EXPANSIONS_PATH, "utf8"));
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

export function deshortenTweet(tweet, expansions = {}) {
  if (!tweet || typeof tweet.text !== "string") return tweet;
  const localMap = new Map();
  for (const url of tweet.urls || []) {
    if (url?.url && url?.expandedUrl && url.url !== url.expandedUrl) {
      localMap.set(url.url, url.expandedUrl);
    }
  }
  const mediaFallbacks = (tweet.media || [])
    .map((item) => item?.expandedUrl || item?.url || null)
    .filter((value) => value && !isShortUrl(value));
  const lookup = (url) => {
    let current = String(url || "");
    const seen = new Set();
    for (let hop = 0; hop < 10 && current && !seen.has(current); hop += 1) {
      seen.add(current);
      let next = expansions[current] || localMap.get(current);
      if (!next && current.startsWith("http://")) {
        const secure = "https://" + current.slice("http://".length);
        next = expansions[secure] || localMap.get(secure);
      }
      if (!next || next === current) break;
      current = next;
    }
    return current;
  };
  const deadTokens = new Set();
  const replaceTokens = (text) => {
    if (!text) return text;
    let output = String(text);
    output = output.replace(/https?:\/\/t\.co\/[A-Za-z0-9]+/gi, (token) => {
      const resolved = lookup(token);
      if (resolved && !isShortUrl(resolved) && /^https?:\/\//i.test(resolved)) return resolved;
      if (mediaFallbacks.length) return mediaFallbacks[0];
      deadTokens.add(token);
      return token;
    });
    output = output.replace(/https?:\/\/[^\s<>"')]+/gi, (match) => {
      const { href, trailing } = trimUrlToken(match);
      if (!isShortUrl(href)) return match;
      const resolved = lookup(href);
      if (resolved && !isShortUrl(resolved) && /^https?:\/\//i.test(resolved)) return resolved + trailing;
      deadTokens.add(href);
      return match;
    });
    output = output.replace(/https?:\/\/t\.co(?:\/[A-Za-z0-9]*)?/gi, (token) => {
      if (isShortUrl(token)) {
        deadTokens.add(token);
        return token;
      }
      return token;
    });
    return output.replace(/[ \t]+$/gm, "");
  };
  tweet.text = replaceTokens(tweet.text);
  if (tweet.retweet?.text) tweet.retweet.text = replaceTokens(tweet.retweet.text);
  const keptUrls = [];
  for (const url of tweet.urls || []) {
    const original = url.url || "";
    const base = url.expandedUrl || url.url || "";
    let resolved = lookup(base);
    if ((!resolved || resolved === base) && original) resolved = lookup(original) || resolved;
    if (resolved && !isShortUrl(resolved) && /^https?:\/\//i.test(resolved)) {
      url.url = resolved;
      url.expandedUrl = resolved;
      url.displayUrl = resolved.replace(/^https?:\/\//, "");
      delete url.dead;
      keptUrls.push(url);
    } else {
      const deadUrl = original || base;
      if (deadUrl) deadTokens.add(deadUrl);
      url.dead = true;
      keptUrls.push(url);
    }
  }
  if (Array.isArray(tweet.urls)) tweet.urls = keptUrls;
  if (tweet.entities?.urls) {
    tweet.entities.urls = (tweet.urls || []).map(({ url, expandedUrl, displayUrl, dead }) => ({ url, expandedUrl, displayUrl, ...(dead ? { dead: true } : {}) }));
  }
  const deadList = [...deadTokens];
  if (deadList.length) {
    tweet.deadLinks = deadList;
    if (tweet.retweet) tweet.retweet.deadLinks = deadList;
  } else {
    delete tweet.deadLinks;
    if (tweet.retweet) delete tweet.retweet.deadLinks;
  }
  return tweet;
}

function normalizeProfile(profileItem, accountItem) {
  const profile = profileItem?.profile || profileItem || {};
  const description = profile.description || {};
  const account = accountItem?.account || accountItem || {};
  return {
    id: account.accountId || AUTHOR.id,
    screenName: account.username || AUTHOR.screenName,
    name: account.accountDisplayName || AUTHOR.name,
    bio: redactEmails(description.bio || ""),
    website: redactEmails(description.website || ""),
    location: redactEmails(description.location || ""),
    avatar: profile.avatarMediaUrl || null,
    header: profile.headerMediaUrl || null,
    createdAt: normalizeDate(account.createdAt),
  };
}

// ---- Export discovery ---------------------------------------------------

function listExportZips(sources) {
  const files = [];
  const seen = new Set();
  for (const source of sources) {
    if (!existsSync(source)) continue;
    const candidates = statSync(source).isDirectory()
      ? readdirSync(source).map((name) => join(source, name))
      : [source];
    for (const full of candidates) {
      if (!full.toLowerCase().endsWith(".zip")) continue;
      if (!statSync(full).isFile()) continue;
      if (seen.has(full)) continue;
      seen.add(full);
      files.push(full);
    }
  }
  return files.sort();
}

function safeName(value) {
  return String(value || "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
}

function parseExportZip(zipPath) {
  const zip = readZipIndex(zipPath);
  const entries = zip.entries.filter((entry) => !entry.name.endsWith("/"));
  const tweets = [];
  const explicitDeleted = [];
  let profileItem = null;
  let accountItem = null;
  let userDetails = null;
  let mediaEntries = [];
  let profileMediaEntries = [];
  const sourceMessages = [];
  let tweetFiles = 0;
  let exportModifiedAt = null;

  for (const entry of entries) {
    const name = entry.name;
    if (name.includes("__MACOSX")) continue;
    if (/direct.?message/i.test(name)) continue;
    if (/\/tweets?_media\//.test(name)) {
      mediaEntries.push(entry);
      continue;
    }
    if (/\/profile_media\//.test(name)) {
      profileMediaEntries.push(entry);
      continue;
    }
    try {
      if (/data\/js\/tweets\/[^/]+\.js$/.test(name)) {
        tweets.push(...parseGrailbird(readZipEntryText(zip, entry)));
        tweetFiles += 1;
        exportModifiedAt = exportModifiedAt && exportModifiedAt > entry.modifiedAt ? exportModifiedAt : entry.modifiedAt;
      } else if (name.endsWith("/data/js/user_details.js")) {
        userDetails = parseUserDetails(readZipEntryText(zip, entry));
      } else if (/(?:^|\/)tweets?\.js$/.test(name)) {
        const items = parseYtd(readZipEntryText(zip, entry));
        tweets.push(...items.map((item) => item?.tweet || item));
        tweetFiles += 1;
        exportModifiedAt = exportModifiedAt && exportModifiedAt > entry.modifiedAt ? exportModifiedAt : entry.modifiedAt;
      } else if (/(?:^|\/)deleted-tweets?\.js$/.test(name)) {
        const items = parseYtd(readZipEntryText(zip, entry));
        explicitDeleted.push(...items.map(normalizeExplicitDeleted).filter(Boolean));
      } else if (name.endsWith("/data/profile.js") || name === "data/profile.js") {
        const items = parseYtd(readZipEntryText(zip, entry));
        profileItem = items[0] || null;
      } else if (name.endsWith("/data/account.js") || name === "data/account.js") {
        const items = parseYtd(readZipEntryText(zip, entry));
        accountItem = items[0] || null;
      }
    } catch (error) {
      sourceMessages.push("Parse error " + name + ": " + error.message);
    }
  }
  const normalized = tweets.map((item) => normalizeTweet(item)).filter(Boolean);
  const uniqueMap = new Map();
  for (const tweet of normalized) if (!uniqueMap.has(tweet.id)) uniqueMap.set(tweet.id, tweet);
  const ids = [...uniqueMap.keys()].sort();
  const signature = createHash("sha256").update(ids.join(",")).update("|").update(explicitDeleted.map((item) => item.id).sort().join(",")).digest("hex");
  let profile = normalizeProfile(profileItem, accountItem);
  if (userDetails && (!profile.bio || !profile.avatar)) {
    profile = {
      ...profile,
      id: profile.id || userDetails.id || AUTHOR.id,
      screenName: profile.screenName || userDetails.screen_name || AUTHOR.screenName,
      name: profile.name || userDetails.full_name || AUTHOR.name,
      bio: redactEmails(profile.bio || userDetails.bio || ""),
      website: redactEmails(profile.website || userDetails.website || ""),
      location: redactEmails(profile.location || userDetails.location || ""),
      createdAt: profile.createdAt || normalizeDate(userDetails.created_at),
    };
  }
  const format = entries.some((entry) => /(?:^|\/)tweets?\.js$/.test(entry.name)) ? "YTD" : "Grailbird";
  return {
    zip,
    zipPath,
    zipFileName: basename(zipPath),
    entries,
    format,
    tweets: [...uniqueMap.values()],
    ids,
    signature,
    explicitDeleted,
    profile,
    userDetails,
    mediaEntries,
    profileMediaEntries,
    sourceMessages,
    tweetFiles,
    modifiedAt: exportModifiedAt || null,
  };
}

function inferExportDate(parsed) {
  const nameDate = parsed.zipFileName.match(/(20\d\d[-_]\d\d[-_]\d\d)/);
  if (nameDate) {
    const normalized = nameDate[1].replaceAll("_", "-");
    return normalized + "T00:00:00.000Z";
  }
  if (parsed.modifiedAt) return parsed.modifiedAt;
  if (parsed.profile?.createdAt) return parsed.profile.createdAt;
  return "1970-01-01T00:00:00.000Z";
}

// ---- Media archive ------------------------------------------------------

function buildMediaIndex(mediaEntriesByExport) {
  const map = new Map();
  for (const { exportId, zip, entries } of mediaEntriesByExport) {
    for (const entry of entries) {
      const name = basename(entry.name);
      if (!map.has(name)) map.set(name, { name, exportId, zip, entry });
    }
  }
  return map;
}

function copyProfileMedia(snapshots, targetDir) {
  const profileDir = join(targetDir, "profile");
  mkdirSync(profileDir, { recursive: true });
  const map = new Map();
  for (const snapshot of snapshots) {
    for (const entry of snapshot.profileMediaEntries || []) {
      const name = basename(entry.name);
      if (!name || map.has(name)) continue;
      const target = join(profileDir, safeName(name));
      try {
        const data = extractZipEntry(snapshot.zip, entry);
        writeFileSync(target, data);
        map.set(name, "/media/profile/" + safeName(name));
      } catch {}
    }
  }
  return map;
}

function findProfileMedia(map, url) {
  if (!url) return null;
  const base = basename(String(url).split("?")[0]);
  const stem = base.replace(/\.[^.]+$/, "");
  for (const [name, publicPath] of map) {
    if (name === base || name.endsWith("-" + base) || name.endsWith("-" + stem) || name.includes(stem)) return publicPath;
  }
  return null;
}

function copyArchiveMedia(mediaIndex, targetDir) {
  mkdirSync(targetDir, { recursive: true });
  let copied = 0;
  let bytes = 0;
  let skippedLarge = 0;
  const bySuffix = new Map();
  for (const [name, info] of mediaIndex) {
    if (info.entry.uncompSize > MAX_WORKER_ASSET_BYTES) {
      skippedLarge += 1;
      continue;
    }
    const target = join(targetDir, safeName(name));
    try {
      const data = extractZipEntry(info.zip, info.entry);
      writeFileSync(target, data);
      copied += 1;
      bytes += data.length;
      const dash = name.indexOf("-");
      if (dash > 0) bySuffix.set(name.slice(dash + 1), "/media/" + safeName(name));
      bySuffix.set(name, "/media/" + safeName(name));
    } catch (error) {
      // Keep going; report in summary.
      info.error = error.message;
    }
  }
  return { copied, bytes, skippedLarge, bySuffix };
}

// ---- Merge and enrich ---------------------------------------------------

function mergeTweets(snapshots, latestSnapshotId) {
  const versions = new Map();
  for (const snapshot of snapshots) {
    for (const tweet of snapshot.tweets) {
      if (!versions.has(tweet.id)) versions.set(tweet.id, []);
      versions.get(tweet.id).push({ snapshotId: snapshot.id, frozenAt: snapshot.date, tweet });
    }
  }
  const merged = [];
  for (const [id, list] of versions) {
    const sorted = list.slice().sort((a, b) => String(a.frozenAt).localeCompare(String(b.frozenAt)));
    const latest = sorted[sorted.length - 1];
    const canonical = structuredClone(latest.tweet);
    // Fill missing media from an earlier version if the latest export lacks it.
    if (!canonical.media || canonical.media.length === 0) {
      for (const version of sorted) {
        if (version.tweet.media && version.tweet.media.length) {
          canonical.media = structuredClone(version.tweet.media);
          break;
        }
      }
    }
    const seenIn = sorted.map((version) => version.snapshotId);
    const firstSeen = sorted[0].frozenAt;
    const lastSeen = latest.frozenAt;
    const presentInLatest = seenIn.includes(latestSnapshotId);
    const latestIndex = seenIn.indexOf(latestSnapshotId);
    const firstMissingExportId = !presentInLatest
      ? snapshots.find((snapshot) => String(snapshot.date) > String(lastSeen))?.id || null
      : null;
    merged.push({
      ...canonical,
      archive: {
        seenIn,
        firstSeen,
        lastSeen,
        presentInLatest,
        deleted: !presentInLatest,
        explicitlyDeletedAt: canonical.explicitlyDeletedAt || null,
        firstMissingExportId,
        firstMissingExportDate: firstMissingExportId ? snapshots.find((snapshot) => snapshot.id === firstMissingExportId)?.date || null : null,
        versions: sorted.length,
      },
    });
  }
  return merged;
}

function attachLocalMedia(tweets, bySuffix) {
  for (const tweet of tweets) {
    for (const item of tweet.media || []) {
      const suffix = item.mediaKey && item.ext ? item.mediaKey + item.ext : null;
      const local = suffix ? bySuffix.get(suffix) : null;
      if (local) {
        item.localPath = local;
        continue;
      }
      for (const variant of item.videoInfo?.variants || []) {
        const variantName = basename(String(variant.url || "").split("?")[0]);
        const variantLocal = variantName ? bySuffix.get(variantName) : null;
        if (variantLocal) {
          item.localPath = variantLocal;
          break;
        }
      }
    }
  }
}

function applyEnrichment(tweets, externalTweets) {
  if (!existsSync(ENRICHMENT_PATH)) {
    return { applied: false, recoveredTweets: 0, externalTweets: externalTweets.size, summary: null };
  }
  let enrichment;
  try {
    enrichment = JSON.parse(readFileSync(ENRICHMENT_PATH, "utf8"));
  } catch (error) {
    return { applied: false, error: error.message, recoveredTweets: 0, externalTweets: externalTweets.size, summary: null };
  }
  const ownById = new Map(tweets.map((tweet) => [tweet.id, tweet]));
  let recoveredTweets = 0;
  for (const recovered of enrichment.tweets || []) {
    if (!recovered?.id) continue;
    if (ownById.has(recovered.id)) {
      const existing = ownById.get(recovered.id);
      existing.archive = existing.archive || {};
      existing.archive.archivedCaptures = (existing.archive.archivedCaptures || []).concat(recovered.captures || []);
      if (recovered.text && !existing.text) existing.text = recovered.text;
    } else {
      const tweet = {
        ...recovered,
        archive: {
          seenIn: [],
          firstSeen: null,
          lastSeen: null,
          presentInLatest: false,
          deleted: true,
          explicitlyDeletedAt: null,
          firstMissingExportId: null,
          recoveredFromArchives: true,
          captures: recovered.captures || [],
        },
      };
      tweets.push(tweet);
      ownById.set(tweet.id, tweet);
      recoveredTweets += 1;
    }
  }
  for (const ext of enrichment.externalTweets || []) {
    if (ext?.id) externalTweets.set(ext.id, ext);
  }
  for (const tweet of tweets) {
    if (enrichment.captures && enrichment.captures[tweet.id]) {
      tweet.archive = tweet.archive || {};
      tweet.archive.archivedCaptures = enrichment.captures[tweet.id];
    }
  }
  const capturesList = Object.values(enrichment.captures || {}).flat();
  const parsedCaptures = capturesList.filter((entry) => entry && (entry.status === "parsed" || entry.status === "meta")).length;
  const baseSummary = enrichment.summary || {};
  return {
    applied: true,
    recoveredTweets,
    externalTweets: externalTweets.size,
    summary: {
      ...baseSummary,
      capturesFound: capturesList.length,
      pagesFetched: capturesList.filter((entry) => entry && entry.status !== "fetch-failed").length,
      pagesParsed: parsedCaptures,
      ownRecovered: recoveredTweets,
      externalTweets: externalTweets.size,
    },
  };
}

function computeStats(tweets, exports, profile, enrichmentSummary, externalTweets) {
  const yearMap = new Map();
  const monthMap = new Map();
  const hashtagMap = new Map();
  const mentionMap = new Map();
  const domainMap = new Map();
  const typeCounts = { original: 0, reply: 0, retweet: 0, quote: 0, media: 0 };
  let deleted = 0;
  let present = 0;
  let mediaTweets = 0;
  let mediaItems = 0;
  let totalFavorites = 0;
  let totalRetweets = 0;
  let recovered = 0;
  for (const tweet of tweets) {
    const date = new Date(tweet.createdAt || 0);
    const year = Number.isNaN(date.getTime()) ? "unknown" : String(date.getUTCFullYear());
    const month = Number.isNaN(date.getTime()) ? "unknown" : tweet.createdAt.slice(0, 7);
    const isDeleted = Boolean(tweet.archive?.deleted);
    if (isDeleted) deleted += 1;
    else present += 1;
    if (tweet.archive?.recoveredFromArchives) recovered += 1;
    if (tweet.isRetweet) typeCounts.retweet += 1;
    else if (tweet.inReplyToStatusId) typeCounts.reply += 1;
    else typeCounts.original += 1;
    if (tweet.quotedStatusId) typeCounts.quote += 1;
    if (tweet.media?.length) {
      typeCounts.media += 1;
      mediaTweets += 1;
      mediaItems += tweet.media.length;
    }
    totalFavorites += Number(tweet.metrics?.favorites) || 0;
    totalRetweets += Number(tweet.metrics?.retweets) || 0;
    for (const tag of tweet.hashtags || []) {
      const key = tag.toLowerCase();
      if (!hashtagMap.has(key)) hashtagMap.set(key, { tag, count: 0, deletedCount: 0 });
      const row = hashtagMap.get(key);
      row.count += 1;
      if (isDeleted) row.deletedCount += 1;
    }
    for (const mention of tweet.mentions || []) {
      const key = String(mention.screenName || "").toLowerCase();
      if (!key) continue;
      if (!mentionMap.has(key)) mentionMap.set(key, { screenName: mention.screenName, count: 0, deletedCount: 0 });
      const row = mentionMap.get(key);
      row.count += 1;
      if (isDeleted) row.deletedCount += 1;
    }
    for (const url of tweet.urls || []) {
      try {
        const host = new URL(url.expandedUrl || url.url).hostname.replace(/^www\./, "");
        if (!host) continue;
        if (!domainMap.has(host)) domainMap.set(host, { domain: host, count: 0 });
        domainMap.get(host).count += 1;
      } catch {}
    }
    const yearRow = yearMap.get(year) || { year, total: 0, deleted: 0, present: 0, replies: 0, retweets: 0, quotes: 0, media: 0 };
    yearRow.total += 1;
    if (isDeleted) yearRow.deleted += 1;
    else yearRow.present += 1;
    if (tweet.inReplyToStatusId) yearRow.replies += 1;
    if (tweet.isRetweet) yearRow.retweets += 1;
    if (tweet.quotedStatusId) yearRow.quotes += 1;
    if (tweet.media?.length) yearRow.media += 1;
    yearMap.set(year, yearRow);
    const monthRow = monthMap.get(month) || { month, total: 0, deleted: 0, present: 0 };
    monthRow.total += 1;
    if (isDeleted) monthRow.deleted += 1;
    else monthRow.present += 1;
    monthMap.set(month, monthRow);
  }
  const sortedDates = tweets.map((tweet) => tweet.createdAt).filter(Boolean).sort();
  return {
    generatedAt: new Date().toISOString(),
    profile,
    totals: {
      tweets: tweets.length,
      deleted,
      present,
      recoveredFromArchives: recovered,
      mediaTweets,
      mediaItems,
      replies: tweets.filter((tweet) => Boolean(tweet.inReplyToStatusId)).length,
      retweets: tweets.filter((tweet) => tweet.isRetweet).length,
      quotes: tweets.filter((tweet) => Boolean(tweet.quotedStatusId)).length,
      uniqueHashtags: hashtagMap.size,
      uniqueMentions: mentionMap.size,
      externalContextTweets: externalTweets.size,
      earliest: sortedDates[0] || null,
      latest: sortedDates[sortedDates.length - 1] || null,
      totalFavorites,
      totalRetweets,
    },
    typeCounts,
    byYear: [...yearMap.values()].sort((a, b) => String(a.year).localeCompare(String(b.year))),
    byMonth: [...monthMap.values()].sort((a, b) => String(a.month).localeCompare(String(b.month))),
    topHashtags: [...hashtagMap.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)).slice(0, 40),
    topMentions: [...mentionMap.values()].sort((a, b) => b.count - a.count || a.screenName.localeCompare(b.screenName)).slice(0, 40),
    topDomains: [...domainMap.values()].sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain)).slice(0, 30),
    exports,
    enrichment: enrichmentSummary,
    privacy: {
      dmsExcluded: true,
      note: "Direct messages, email addresses, phone numbers, IP addresses, and tokens are excluded from this archive.",
    },
  };
}

function mediaMatches(entry, pattern) {
  return pattern.test(entry.name);
}

function chooseCanonicalSnapshots(parsedExports) {
  const bySignature = new Map();
  for (const parsed of parsedExports) {
    if (!bySignature.has(parsed.signature)) bySignature.set(parsed.signature, []);
    bySignature.get(parsed.signature).push(parsed);
  }
  const snapshots = [];
  for (const [signature, list] of bySignature) {
    // Prefer the copy outside a 2021-07-19 duplicate wrapper and with the shortest file name.
    list.sort((a, b) => {
      const aWrapped = /^2021-07-19/.test(a.zipFileName) ? 1 : 0;
      const bWrapped = /^2021-07-19/.test(b.zipFileName) ? 1 : 0;
      return aWrapped - bWrapped || a.zipFileName.length - b.zipFileName.length || a.zipPath.localeCompare(b.zipPath);
    });
    const canonical = list[0];
    snapshots.push({ ...canonical, duplicates: list.slice(1), signature });
  }
  snapshots.sort((a, b) => inferExportDate(a).localeCompare(inferExportDate(b)));
  const usedIds = new Set();
  for (const snapshot of snapshots) {
    let date = inferExportDate(snapshot);
    // Prefer a date derived from the snapshot's tweet file when the file name has no date.
    const labelDate = snapshot.zipFileName.match(/(20\d\d)[-_](\d\d)[-_](\d\d)/);
    if (!labelDate && snapshot.modifiedAt) date = snapshot.modifiedAt;
    snapshot.date = date;
    const baseId = date.slice(0, 10);
    let id = baseId;
    let suffix = 2;
    while (usedIds.has(id)) id = baseId + "-" + suffix++;
    usedIds.add(id);
    snapshot.id = id;
  }
  return snapshots;
}

export function buildArchive(options = {}) {
  const dirs = options.exports?.length ? options.exports : parseArgs().exports;
  const zipPaths = listExportZips(dirs);
  if (!zipPaths.length) throw new Error("No Twitter export zip files found in: " + dirs.join(", "));
  const parsedExports = zipPaths.map((zipPath) => parseExportZip(zipPath));
  const snapshots = chooseCanonicalSnapshots(parsedExports);
  const latestSnapshot = snapshots[snapshots.length - 1];

  mkdirSync(PUBLIC_DATA, { recursive: true });
  mkdirSync(PUBLIC_MEDIA, { recursive: true });

  const mediaIndex = buildMediaIndex(snapshots.map((snapshot) => ({ exportId: snapshot.id, zip: snapshot.zip, entries: snapshot.mediaEntries })));
  let mediaSummary = { copied: 0, bytes: 0, skippedLarge: 0, bySuffix: new Map() };
  let profileMediaMap = new Map();
  if (!options.skipMedia) {
    // Clean stale generated media files before copying.
    if (existsSync(PUBLIC_MEDIA)) {
      for (const file of readdirSync(PUBLIC_MEDIA)) {
        if (file === ".gitkeep") continue;
        rmSync(join(PUBLIC_MEDIA, file), { recursive: true, force: true });
      }
    }
    mediaSummary = copyArchiveMedia(mediaIndex, PUBLIC_MEDIA);
    profileMediaMap = copyProfileMedia(snapshots, PUBLIC_MEDIA);
  }

  const tweets = mergeTweets(snapshots, latestSnapshot.id);
  attachLocalMedia(tweets, mediaSummary.bySuffix || new Map());

  // Add explicit deleted-tweet records from all snapshots.
  const ownById = new Map(tweets.map((tweet) => [tweet.id, tweet]));
  for (const snapshot of snapshots) {
    for (const deleted of snapshot.explicitDeleted) {
      if (ownById.has(deleted.id)) {
        const existing = ownById.get(deleted.id);
        existing.archive = existing.archive || {};
        existing.explicitlyDeletedAt = deleted.explicitlyDeletedAt || existing.explicitlyDeletedAt || null;
        existing.archive.explicitlyDeletedAt = deleted.explicitlyDeletedAt || existing.archive.explicitlyDeletedAt || null;
        existing.archive.deleted = true;
        continue;
      }
      const record = {
        ...deleted,
        archive: {
          seenIn: [],
          firstSeen: null,
          lastSeen: null,
          presentInLatest: false,
          deleted: true,
          explicitlyDeletedAt: deleted.explicitlyDeletedAt || null,
          firstMissingExportId: null,
          explicitRecords: true,
        },
      };
      tweets.push(record);
      ownById.set(record.id, record);
    }
  }

  const externalTweets = new Map();
  const enrichment = applyEnrichment(tweets, externalTweets);
  const CUTOFF_TWEET_ID = "2399912342";
  const cutoffTweet = tweets.find((tweet) => tweet.id === CUTOFF_TWEET_ID);
  const cutoffAt = cutoffTweet?.createdAt || "2009-06-30T05:57:21.000Z";
  const beforeCutoff = (tweet) => Boolean(tweet?.createdAt && String(tweet.createdAt) < cutoffAt);
  const removedIds = new Set(tweets.filter(beforeCutoff).map((tweet) => tweet.id));
  for (let index = tweets.length - 1; index >= 0; index -= 1) {
    if (beforeCutoff(tweets[index])) tweets.splice(index, 1);
  }
  for (const [id, tweet] of [...externalTweets.entries()]) {
    if (beforeCutoff(tweet)) externalTweets.delete(id);
  }
  for (const snapshot of snapshots) {
    if (Array.isArray(snapshot.tweets)) snapshot.tweets = snapshot.tweets.filter((tweet) => !beforeCutoff(tweet));
    if (Array.isArray(snapshot.ids)) snapshot.ids = snapshot.ids.filter((id) => !removedIds.has(String(id)));
    if (Array.isArray(snapshot.mediaEntries)) {
      snapshot.mediaEntries = snapshot.mediaEntries.filter((entry) => {
        const match = String(entry.name || "").match(/tweet_media\/(\d+)/);
        return !match || !removedIds.has(match[1]);
      });
    }
    if (Array.isArray(snapshot.explicitDeleted)) snapshot.explicitDeleted = snapshot.explicitDeleted.filter((record) => !beforeCutoff(record));
  }
  const urlExpansions = loadUrlExpansions();
  for (const tweet of tweets) deshortenTweet(tweet, urlExpansions);
  for (const tweet of externalTweets.values()) deshortenTweet(tweet, urlExpansions);

  // Build export manifest with added/removed counts between snapshots.
  const exportManifest = [];
  for (let index = 0; index < snapshots.length; index += 1) {
    const snapshot = snapshots[index];
    const previous = index > 0 ? snapshots[index - 1] : null;
    const previousIds = previous ? new Set(previous.ids) : new Set();
    const currentIds = new Set(snapshot.ids);
    const added = previous ? snapshot.ids.filter((id) => !previousIds.has(id)).length : snapshot.ids.length;
    const removed = previous ? previous.ids.filter((id) => !currentIds.has(id)).length : 0;
    exportManifest.push({
      id: snapshot.id,
      label: snapshot.date.slice(0, 10),
      date: snapshot.date,
      sourceFile: snapshot.zipFileName,
      duplicateFiles: [...new Set(snapshot.duplicates.map((duplicate) => duplicate.zipFileName))],
      tweetCount: snapshot.tweets.length,
      explicitDeletedCount: snapshot.explicitDeleted.length,
      addedSincePrevious: added,
      removedSincePrevious: removed,
      mediaFiles: snapshot.mediaEntries.length,
      format: snapshot.format || "Twitter export",
    });
  }

  // Prefer the newest export with a profile as the public profile.
  const profileBase = snapshots.map((snapshot) => snapshot.profile).reverse().find((item) => item && (item.bio || item.avatar)) || normalizeProfile(null, null);
  const profile = {
    ...profileBase,
    avatarLocal: findProfileMedia(profileMediaMap, profileBase.avatar),
    headerLocal: findProfileMedia(profileMediaMap, profileBase.header),
  };
  if (profile.website && isShortUrl(profile.website)) {
    profile.website = urlExpansions[profile.website] || profile.website;
  }
  const sortedTweets = tweets.slice().sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")) || b.id.localeCompare(a.id));
  const stats = computeStats(sortedTweets, exportManifest, profile, enrichment, externalTweets);

  const index = {
    ...stats,
    media: {
      files: mediaSummary.copied,
      bytes: mediaSummary.bytes,
      skippedLarge: mediaSummary.skippedLarge,
      profileFiles: profileMediaMap.size,
      label: "Archived tweet media from the export zips up to the 25 MiB Cloudflare Workers asset limit",
    },
    sourceNote: "Built from local Twitter exports. Direct messages are excluded. Public archive records add missing tweets and thread context only when available.",
    endpoints: {
      index: "/v1/index.json",
      tweets: "/v1/tweets.json",
      externalTweets: "/v1/external-tweets.json",
    },
  };
  writeFileSync(join(PUBLIC_DATA, "index.json"), JSON.stringify(index, null, 2) + "\n");
  writeFileSync(join(PUBLIC_DATA, "tweets.json"), JSON.stringify(sortedTweets) + "\n");
  writeFileSync(join(PUBLIC_DATA, "external-tweets.json"), JSON.stringify([...externalTweets.values()]) + "\n");
  return { index, tweets: sortedTweets, externalTweets: [...externalTweets.values()], snapshots, mediaSummary, enrichment };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs();
  const result = buildArchive({ exports: args.exports, skipMedia: args.skipMedia });
  if (!args.quiet) {
    console.log("built Twitter archive");
    console.log("  tweets:", result.index.totals.tweets, "deleted:", result.index.totals.deleted, "present:", result.index.totals.present);
    console.log("  exports:", result.index.exports.map((entry) => `${entry.label}=${entry.tweetCount}`).join(", "));
    console.log("  media:", result.index.media.files, "files,", (result.index.media.bytes / 1024 / 1024).toFixed(1), "MB,", result.index.media.skippedLarge, "too large for Workers assets");
    console.log("  enrichment:", JSON.stringify(result.index.enrichment));
  }
}
