import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { decodeHtml, deshortenTweet, normalizeDate, normalizeTweet, parseGrailbird, parseYtd, socialExportSources } from "../scripts/build-archive.mjs";
import { parseArchivedTweetPage, parseLegacyTweetPage } from "../scripts/enrich-archives.mjs";
import { isShortUrl, trimUrlToken } from "../scripts/resolve-links.mjs";

const snapshot = JSON.parse(readFileSync(new URL("../public/data/index.json", import.meta.url), "utf8"));
const tweets = JSON.parse(readFileSync(new URL("../public/data/tweets.json", import.meta.url), "utf8"));
const external = JSON.parse(readFileSync(new URL("../public/data/external-tweets.json", import.meta.url), "utf8"));

test("date and HTML helpers normalize export values", () => {
  assert.equal(decodeHtml("A &amp; B &lt;3 &#39;ok&#39;"), "A & B <3 'ok'");
  assert.equal(normalizeDate("Sat Apr 25 10:51:49 +0000 2009"), "2009-04-25T10:51:49.000Z");
  assert.equal(normalizeDate("2014-09-24T06:04:18.000Z"), "2014-09-24T06:04:18.000Z");
});

test("YTD and Grailbird parsers read both export shapes", () => {
  const ytd = parseYtd('window.YTD.tweet.part0 = [ { "tweet": { "id": "1", "full_text": "Hello" } } ]');
  assert.equal(ytd.length, 1);
  assert.equal(ytd[0].tweet.id, "1");
  const plural = parseYtd('window.YTD.tweets.part0 = [ { "tweet": { "id": "3", "full_text": "Newer shape" } } ]');
  assert.equal(plural.length, 1);
  assert.equal(plural[0].tweet.id, "3");
  const grail = parseGrailbird('Grailbird.data.tweets_2014_09 = [ { "id": "2", "text": "Old format" } ];');
  assert.equal(grail.length, 1);
  assert.equal(grail[0].id, "2");
});

test("social-export manifest supplies the default Twitter archive sources", () => {
  const root = mkdtempSync(join(tmpdir(), "twitter-export-sources-"));
  const twitterDir = join(root, "archives", "twitter");
  mkdirSync(twitterDir, { recursive: true });
  const archive = join(twitterDir, "twitter-2026-12-28-example.zip");
  writeFileSync(archive, "zip placeholder");
  writeFileSync(join(root, "manifest.json"), JSON.stringify({
    units: [
      { platform: "twitter", kind: "file", path: "archives/twitter/twitter-2026-12-28-example.zip" },
      { platform: "twitter", kind: "file", path: "archives/twitter/missing.zip" },
      { platform: "instagram", kind: "file", path: "archives/twitter/twitter-2026-12-28-example.zip" },
    ],
  }));
  assert.deepEqual(socialExportSources(root), [archive]);
  assert.deepEqual(socialExportSources(join(root, "missing")), []);
});

test("tweet normalizer keeps entities, media, replies, quotes, and retweets", () => {
  const tweet = normalizeTweet({
    id_str: "100",
    created_at: "Wed Sep 24 06:04:18 +0000 2014",
    full_text: "Hello @friend #build https://t.co/abc",
    favorite_count: "7",
    retweet_count: "3",
    in_reply_to_status_id_str: "99",
    in_reply_to_screen_name: "parent",
    entities: {
      hashtags: [{ text: "build" }],
      user_mentions: [{ screen_name: "friend", name: "Friend" }],
      urls: [{ url: "https://t.co/abc", expanded_url: "https://twitter.com/other/status/55" }],
      media: [{ id_str: "m1", type: "photo", media_url_https: "https://pbs.twimg.com/media/KEY.jpg" }],
    },
    source: '<a href="https://twitter.com" rel="nofollow">Twitter Web Client</a>',
  });
  assert.equal(tweet.id, "100");
  assert.equal(tweet.createdAt, "2014-09-24T06:04:18.000Z");
  assert.equal(tweet.favoriteCount, 7);
  assert.equal(tweet.retweetCount, 3);
  assert.equal(tweet.inReplyToStatusId, "99");
  assert.equal(tweet.quotedStatusId, "55");
  assert.deepEqual(tweet.hashtags, ["build"]);
  assert.equal(tweet.mentions[0].screenName, "friend");
  assert.equal(tweet.media[0].mediaKey, "KEY");
  assert.equal(tweet.source, "Twitter Web Client");

  const retweet = normalizeTweet({
    id: "101",
    created_at: "Wed Sep 24 06:04:18 +0000 2014",
    text: "RT @someone: Original text &gt;",
    entities: {},
  });
  assert.equal(retweet.isRetweet, true);
  assert.equal(retweet.retweet.author, "someone");
});

