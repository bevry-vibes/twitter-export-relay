// Resolve shortened URLs in the public tweet archive to their destination URLs.
// Uses existing Twitter URL entities first, then resolves redirect chains for
// short links such as t.co, bit.ly, youtu.be, goo.gl, and similar hosts.

import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PUBLIC_DATA = join(ROOT, "public", "data");
const EXPANSIONS_PATH = join(ROOT, "data", "url-expansions.json");

export const SHORTENER_HOSTS = new Set([
  "t.co",
  "bit.ly",
  "j.mp",
  "bitly.com",
  "tinyurl.com",
  "goo.gl",
  "ow.ly",
  "buff.ly",
  "is.gd",
  "v.gd",
  "lnkd.in",
  "rebrand.ly",
  "mcst.ly",
  "dlvr.it",
  "ift.tt",
  "fb.me",
  "wp.me",
  "amzn.to",
  "amzn.asia",
  "amzn.eu",
  "amzn.com",
  "a.co",
  "youtu.be",
  "trib.al",
  "flip.it",
  "redd.it",
  "spoti.fi",
  "apple.co",
  "msft.it",
  "spr.ly",
  "lnk.to",
  "cutt.ly",
  "rb.gy",
  "shorturl.at",
  "tiny.cc",
  "x.co",
  "u.to",
  "adf.ly",
  "bc.vc",
  "soo.gd",
  "cli.gs",
  "tr.im",
  "budurl.com",
  "snip.ly",
  "snurl.com",
  "twurl.nl",
  "su.pr",
  "ht.ly",
  "bit.do",
  "t.ly",
  "shrtco.de",
  "9qr.de",
  "bl.ink",
  "short.io",
  "s.id",
  "d.pr",
  "ping.fm",
  "via-cc.at",
  "bbc.in",
  "link.medium.com",
  "qr.ae",
  "twt.fi",
  "gkl.st",
  "itun.es",
  "kck.st",
  "kckb.st",
  "disq.us",
  "zite.to",
  "ustre.am",
  "tcrn.ch",
  "huff.to",
  "mbsy.co",
  "on.soundcloud.com",
  "flic.kr",
  "eepurl.com",
  "1.usa.gov",
  "rdd.me",
  "post.ly",
  "digs.by",
  "l.aunch.us",
]);

function matchesShortHost(host) {
  if (SHORTENER_HOSTS.has(host)) return true;
  for (const entry of SHORTENER_HOSTS) {
    if (host.endsWith("." + entry)) return true;
  }
  return false;
}

const URL_TOKEN_PATTERN = /https?:\/[^\s<>"')]+/gi;
const TCO_TOKEN_PATTERN = /https?:\/\/t\.co\/[A-Za-z0-9]+/gi;
const TRAILING_PUNCTUATION = /[.,;:!?)\]]+$/;
const TRAILING_UNICODE_PUNCTUATION = /[”’»…]+$/u;

export function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return "";
  }
}

export function isShortUrl(url) {
  return matchesShortHost(hostOf(url));
}

export function trimUrlToken(token) {
  let href = String(token || "");
  let trailing = "";
  while (TRAILING_PUNCTUATION.test(href) && href.length > 8) {
    trailing = href.slice(-1) + trailing;
    href = href.slice(0, -1);
  }
  while (TRAILING_UNICODE_PUNCTUATION.test(href) && href.length > 8) {
    trailing = href.slice(-1) + trailing;
    href = href.slice(0, -1);
  }
  return { href, trailing };
}

function shortTokensInText(text) {
  const tokens = [];
  if (!text) return tokens;
  const value = String(text);
  const covered = new Set();
  for (const match of value.matchAll(TCO_TOKEN_PATTERN)) {
    tokens.push(match[0]);
    covered.add(match.index);
  }
  for (const match of value.matchAll(URL_TOKEN_PATTERN)) {
    const { href } = trimUrlToken(match[0]);
    if (!isShortUrl(href)) continue;
    if (hostOf(href) === "t.co") {
      const tco = value.slice(match.index).match(/^https?:\/\/t\.co\/[A-Za-z0-9]+/i);
      if (tco) {
        if (!covered.has(match.index)) {
          tokens.push(tco[0]);
          covered.add(match.index);
        }
        continue;
      }
    }
    tokens.push(href);
  }
  return [...new Set(tokens)];
}

function cachedPathFor(url) {
  if (url.startsWith("http://")) return "https://" + url.slice("http://".length);
  return url;
}

