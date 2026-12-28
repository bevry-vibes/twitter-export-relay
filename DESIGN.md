Assisted-by: OpenCode · DeepSeek V4.1 Flash <opencode-deepseek-deepseekv41flash@local>

# design

## problem and goals

The `@balupton` Twitter account has several historical exports on the local archive drive.
Tweets were deleted after disagreement with platform terms of service and shadowbanning.
The newest export contains only recent tweets.
The older exports contain deleted tweets and media that no longer exist on X.

Goals:

- Publish a public archive at `https://twitter.balupton.com/`.
- Include every tweet found across all local exports, including tweets deleted later.
- Show which tweets are deleted, when each export saw them, and what media the exports preserve.
- Exclude direct messages completely.
- Reconstruct threads from reply, quote, and retweet references.
- Use public archives to add missing tweets and thread replies when records exist.
- Serve a fast static site with JSON endpoints on a Cloudflare Worker.
- Make clear that historical opinions and musings do not reflect current views.
- Disallow search engines, scrapers, and AI crawlers from indexing the archive.

Non-goals:

- Do not read, store, or display direct messages.
- Do not guess or generate missing tweet text.
- Do not publish private account details such as email addresses, phone numbers, IP addresses, or tokens.
- Do not depend on the live X API, which no longer offers the needed historical data.

## sources and findings