test("legacy archived page parser extracts the main tweet and replies", () => {
  const html = `<div class="permalink-tweet" data-tweet-id="100" data-conversation-id="50" data-screen-name="balupton" data-name="Benjamin Lupton" data-user-id="1"><p class="js-tweet-text tweet-text">Hello &amp; welcome <a href="#">#tag</a></p><a class="tweet-timestamp" href="/balupton/status/100">time</a><span data-time-ms="1411538658000"></span></div><div class="descendant" data-tweet-id="200" data-conversation-id="50" data-screen-name="friend" data-name="Friend Name" data-user-id="2" data-has-parent-tweet="true"><p class="js-tweet-text tweet-text">Reply text</p><span data-time-ms="1411539000000"></span></div>`;
  const parsed = parseLegacyTweetPage(html, "100");
  assert.equal(parsed.main.id, "100");
  assert.equal(parsed.main.text, "Hello & welcome #tag");
  assert.equal(parsed.main.author.screenName, "balupton");
  assert.equal(parsed.main.conversationId, "50");
  assert.equal(parsed.replies.length, 1);
  assert.equal(parsed.replies[0].author.screenName, "friend");
  assert.equal(parsed.replies[0].text, "Reply text");
  assert.equal(parsed.replies[0].conversationId, "50");
  assert.equal(parseArchivedTweetPage("<html>empty</html>"), null);
});

test("generated archive snapshot is complete and excludes private messages", () => {
  assert.equal(snapshot.totals.tweets, tweets.length);
  assert.ok(snapshot.totals.tweets > 10000);
  assert.ok(snapshot.totals.deleted > 10000);
  assert.equal(snapshot.totals.present, 460);
  assert.equal(snapshot.exports.length, 9);
  assert.equal(snapshot.exports.at(-1).id, "2026-12-28");
  assert.equal(snapshot.exports.at(-1).tweetCount, 460);
  assert.equal(snapshot.exports.at(-2).id, "2023-10-23");
  assert.equal(snapshot.exports.at(-2).tweetCount, 88);
  const newestTweet = tweets.find((tweet) => tweet.id === "2135627056390226039");
  assert.ok(newestTweet);
  assert.equal(newestTweet.archive.presentInLatest, true);
  assert.equal(newestTweet.archive.deleted, false);
  assert.match(newestTweet.media[0].localPath, /^\/media\/2135627056390226039-.+\.mp4$/);
  const explicitDeletion = tweets.find((tweet) => tweet.id === "1636458129079832576");
  assert.equal(explicitDeletion.archive.explicitlyDeletedAt, "2023-03-16T20:05:04.000Z");
  assert.equal(explicitDeletion.archive.deleted, true);
  assert.equal(new Set(tweets.map((tweet) => tweet.id)).size, tweets.length);
  assert.ok(tweets.every((tweet) => tweet.createdAt && Number.isFinite(Date.parse(tweet.createdAt))));
  assert.ok(tweets.every((tweet) => typeof tweet.text === "string"));
  assert.ok(tweets.every((tweet) => tweet.archive && Array.isArray(tweet.archive.seenIn)));
  assert.ok(tweets.every((tweet) => tweet.archive.deleted === !tweet.archive.presentInLatest));
  assert.ok(Array.isArray(external));
  const threadContext = new Map(external.map((tweet) => [String(tweet.id), tweet]));
  assert.equal(threadContext.get("1018875002798690304")?.author?.screenName, "AaronMLB");
  assert.equal(threadContext.get("1019241005877473280")?.author?.screenName, "ktorn");
  assert.equal(threadContext.get("1019246509987115008")?.author?.screenName, "AaronMLB");
  assert.equal(threadContext.get("1055882493373661184")?.author?.screenName, "AnCapWI");
  assert.equal(snapshot.privacy.dmsExcluded, true);
  const text = JSON.stringify({ snapshot, tweets, external }).toLowerCase();
  assert.ok(!text.includes("direct-message.js"));
  assert.ok(!text.includes("direct_messages"));
  assert.ok(!text.includes('"email"'));
  assert.ok(!text.includes('"phone"'));
  assert.ok(!text.includes('"ip_address"'));
  assert.ok(!/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(JSON.stringify(snapshot)), "index must not contain email addresses");
  assert.ok(Array.isArray(snapshot.media.profileFiles) === false);
  assert.ok(snapshot.media.profileFiles > 0);
  assert.ok(snapshot.media.skippedLarge >= 1);
});