async function fetchRedirect(url, timeoutMs = 10000, method = "HEAD") {
  const marker = "\n__CURL_STATUS__";
  const args = [
    "-sS",
    ...(method === "HEAD" ? ["-I"] : []),
    "--max-redirs", "0",
    "--max-time", String(Math.max(3, Math.round(timeoutMs / 1000))),
    "-A", "Mozilla/5.0",
    "-H", "Accept: text/html,application/xhtml+xml,*/*;q=0.8",
    "-o", "/dev/null",
    "-w", marker + "%{http_code} %{redirect_url}",
    url,
  ];
  let output;
  try {
    const result = await execFileAsync("curl", args, { encoding: "utf8", maxBuffer: 1024 * 1024 });
    output = result.stdout;
  } catch (error) {
    const detail = error?.stderr || error?.stdout || error?.message || String(error);
    throw new Error(String(detail).toString().trim().slice(0, 160));
  }
  const index = output.lastIndexOf(marker);
  if (index < 0) throw new Error("missing curl status");
  const tail = output.slice(index + marker.length).trim();
  const match = tail.match(/^(\d{3})\s*(.*)$/);
  const status = match ? Number(match[1]) : 0;
  const location = match ? match[2] || null : null;
  if (!location && method === "HEAD") {
    return fetchRedirect(url, timeoutMs, "GET");
  }
  return { status, location };
}

export async function resolveRedirectChain(url, options = {}) {
  let current = String(url || "");
  if (!isShortUrl(current)) return current;
  const seen = new Set();
  for (let hop = 0; hop < (options.maxHops || 6); hop += 1) {
    if (!isShortUrl(current)) return current;
    if (seen.has(current)) return null;
    seen.add(current);
    let result;
    try {
      result = await fetchRedirect(current, options.timeoutMs || 10000);
    } catch {
      if (!current.startsWith("https://")) {
        const swapped = "https://" + current.replace(/^https?:\/\//i, "");
        if (swapped !== current) {
          current = swapped;
          continue;
        }
      }
      return null;
    }
    if (result.location) {
      try {
        current = new URL(result.location, current).toString();
      } catch {
        return null;
      }
      continue;
    }
    if (current.startsWith("http://")) {
      const swapped = "https://" + current.slice("http://".length);
      if (!seen.has(swapped)) {
        current = swapped;
        continue;
      }
    }
    return null;
  }
  return isShortUrl(current) ? null : current;
}

export function collectShortUrls({ tweets = [], externalTweets = [] } = {}) {
  const entityMap = new Map();
  const mediaFallback = new Map();
  for (const tweet of tweets) {
    for (const url of tweet.urls || []) {
      if (url?.url && url?.expandedUrl && url.url !== url.expandedUrl) {
        entityMap.set(url.url, url.expandedUrl);
      }
    }
  }
  const needed = new Set();
  const addText = (text, tweet) => {
    for (const token of shortTokensInText(text)) {
      if (entityMap.has(token)) continue;
      needed.add(token);
      if (!mediaFallback.has(token) && tweet?.media?.length) {
        const mediaUrl = tweet.media[0]?.expandedUrl || tweet.media[0]?.url || null;
        if (mediaUrl) mediaFallback.set(token, mediaUrl);
      }
    }
  };
  for (const tweet of tweets) {
    for (const dead of tweet.deadLinks || []) needed.add(dead);
    for (const dead of tweet.retweet?.deadLinks || []) needed.add(dead);
    addText(tweet.text, tweet);
    addText(tweet.retweet?.text, tweet);
  }
  for (const tweet of externalTweets) {
    for (const dead of tweet.deadLinks || []) needed.add(dead);
    addText(tweet.text, tweet);
  }
  for (const value of entityMap.values()) {
    if (isShortUrl(value)) needed.add(value);
  }
  return { needed, entityMap, mediaFallback };
}

async function waybackAvailability(url) {
  const availabilityUrl = "https://archive.org/wayback/available?url=" + encodeURIComponent(url);
  try {
    const result = await execFileAsync("curl", [
      "-sS",
      "--max-time", "15",
      "-A", "Mozilla/5.0",
      availabilityUrl,
    ], { encoding: "utf8", maxBuffer: 1024 * 1024 });
    const availability = JSON.parse(result.stdout);
    return availability?.archived_snapshots?.closest || null;
  } catch {
    return null;
  }
}

async function resolveViaWayback(url) {
  let sourceUrl = url;
  let closest = await waybackAvailability(url);
  if (!closest) {
    const alternate = url.startsWith("http://") ? "https://" + url.slice("http://".length) : "http://" + url.slice("https://".length);
    if (alternate !== url) {
      const alternateClosest = await waybackAvailability(alternate);
      if (alternateClosest) {
        sourceUrl = alternate;
        closest = alternateClosest;
      }
    }
  }
  if (!closest?.timestamp) return null;
  const timestamp = String(closest.timestamp);
  const playbackUrl = "https://web.archive.org/web/" + timestamp + "id_/" + sourceUrl;
  let headersAndBody = "";
  try {
    const result = await execFileAsync("curl", [
      "-sS",
      "-L",
      "--max-redirs", "2",
      "--max-time", "20",
      "-A", "Mozilla/5.0",
      "-D", "-",
      playbackUrl,
    ], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
    headersAndBody = result.stdout;
  } catch (error) {
    headersAndBody = String(error?.stdout || "");
  }
  if (!headersAndBody) return null;
  const headerBlock = headersAndBody.split(/\r?\n\r?\n/)[0] || "";
  const locationHeaders = [];
  for (const line of headerBlock.split(/\r?\n/)) {
    const match = line.match(/^(?:x-archive-orig-)?location:\s*(.+)$/i);
    if (match) locationHeaders.push(match[1].trim());
  }
  const candidates = [];
  for (const raw of locationHeaders) {
    try {
      candidates.push(new URL(raw, url).toString());
    } catch {}
  }
  for (const match of headersAndBody.matchAll(/<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["'][^"']*?url=([^"'\s>]+)/gi)) {
    try { candidates.push(new URL(match[1], url).toString()); } catch {}
  }
  for (const match of headersAndBody.matchAll(/(?:window\.location(?:\.href)?|location\.replace|location\.assign)\s*=\s*["']([^"']+)["']|location\.(?:replace|assign)\(\s*["']([^"']+)["']/gi)) {
    const value = match[1] || match[2] || "";
    try { candidates.push(new URL(value, url).toString()); } catch {}
  }
  for (const match of headersAndBody.matchAll(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/gi)) {
    try { candidates.push(new URL(match[1], url).toString()); } catch {}
  }
  for (const candidate of candidates) {
    if (!/^https?:\/\//i.test(candidate)) continue;
    if (/web\.archive\.org/i.test(candidate)) continue;
    if (candidate === url) continue;
    if (!isShortUrl(candidate)) return candidate;
    const resolved = await resolveRedirectChain(candidate);
    if (resolved && !isShortUrl(resolved)) return resolved;
  }
  return null;
}

async function mapPool(items, concurrency, worker) {
  let nextIndex = 0;
  const list = Array.from(items);
  const count = Math.max(1, Math.min(concurrency, list.length || 1));
  await Promise.all(Array.from({ length: count }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= list.length) return;
      await worker(list[index], index);
    }
  }));
}