- Local exports: the canonical Twitter units listed in `~/Social/manifest.json` by [social-export](https://github.com/bevry-vibes/social-export), namely `~/Social/archives/twitter/Twitter` (with the classic export zips) plus the archive zips at `~/Social/archives/twitter/twitter-2023-10-23-...zip` and `~/Social/archives/twitter/twitter-2026-12-28-...zip`; legacy copies lived at `/Volumes/Faro/Documents/Archive/Twitter` and `/Volumes/Faro/Documents2/Twitter`.
  - The two legacy folders have the same file set.
  - Unique snapshots by content: 2016-08-03, 2016-11-24, 2018-08-12, 2020-07-08, 2020-11-19, 2021-01-04, 2022-08-19, 2023-10-23, and 2026-12-28.
  - 2016 exports use the Grailbird format with monthly JavaScript files.
  - 2018 through 2026 exports use the YTD JavaScript format. The 2023 and 2026 exports use plural `data/tweets.js`, `data/deleted-tweets.js`, and `data/tweets_media/` names; the 2026 zip is Zip64.
  - The 2022 export includes `deleted-tweet.js` with 6 explicit deletion records; the 2023 export includes `deleted-tweets.js` with 16 explicit deletion records.
  - The 2023-10-23 snapshot has 88 tweets and 2 media files; the 2026-12-28 snapshot has 460 tweets and 46 media files covering 2023-10-25 through 2026-12-23.
- Auto-delete project: [bevry/coda-packs](https://github.com/bevry/coda-packs), folder `packs/twitter`.
  - The pack has `TweetsByActiveUser`, `SendTweet`, and `DeleteTweetById`.
  - The pack uses a Coda sync table for tweets and a delete action.
  - No local Coda document rows were found. The export zips are the authoritative local record.
- Other local searches found the same export set in both Twitter folders, plus the Coda packs monorepo. No other tweet export files were found.
- The 2020-07 export has 10,488 tweets. The 2020-11 export has 4,148 tweets. A large deletion occurred between these exports.
- The 2022-08-19 export has 182 tweets from 2021-12-22 through 2022-08-19.

## architecture

| component | role |
| --- | --- |
| `scripts/build-archive.mjs` | Read the Twitter archive units from the social-export manifest (or explicit paths), parse Grailbird and YTD exports including Zip64, merge tweet versions, copy archived media, and write public data. |
| `scripts/enrich-archives.mjs` | Query public archives for missing tweets and thread records, then write `data/enrichment.json`. |
| `scripts/resolve-links.mjs` | Resolve t.co and other shortened URLs into `data/url-expansions.json`. |
| `scripts/sync.mjs` | Run build and optional enrichment. |
| `public/` | Static website, data files, and archived media. |
| `worker/index.js` | API aliases, tweet route fallback, cache headers, and static asset serving. |
| `test/` | Parser, snapshot, and Worker tests. |

## data decisions

- A tweet record has one canonical version from the newest export that contains it.
- `seenIn` lists every export snapshot that contains the tweet.
- `deleted` is true when the newest export (2026-12-28) does not contain the tweet.
- `explicitlyDeletedAt` comes from `deleted-tweet.js` or `deleted-tweets.js` when present.
- Twitter archive sources come from the social-export manifest so canonical archive recovery and deduplication stay in social-export; `SOCIAL_EXPORT_DIR`, `TWITTER_EXPORT_DIRS`, and `--exports` override the defaults.
- Newer YTD archives are Zip64 and use plural `tweets.js`, `deleted-tweets.js`, and `tweets_media/` names; both singular and plural names are read.
- Video media falls back to matching a local file by a video variant filename when the thumbnail media key does not match the archived filename.
- Media files over 25 MiB are not copied into `public/media` because Cloudflare Workers static assets cap each file at 25 MiB; those media items keep their remote URL. The 2026 archive has one 26.3 MiB video over the cap.
- Tweet text comes from `full_text` or `text`; HTML entities are decoded for display.
- Entities keep hashtags, mentions, URLs, and media.
- Media has a local archived path when the exports contain the file, and a remote URL otherwise.
- Reply, quote, and retweet IDs stay separate so the UI can reconstruct thread context.
- External tweets recovered from public archives live in `externalTweets` and never count as `@balupton` tweets.
- Tweets with a timestamp earlier than `/t/2399912342` (2009-06-30) are removed from public data, stats, snapshots, and endpoints; they were early personal microblogging tweets.
- Shortened URLs are expanded using tweet URL entities, `data/url-expansions.json`, and Wayback capture lookups; unresolved dead or truncated short links remain in the text and entities with `dead: true` / `deadLinks` markers so the UI renders them as non-clickable dead links.
- Build code never opens direct-message files.

## public archives

- The Wayback Machine CDX API provides capture lists for specific `twitter.com/<screen>/status/<id>` URLs.
- A wildcard CDX query for `twitter.com/balupton/status/*` discovers every archived own tweet URL in one request when the endpoint is available.
- Wildcard CDX queries are retried with limits and delays because they sometimes return "Temporarily Offline" or rate-limit connections.
- Arquivo.pt provides an independent CDX and playback API, enabled with `--with-arquivo`.
- The [FxTwitter v2 API](https://docs.fxembed.com/api/twitter/operations/2conversationid/) provides conversation chains and replies for live tweets. A deleted focal tweet returns 404; the conversation seed resolves the parent target, ancestors, and replies from other accounts when live.
- External thread context is loaded lazily in the browser by `public/app.js`; the exported dataset is separate from the main tweet list.
- Archived legacy tweet pages contain the main tweet and reply tweets with `data-tweet-id` markers. The parser extracts those records with source URLs and capture timestamps.
- FxTwitter statuses map `replying_to.status` into the same `inReplyToStatusId` graph used by archived replies, so the site shows ancestor tweets and replies from other accounts in the thread.
- Screen-level CDX wildcard queries check all referenced tweets for an external account in one request; 30 targets were recovered from captures and 647 were confirmed absent from Wayback.
- Wayback rate-limits aggressive requests and rate limits reset after a cooldown; the enrichment script caches successful lookups, stops cleanly on sustained 429s, and supports `WAYBACK_PROXY_URL` for a Cloudflare Worker egress proxy.
- Missing records are marked with their public archive source. The site never presents guessed text.

## privacy rules

- Ignore direct message files and group message files.
- Store only public profile fields from export profile and account files.
- Exclude email addresses, phone numbers, IP addresses, and tokens from all outputs.
- Keep media local only for public tweet media and public profile media.

## decision register

| decision | reason | reopen trigger |
| --- | --- | --- |
| Use static JSON plus Worker aliases | The data changes only on archive refresh; static files stay fast and cheap. | Data grows beyond static asset limits. |
| Merge exports by tweet ID | The same tweet has different metrics and media in different exports. | Exports use a different ID format. |
| Read Twitter archive units from the social-export manifest | social-export owns archive discovery, deduplication, verification, and relocation; the public relay should consume the canonical units rather than hardcoded paths. | Another archive manager replaces social-export. |
| Mark deleted by absence from newest export | The newest export is the best available list of live tweets. | A newer export shows that older snapshots were incomplete. |
| Keep external archive tweets separate | Thread context can include replies from other accounts. | A source supplies a full conversation export. |
| Exclude DMs at parse time | Direct messages are private and out of scope. | The owner explicitly requests a separate private archive. |
| Show a historical-context banner on every page | Old tweets would otherwise read as current opinions. | The owner changes the notice wording. |
| Block all crawlers and search engines | The archive is a personal historical record, not a search-index target. | The owner asks to allow a named crawler. |
| Hide tweets before `/t/2399912342` | Earlier tweets were personal microblogging, not public professional record. | The owner sets a different cutoff. |
| Deshorten hyperlinks at build time | Readers should see actual destinations; cached expansions keep builds offline and deterministic. | A shortener appears that is not covered by the resolver. |
| Keep dead short links visible with a dead-link marker | Removing them loses the original tweet reference; marking them explains why they are not clickable. | A reliable recovery source is found for most dead links. |

## hard-won lessons and revisions

- The 2018 export is only 22 old tweets. It still adds tweets missing from the larger 2016 exports, so keep every snapshot.
- The 2016 Grailbird dates use `YYYY-MM-DD HH:MM:SS +0000`, while YTD dates use RFC 822 strings. Normalize both to ISO timestamps.
- Some YTD files wrap each tweet in `{ "tweet": ... }`; the 2018 file stores tweet objects directly. Accept both shapes.
- The media folder names encode the tweet ID and media key. Match media by both the tweet ID and media key, and by video variant filename for videos, to attach archived files correctly.
- The 2023 and 2026 YTD archives use plural `data/tweets.js`, `data/deleted-tweets.js`, and `data/tweets_media/` names. The 2026 archive also stores central-directory sizes and offsets in Zip64 extra fields. Both singular and plural names and Zip64 entries must be supported.
- The Coda pack does not contain a local archive. The export zips are the local archive source.

## open items

- The Internet Archive wildcard CDX endpoint is intermittent and rate-limits aggressive requests. The enrichment script caches successful responses and records partial failures.
- Ten old tweet conversations still return HTTP 500 from FxTwitter; retry after the API cache refreshes.
- Add a Coda document export only if the owner provides one.
- Extend FxTwitter enrichment to more conversation seeds as the API cache grows.