test("deshortenTweet expands short links from entities and the expansion cache", () => {
  const tweet = {
    id: "1",
    text: "Watch https://t.co/abc123 and http://bit.ly/xyz",
    urls: [{ url: "https://t.co/abc123", expandedUrl: "https://youtu.be/q", displayUrl: "youtu.be/q" }],
    entities: { urls: [] },
  };
  const deadTweet = {
    id: "2",
    text: "Dead https://t.co/dead123",
    urls: [{ url: "https://t.co/dead123", expandedUrl: "https://t.co/dead123", displayUrl: "t.co/dead123" }],
    entities: { urls: [] },
  };
  deshortenTweet(tweet, {
    "https://youtu.be/q": "https://www.youtube.com/watch?v=q",
    "http://bit.ly/xyz": "https://example.com/page",
  });
  deshortenTweet(deadTweet, {});
  assert.equal(tweet.text, "Watch https://www.youtube.com/watch?v=q and https://example.com/page");
  assert.equal(tweet.urls[0].expandedUrl, "https://www.youtube.com/watch?v=q");
  assert.equal(tweet.urls[0].url, "https://www.youtube.com/watch?v=q");
  assert.equal(tweet.entities.urls[0].expandedUrl, "https://www.youtube.com/watch?v=q");
  assert.equal(deadTweet.text, "Dead https://t.co/dead123");
  assert.deepEqual(deadTweet.deadLinks, ["https://t.co/dead123"]);
  assert.equal(deadTweet.urls[0].dead, true);
});

test("generated snapshot hides early personal tweets and marks dead short links", () => {
  const cutoffAt = "2009-06-30T05:57:21.000Z";
  assert.ok(tweets.every((tweet) => !tweet.createdAt || tweet.createdAt >= cutoffAt));
  assert.ok(tweets.some((tweet) => tweet.id === "2399912342"));
  assert.ok(!tweets.some((tweet) => tweet.id === "1612002749"));
  assert.ok(external.every((tweet) => !tweet.createdAt || tweet.createdAt >= cutoffAt));
  let deadOccurrences = 0;
  for (const tweet of [...tweets, ...external]) {
    const deadLinks = new Set([...(tweet.deadLinks || []), ...(tweet.retweet?.deadLinks || [])]);
    for (const text of [tweet.text, tweet.retweet?.text]) {
      for (const match of String(text || "").matchAll(/https?:\/\/[^\s<>"')]+/gi)) {
        const { href } = trimUrlToken(match[0]);
        if (isShortUrl(href)) {
          assert.ok(deadLinks.has(href), "unmarked short link remained in " + tweet.id + ": " + href);
          deadOccurrences += 1;
        }
      }
    }
    for (const url of tweet.urls || []) {
      if (isShortUrl(url.expandedUrl || url.url || "")) {
        assert.equal(url.dead, true, "short entity URL was not marked dead in " + tweet.id);
        assert.ok(deadLinks.has(url.url) || deadLinks.has(url.expandedUrl), "short entity URL missing deadLinks in " + tweet.id);
      }
    }
  }
  assert.ok(deadOccurrences > 0, "expected dead short links to remain visible with dead markers");
  const twitchTweet = tweets.find((tweet) => tweet.id === "1560469651926446080");
  assert.match(twitchTweet.text, /https:\/\/twitch\.tv\/balupton/);
  assert.equal(twitchTweet.urls[0].expandedUrl, "https://twitch.tv/balupton");
});