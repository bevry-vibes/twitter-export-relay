# twitter-export-relay

Public tweet archive for [Benjamin Lupton](https://balupton.com) at <https://twitter.balupton.com/>.

The site browses historical Twitter exports of `@balupton`, including tweets that later disappeared from newer exports.
The site excludes direct messages.
It also uses public archives such as the Wayback Machine to add missing tweets and thread context where records exist.

## features

- Complete merged timeline across all local Twitter exports.
- Deleted tweet badges and export coverage records.
- Search, year and type filters, deleted filter, sorting, and media filters.
- Twitter-style thread view with reply chains, quotes, retweets, and archived thread context.
- Archived media for tweet photos and videos.
- Export snapshot timeline and aggregate charts.
- Public JSON endpoints: `/v1/index.json` and `/v1/tweets.json`.
- Mobile-friendly responsive layout with touch-sized controls, full-screen thread/media overlays, safe-area support, and horizontally scrollable charts.
- Prominent historical-context notice explaining that old opinions and musings do not reflect current views.
- Hyperlinks are deshortened to their destination URLs; unresolved dead or truncated short links remain visible with a clear "dead link" marker instead of being clickable.
- Tweets earlier than the June 2009 cutoff at `/t/2399912342` are excluded from every public output.
- Disallow-all crawler policy covering search engines, scrapers, and AI crawlers through `robots.txt`, meta robots, and `X-Robots-Tag` headers.
- Static website on a Cloudflare Worker with custom domain `twitter.balupton.com`.

## local sources

The default sources come from the `manifest.json` written by [social-export](https://github.com/bevry-vibes/social-export) at `~/Social/manifest.json`: every canonical `twitter` unit path is read, including archive zips under `~/Social/archives/twitter/` and the `Twitter` directory.
Set `SOCIAL_EXPORT_DIR` to use another social-export output directory, or pass explicit paths with `TWITTER_EXPORT_DIRS` or `--exports`.
Without a manifest it falls back to `~/Social/archives/twitter/`, `/Volumes/Faro/Documents/Archive/Twitter`, and `/Volumes/Faro/Documents2/Twitter`.

The build ignores direct message files.
It supports Grailbird, classic YTD (`data/tweet.js`, `data/deleted-tweet.js`, `data/tweet_media/`), newer YTD (`data/tweets.js`, `data/deleted-tweets.js`, `data/tweets_media/`, including Zip64 archives), and copies only tweet media and selected public profile media.

## export inventory

| snapshot | format | tweets | media files | note |
| --- | --- | --- | --- | --- |
| 2016-08-03 | Grailbird | 7,160 | 0 | earliest local snapshot; two duplicate copies exist |
| 2016-11-24 | Grailbird | 7,536 | 0 | later 2016 snapshot; two duplicate copies exist |
| 2018-08-12 | YTD | 22 | 0 | old tweets from early 2009 missing from the 2016 snapshots |
| 2020-07-08 | YTD | 10,488 | 361 | contains many tweets later deleted before 2020-11-19 |
| 2020-11-19 | YTD | 4,148 | 26 | 6,410 tweets from the July snapshot are absent |
| 2021-01-04 | YTD | 4,080 | 24 | small changes from the November snapshot |
| 2022-08-19 | YTD | 182 | 21 | includes 6 explicit deletion records |
| 2023-10-23 | YTD | 88 | 2 | plural `tweets.js` format; adds 16 explicit deletion records |
| 2026-12-28 | YTD | 460 | 46 | newest local export; Zip64 archive covering 2023-10-25 through 2026-12-23 |

Export files merge to 11,405 unique tweets, with 22 tweets created before the June 2009 public cutoff hidden from public output (3 from each 2016 snapshot and all 22 from the 2018 snapshot).
Public archive recovery adds 607 older own tweets from Wayback captures; the public archive contains 11,990 tweets (11,530 marked deleted, 460 present in the newest export).
The 2020-07 archive preserves 383 tweet media files (78.2 MB) plus public profile media; the 2023 and 2026 exports add newer tweet media. One 26.3 MiB video exceeds the 25 MiB Cloudflare Workers static-asset limit, so it stays remote instead of being copied into `public/media`; the build copies 430 tweet media files (112.1 MiB) and 8 public profile media files.

The auto-delete project is the Twitter pack in [bevry/coda-packs](https://github.com/bevry/coda-packs) at `packs/twitter`.
It contains `TweetsByActiveUser`, `SendTweet`, and `DeleteTweetById`.
The local repository has no archived tweet rows from a Coda document.
The local export zips are the authoritative local record.

## commands

```sh
npm install
npm run build          # parse local exports into public/data and public/media
npm run enrich         # query public archives and the X API for top missing tweets and thread context
npm run enrich:all     # exhaustive pass over every tweet reference and archive candidate
npm run resolve-links  # resolve short URLs into data/url-expansions.json
npm run sync           # build then enrich (pass -- --no-enrich to build only)
npm test               # parser, snapshot, and Worker tests
npm run dev            # local Wrangler dev server
npm run deploy         # deploy to Cloudflare Workers
```

## data model

- `public/data/index.json`: profile, exports, stats, charts, taxonomy, and enrichment summary.
- `public/data/tweets.json`: normalized tweets owned by `@balupton`.
- `public/media/`: archived tweet media from the exports.
- `public/data/external-tweets.json`: thread context tweets from other accounts, loaded lazily by the browser.
- `data/enrichment.json`: cached public-archive records and source metadata.
- `data/url-expansions.json`: cached resolutions for t.co and other shortener hosts used during the build.

Each tweet keeps its ID, timestamps, text, entities, media, reply/quote/retweet links, metrics, export coverage, deleted state, and public archive source links.

## current enrichment snapshot

The committed build includes 1,584 parsed Wayback Machine captures and 12,693 external thread context tweets from public archives and the FxTwitter v2 conversation API.
The archive captures recover 607 older own tweets and add thread replies for tweets such as the September 2014 `#bendgate` tweet.
A wildcard CDX pass found 1,538 archived own tweet URLs; screen-level CDX passes checked external targets in bulk.
All short hyperlinks in public tweets and thread context are resolved through `data/url-expansions.json`, URL entities, and Wayback/archive capture lookups; Wayback lookups recovered four dead t.co destinations, and the remaining 264 unique dead or truncated short links stay visible with a dead-link indicator.
The FxTwitter conversation pass resolves live reply parents, ancestors, quotes, and replies from other accounts across 3,104 conversations, including the July 2018 thread at `/t/1019246283033231360` (43 tweets).
All 4,088 referenced external targets were checked: 2,883 were live and resolved through X conversations, 54 were recovered through Wayback captures, and 1,151 deleted or unavailable tweets had no public archive record and keep fallback links.
External thread context is loaded lazily when a thread opens so the main archive stays fast.
Public archive enrichment is best-effort: the Internet Archive rate-limits aggressive requests and many old parent tweets return 404. The build records failures instead of inventing records.
Run `npm run enrich` or `npm run enrich:all` with more time to extend the archive cache. If the local IP is rate-limited, set `WAYBACK_PROXY_URL` to a small Cloudflare Worker that forwards `?url=` requests to `web.archive.org`.

## privacy

- Direct messages are never read or stored.
- Account email addresses, phone numbers, IP addresses, and tokens are never stored.
- Only public profile fields and public tweet content are exported.
- Missing tweets are added only when a public archive page provides the record.
- Tweets earlier than `/t/2399912342` (2009-06-30) are excluded from public data, search, stats, exports, and API endpoints.
- Shortened URLs are expanded to their destination URLs before publishing; dead or unresolvable short links stay visible with a dead-link indicator. Wayback and archive captures are checked during resolution.
- All automated crawlers, scrapers, search engines, and AI crawlers are disallowed. No crawler exception is granted.

## license

<!-- LICENSE/ -->

## License

Unless stated otherwise all works are:

- Copyright &copy; [Benjamin Lupton](https://balupton.com)

and licensed under:

- [Reciprocal Public License 1.5](http://spdx.org/licenses/RPL-1.5.html)

<!-- /LICENSE -->
