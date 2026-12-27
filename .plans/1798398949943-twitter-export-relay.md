* Assisted-by: OpenCode · DeepSeek V4.1 Flash <opencode-deepseek-deepseekv41flash@local>
* Companion: [1798398949943-twitter-export-relay.companion.md](1798398949943-twitter-export-relay.companion.md)

# Twitter export relay plan

## goal

Create the `twitter-export-relay` project for `https://twitter.balupton.com`.
The website lets the public browse archived tweets from the Twitter exports of `@balupton`.
The website includes tweets that are absent from the newest export.
The website excludes direct messages.
The archive uses local exports first, then uses public archives such as the Wayback Machine to add missing tweets and thread context.

## sources found

- Local export folder A: `/Volumes/Faro/Documents/Archive/Twitter`.
- Local export folder B: `/Volumes/Faro/Documents2/Twitter` (same file set).
- Unique export snapshots:
  - 2016-08-03 (Grailbird format, 7,160 tweets).
  - 2016-11-24 (Grailbird format, 7,536 tweets).
  - 2018-08-12 (YTD format, 22 tweets).
  - 2020-07-08 (YTD format, 10,488 tweets, 80 MB of tweet media).
  - 2020-11-19 (YTD format, 4,148 tweets).
  - 2021-01-04 (YTD format, 4,080 tweets).
  - 2022-08-19 (YTD format, 182 tweets plus 6 deleted-tweet records).
- Duplicate zip files exist in both folders for the 2016 exports.
- The auto-delete project is the Twitter pack in `bevry/coda-packs` (`packs/twitter`).
  - The pack has `TweetsByActiveUser` sync table, `SendTweet`, and `DeleteTweetById`.
  - A Coda document may contain a synced tweet table. The local repository has no archived tweet rows.
- Gist `74e74eb614f3c7df8d4ffa5dc33856a6` is "Wipe Twitter Likes". It is not a tweet archive.
- Total unique tweet IDs across local exports are about 10,841 before archive enrichment.
- The 2020-07 export contains 10,488 tweets. The 2020-11 export contains 4,148 tweets. This shows a large deletion between July 2020 and November 2020.
- The 2022 export contains only 182 tweets from 2021-12-22 through 2022-08-19.

## product

- Static website plus Cloudflare Worker at `twitter.balupton.com`.
- The home page shows:
  - profile identity and public bio from the newest export;
  - total archived tweets, deleted tweet count, date range, export count, media count;
  - charts for tweets per year and per month, with deleted versus still present counts;
  - export snapshot timeline with counts and deletions between snapshots;
  - top hashtags, mentions, and domains;
  - search, year filters, deleted/present filter, tweet type filter, and sort options;
  - tweet cards with text, entities, archived media, metrics, deleted badge, export coverage, and links.
- Tweet detail view shows the selected tweet, its reply chain, its known replies, quoted tweet context, retweet context, and public archive links.
- JSON endpoints expose the normalized index and tweet data.
- No direct messages are read, stored, or served.
- No account email, phone number, IP address, or session data is stored.

## data pipeline

- `scripts/build-archive.mjs`:
  - reads zip exports from explicit CLI paths or `TWITTER_EXPORT_DIRS`;
  - parses Grailbird JavaScript, YTD JavaScript, and deleted-tweet JavaScript;
  - normalizes tweet IDs, dates, text, entities, media, reply IDs, quotes, retweets, and metrics;
  - records every export snapshot and the first/last export that contains each tweet;
  - marks a tweet as deleted when it is absent from the newest export;
  - adds explicit deleted-tweet records from `deleted-tweet.js`;
  - copies archived tweet media into `public/media`;
  - writes `public/data/index.json` and `public/data/tweets.json`.
- `scripts/enrich-archives.mjs`:
  - reads the normalized data and an existing enrichment cache;
  - queries public archive indexes for `twitter.com/balupton/status/*` and `x.com/balupton/status/*`;
  - queries per-tweet archive captures for high-value tweets and referenced context tweets;
  - fetches archived pages from the Wayback Machine, Arquivo.pt, and archive.today fallbacks;
  - extracts missing tweet records and thread replies;
  - writes `data/enrichment.json` with source URLs, capture timestamps, and parse status;
  - never invents tweet text.
- `scripts/sync.mjs` runs the build and optional enrichment in order.

## website architecture

- `public/index.html`, `public/app.js`, `public/styles.css`: public archive UI.
- `public/data/index.json`: metadata, profile, exports, aggregate stats, filters, and enrichment summary.
- `public/data/tweets.json`: normalized tweet array.
- `public/media/`: archived media files from exports.
- `worker/index.js`: aliases `/v1/index.json`, `/v1/tweets.json`, and tweet detail routes; serves static assets.
- `wrangler.jsonc`: Worker with static assets and custom domain `twitter.balupton.com`.

## privacy rules

- The build script ignores `direct-messages.js`, `direct-message.js`, `direct-message-headers.js`, and related group DM files.
- The build script copies only tweet media and selected public profile media.
- The build script reads only public profile fields: handle, display name, bio, website, location, avatar URL, header URL, and account creation date.
- The project never stores export email addresses, phone numbers, IP addresses, or tokens.

## validation

- Unit tests parse small synthetic Grailbird, YTD, and deleted-tweet inputs.
- Snapshot tests check counts, date ordering, deleted flags, and absence of DM fields.
- Worker tests check routes, headers, and HTML security.
- Live checks verify both the Worker preview URL and the custom domain.

## deploy

- Create the public GitHub repository `bevry-vibes/twitter-export-relay`.
- Deploy with Wrangler to the Bevry Cloudflare account.
- Attach the custom domain `twitter.balupton.com`.
- If a legacy DNS record blocks the custom domain, report the exact conflict and the needed DNS change.

## open items

- The Internet Archive CDX endpoint returns intermittent "Temporarily Offline" pages for wildcard queries. Use retries, specific URL queries, and fallbacks. Record partial enrichment instead of failing the build.
- A Coda document may contain additional auto-archived rows. The local repository has no export of those rows. Add them only if an owner export is available.