async function main() {
  const tweets = JSON.parse(readFileSync(join(PUBLIC_DATA, "tweets.json"), "utf8"));
  const externalTweets = JSON.parse(readFileSync(join(PUBLIC_DATA, "external-tweets.json"), "utf8"));
  let expansions = {};
  if (existsSync(EXPANSIONS_PATH)) {
    try { expansions = JSON.parse(readFileSync(EXPANSIONS_PATH, "utf8")); } catch {}
  }
  const { needed, entityMap, mediaFallback } = collectShortUrls({ tweets, externalTweets });
  // Seed entity expansions whose destinations are already final URLs.
  for (const [shortUrl, expandedUrl] of entityMap) {
    if (!expansions[shortUrl] && !isShortUrl(expandedUrl)) expansions[shortUrl] = expandedUrl;
  }
  const pending = [...needed].filter((url) => !expansions[url] && !expansions[cachedPathFor(url)]);
  const waybackOnly = process.argv.includes("--wayback-only");
  let resolvedCount = 0;
  let fallbackCount = 0;
  const unresolved = [];
  if (!waybackOnly) {
    await mapPool(pending, 10, async (url) => {
      const final = await resolveRedirectChain(url);
      if (final && !isShortUrl(final)) {
        expansions[url] = final;
        if (url.startsWith("http://")) expansions[cachedPathFor(url)] = final;
        resolvedCount += 1;
        return;
      }
      const fallback = mediaFallback.get(url) || (url.startsWith("http://") ? mediaFallback.get(cachedPathFor(url)) : null);
      if (fallback && !isShortUrl(fallback)) {
        expansions[url] = fallback;
        if (url.startsWith("http://")) expansions[cachedPathFor(url)] = fallback;
        fallbackCount += 1;
        return;
      }
      unresolved.push(url);
    });
  } else {
    unresolved.push(...pending);
  }
  const afterHttp = unresolved.filter((url) => !expansions[url] && !expansions[cachedPathFor(url)]);
  const stillUnresolved = [];
  let waybackResolved = 0;
  await mapPool(afterHttp, 8, async (url) => {
    const recovered = await resolveViaWayback(url);
    if (recovered && !isShortUrl(recovered)) {
      expansions[url] = recovered;
      if (url.startsWith("http://")) expansions[cachedPathFor(url)] = recovered;
      waybackResolved += 1;
    } else {
      stillUnresolved.push(url);
    }
  });
  unresolved.length = 0;
  unresolved.push(...stillUnresolved);
  for (const [shortUrl, expandedUrl] of Object.entries(expansions)) {
    if (!expandedUrl || expandedUrl === shortUrl || isShortUrl(expandedUrl)) delete expansions[shortUrl];
  }
  const sorted = Object.fromEntries(Object.entries(expansions).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(EXPANSIONS_PATH, JSON.stringify(sorted, null, 2) + "\n");
  console.log(JSON.stringify({
    pending: pending.length,
    resolved: resolvedCount,
    fallback: fallbackCount,
    waybackResolved,
    unresolved: unresolved.length,
    totalExpansions: Object.keys(sorted).length,
    unresolvedSample: unresolved.slice(0, 100),
  }, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
