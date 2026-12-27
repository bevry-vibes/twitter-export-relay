const state = {
  index: null,
  tweets: [],
  external: new Map(),
  externalLoaded: false,
  externalPromise: null,
  byId: new Map(),
  children: new Map(),
  filtered: [],
  rendered: 40,
  pageSize: 40,
  filters: {
    query: "",
    year: "all",
    status: "all",
    type: "all",
    sort: "newest",
    hashtag: null,
    mention: null,
    domain: null,
    exportId: null,
  },
  openThreadId: null,
};

const $ = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatNumber(value) {
  return String(Math.round(Number(value) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatCompact(value) {
  const number = Number(value) || 0;
  const abs = Math.abs(number);
  if (abs >= 1_000_000_000) return `${trimZero((number / 1_000_000_000).toFixed(1))}B`;
  if (abs >= 1_000_000) return `${trimZero((number / 1_000_000).toFixed(1))}M`;
  if (abs >= 1_000) return `${trimZero((number / 1_000).toFixed(1))}K`;
  return String(Math.round(number));
}

function trimZero(value) {
  return value.endsWith(".0") ? value.slice(0, -2) : value;
}

function formatBytes(bytes) {
  let size = Number(bytes) || 0;
  const units = ["B", "KB", "MB", "GB"];
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function formatDate(value, options = {}) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC", ...options });
}

function formatDateTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("en-AU", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC", timeZoneName: "short" });
}

function formatMonthYear(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleDateString("en-AU", { month: "short", year: "numeric", timeZone: "UTC" });
}

function authorFor(tweet) {
  if (tweet && tweet.author) {
    return {
      screenName: tweet.author.screenName || null,
      name: tweet.author.name || tweet.author.screenName || "Unknown",
    };
  }
  return {
    screenName: state.index?.profile?.screenName || "balupton",
    name: state.index?.profile?.name || "Benjamin Lupton",
  };
}

function ownTweet(id) {
  return state.byId.get(String(id)) || state.external.get(String(id)) || null;
}

function twitterUrl(screenName, id) {
  const screen = screenName || "balupton";
  return `https://twitter.com/${encodeURIComponent(screen)}/status/${encodeURIComponent(id)}`;
}

function renderTweetText(tweet) {
  const text = String(tweet.text || "");
  if (!text) return `<p class="tweet-text muted">(No text recorded in the exports.)</p>`;
  const urlMap = new Map();
  for (const url of tweet.urls || []) {
    if (url.url) urlMap.set(url.url, url.expandedUrl || url.url);
  }
  const deadLinks = new Set(tweet.deadLinks || []);
  const tokenPattern = /(https?:\/\/[^\s<>"'…”]+|@[A-Za-z0-9_]+|#[\p{L}\p{N}_]+)/gu;
  let html = "";
  let lastIndex = 0;
  for (const match of text.matchAll(tokenPattern)) {
    const token = match[0];
    html += escapeHtml(text.slice(lastIndex, match.index));
    lastIndex = match.index + token.length;
    if (token.startsWith("http://") || token.startsWith("https://")) {
      let href = token;
      let trailing = "";
      while (/[.,;:!?)\]]$/.test(href) && href.length > 8) {
        trailing = href.slice(-1) + trailing;
        href = href.slice(0, -1);
      }
      const mapped = urlMap.get(href) || href;
      if (deadLinks.has(href) || deadLinks.has(mapped)) {
        html += `<span class="dead-link" title="This short link is dead and could not be recovered from public archives">${escapeHtml(href)} <span class="dead-link-label">dead link</span></span>${escapeHtml(trailing)}`;
      } else if (/^https?:\/\//i.test(mapped)) {
        html += `<a href="${escapeHtml(mapped)}" target="_blank" rel="nofollow noopener noreferrer">${escapeHtml(mapped)}</a>${escapeHtml(trailing)}`;
      } else {
        html += escapeHtml(token);
      }
    } else if (token.startsWith("@")) {
      const screen = token.slice(1);
      html += `<a href="#browse" data-filter-mention="${escapeHtml(screen)}" title="Filter archived tweets mentioning @${escapeHtml(screen)}">@${escapeHtml(screen)}</a>`;
    } else if (token.startsWith("#")) {
      const tag = token.slice(1);
      html += `<a href="#browse" data-filter-hashtag="${escapeHtml(tag)}" title="Filter archived tweets tagged #${escapeHtml(tag)}">#${escapeHtml(tag)}</a>`;
    } else {
      html += escapeHtml(token);
    }
  }
  html += escapeHtml(text.slice(lastIndex));
  return `<div class="tweet-text">${html}</div>`;
}

function mediaMarkup(tweet) {
  const media = Array.isArray(tweet.media) ? tweet.media : [];
  if (!media.length) return "";
  const items = media.map((item) => {
    const variant = (item.videoInfo?.variants || [])
      .filter((entry) => entry.contentType === "video/mp4" || /\.mp4(?:$|\?)/i.test(entry.url || ""))
      .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0))[0];
    const localIsVideo = Boolean(item.localPath && /\.(mp4|mov|webm)(?:$|\?)/i.test(item.localPath));
    const videoSrc = localIsVideo ? item.localPath : (variant?.url || null);
    const imageSrc = item.localPath && !localIsVideo ? item.localPath : (item.type === "photo" || item.type === "animated_gif" ? item.url : item.url && !item.videoInfo ? item.url : null);
    const isVideo = Boolean(videoSrc) && (item.type === "video" || item.type === "animated_gif" || Boolean(variant) || localIsVideo);
    if (isVideo && localIsVideo) {
      return `<div class="media-item video-item"><video controls preload="metadata" playsinline src="${escapeHtml(videoSrc)}"></video><span class="media-caption">${escapeHtml("Archived" + (item.type === "animated_gif" ? " GIF" : " video"))}</span></div>`;
    }
    if (isVideo) {
      const target = item.expandedUrl || twitterUrl(tweet.author?.screenName || "balupton", tweet.id);
      return `<div class="media-item video-item"><a class="media-caption" href="${escapeHtml(target)}" target="_blank" rel="noreferrer nofollow">Video not archived in the exports · Open on X ↗</a></div>`;
    }
    if (!imageSrc) return "";
    const archived = Boolean(item.localPath);
    const caption = archived ? "Archived image" : "Remote image";
    return `<button type="button" class="media-item" data-open-media="${escapeHtml(imageSrc)}" aria-label="Open image"><img loading="lazy" src="${escapeHtml(imageSrc)}" alt="${escapeHtml(item.altText || `Media in tweet ${tweet.id}`)}" referrerpolicy="no-referrer"><span class="media-caption">${escapeHtml(caption)}</span></button>`;
  }).filter(Boolean);
  if (!items.length) return "";
  return `<div class="tweet-media-grid${items.length === 1 ? " single" : ""}">${items.join("")}</div>`;
}

function archiveCaptures(tweet) {
  const captures = tweet?.archive?.archivedCaptures || tweet?.captures || [];
  return Array.isArray(captures) ? captures.filter((capture) => capture && capture.archiveUrl) : [];
}

function coverageText(tweet) {
  if (tweet.archive?.recoveredFromArchives) {
    return "Recovered from a public archive page; not present in the local exports.";
  }
  const seenIn = tweet.archive?.seenIn || [];
  const parts = [];
  if (seenIn.length) {
    const names = seenIn.map((id) => state.index?.exports?.find((entry) => entry.id === id)?.label || id);
    parts.push(`Seen in ${seenIn.length} export${seenIn.length === 1 ? "" : "s"}: ${names.join(", ")}`);
  }
  if (tweet.archive?.deleted) {
    if (tweet.archive?.explicitlyDeletedAt) {
      parts.push(`Explicitly deleted ${formatDate(tweet.archive.explicitlyDeletedAt)}`);
    } else if (tweet.archive?.firstMissingExportDate) {
      parts.push(`Missing from export ${String(tweet.archive.firstMissingExportDate).slice(0, 10)}`);
    }
  } else if (tweet.archive?.presentInLatest) {
    parts.push("Still present in the newest export");
  }
  return parts.join(" · ");
}

function quoteMarkup(tweet) {
  if (tweet.retweet?.text && tweet.retweet?.author) {
    return `<div class="quote-card"><div class="quote-head">Retweeted <strong>@${escapeHtml(tweet.retweet.author)}</strong>${tweet.retweet.createdAt ? ` · ${escapeHtml(formatDate(tweet.retweet.createdAt))}` : ""}</div>${renderTweetText(tweet.retweet)}</div>`;
  }
  if (!tweet.quotedStatusId) return "";
  const target = ownTweet(tweet.quotedStatusId);
  if (target) {
    const author = authorFor(target);
    return `<div class="quote-card"><div class="quote-head">Referenced tweet from <strong>${escapeHtml(author.name)}</strong> <span>@${escapeHtml(author.screenName || "")}</span> · <button type="button" class="link-button" data-open-thread="${escapeHtml(target.id)}">Open thread</button></div>${renderTweetText(target)}</div>`;
  }
  const screen = tweet.quotedScreenName ? `@${escapeHtml(tweet.quotedScreenName)}` : "tweet";
  return `<div class="quote-card"><div class="quote-head">References ${screen} tweet #${escapeHtml(tweet.quotedStatusId)}</div><div class="small"><a href="${escapeHtml(twitterUrl(tweet.quotedScreenName, tweet.quotedStatusId))}" target="_blank" rel="noreferrer nofollow">View referenced tweet on X ↗</a> · <a href="https://web.archive.org/web/*/${escapeHtml(twitterUrl(tweet.quotedScreenName, tweet.quotedStatusId))}" target="_blank" rel="noreferrer">Find in Wayback ↗</a></div></div>`;
}

function tweetCardMarkup(tweet, options = {}) {
  const isExternal = Boolean(tweet.author);
  const author = authorFor(tweet);
  const isOwn = !isExternal;
  const profile = state.index?.profile || {};
  const avatar = isOwn ? (profile.avatarLocal || profile.avatar || "/favicon.svg") : (tweet.author?.avatar || "/favicon.svg");
  const handle = author.screenName ? `@${author.screenName}` : "";
  const dateText = tweet.createdAt ? formatDateTime(tweet.createdAt) : "Date unknown";
  const classes = ["tweet-card"];
  if (options.selected) classes.push("is-selected");
  if (options.highlighted) classes.push("is-highlighted");
  const deleted = Boolean(tweet.archive?.deleted);
  const badges = [];
  if (isExternal) badges.push('<span class="badge archived">Thread context</span>');
  else if (deleted) badges.push('<span class="badge deleted">Deleted</span>');
  else badges.push('<span class="badge present">Present</span>');
  if (tweet.archive?.explicitlyDeletedAt) badges.push(`<span class="badge explicit">Explicit delete</span>`);
  if (tweet.archive?.recoveredFromArchives) badges.push('<span class="badge archived">Recovered</span>');
  if (tweet.isRetweet) badges.push('<span class="badge">Retweet</span>');
  else if (tweet.inReplyToStatusId) badges.push('<span class="badge">Reply</span>');
  if (tweet.quotedStatusId) badges.push('<span class="badge">Quote / reference</span>');
  const contextLines = [];
  if (tweet.inReplyToStatusId && !isExternal) {
    const parent = ownTweet(tweet.inReplyToStatusId);
    const targetUrl = twitterUrl(tweet.inReplyToScreenName, tweet.inReplyToStatusId);
    contextLines.push(`<div class="tweet-context-line">Replying to <a href="${escapeHtml(targetUrl)}" target="_blank" rel="noreferrer nofollow">${escapeHtml(tweet.inReplyToScreenName ? "@" + tweet.inReplyToScreenName : "tweet #" + tweet.inReplyToStatusId)}</a>${parent ? ` · <button type="button" class="link-button" data-open-thread="${escapeHtml(parent.id)}">View parent in archive</button>` : ""}</div>`);
  } else if (tweet.inReplyToStatusId && isExternal) {
    contextLines.push(`<div class="tweet-context-line">Reply in archived thread</div>`);
  }
  const captures = archiveCaptures(tweet);
  const captureLinks = captures.slice(0, 2).map((capture, index) => `<a href="${escapeHtml(capture.archiveUrl || capture.playbackUrl || "#")}" target="_blank" rel="noreferrer nofollow">${escapeHtml(capture.provider === "wayback" ? "Wayback" : capture.provider === "arquivo" ? "Arquivo.pt" : capture.provider === "fxtwitter" ? "X API" : "Archive")} snapshot${captures.length > 1 ? ` ${index + 1}` : ""}</a>`).join(" · ");
  const coverage = isOwn ? coverageText(tweet) : tweet.source === "fxtwitter" ? "External tweet from the public X conversation API for thread context." : "External tweet recovered from a public archive page for thread context.";
  const originalUrl = twitterUrl(author.screenName, tweet.id);
  const favoriteCount = Number(tweet.metrics?.favorites ?? tweet.favoriteCount) || 0;
  const retweetCount = Number(tweet.metrics?.retweets ?? tweet.retweetCount) || 0;
  const media = mediaMarkup(tweet);
  const quote = quoteMarkup(tweet);
  const isOwnAction = isOwn
    ? `<button type="button" data-open-thread="${escapeHtml(tweet.id)}">Thread</button><a href="${escapeHtml(originalUrl)}" target="_blank" rel="noreferrer nofollow">View on X</a>`
    : `<button type="button" data-open-thread="${escapeHtml(tweet.id)}">Open in thread</button><a href="${escapeHtml(originalUrl)}" target="_blank" rel="noreferrer nofollow">View on X</a>`;
  const seeExports = state.index?.exports?.length
    ? `<button type="button" class="link-button" data-open-exports="${escapeHtml(tweet.id)}">Exports</button>`
    : "";
  return `<article class="${classes.join(" ")}" data-tweet-id="${escapeHtml(tweet.id)}">
    <div class="tweet-card-head">
      <img class="avatar" src="${escapeHtml(avatar)}" alt="" width="42" height="42" loading="lazy" referrerpolicy="no-referrer">
      <div class="tweet-author"><strong>${escapeHtml(author.name)}</strong><span class="handle">${escapeHtml(handle)}</span>${tweet.createdAt ? `<a class="tweet-date" href="/t/${escapeHtml(tweet.id)}" data-open-thread="${escapeHtml(tweet.id)}" title="${escapeHtml(tweet.createdAt)}">${escapeHtml(dateText)}</a>` : `<span class="tweet-date">${escapeHtml(dateText)}</span>`}</div>
      <div class="tweet-badges">${badges.join("")}</div>
    </div>
    ${contextLines.join("")}
    ${renderTweetText(tweet)}
    ${media}
    ${quote}
    <div class="tweet-footer">
      <div class="tweet-actions">${isOwnAction}<span title="Recorded favorite count in the exports">♥ ${formatNumber(favoriteCount)}</span><span title="Recorded retweet count in the exports">↻ ${formatNumber(retweetCount)}</span>${captureLinks ? `· ${captureLinks}` : ""}${seeExports}</div>
      <div class="tweet-coverage">${escapeHtml(coverage)}</div>
    </div>
  </article>`;
}

function buildThread(id) {
  const selected = ownTweet(id);
  if (!selected) return null;
  const visited = new Set();
  const ancestors = [];
  let current = selected;
  let missingParent = null;
  for (let depth = 0; depth < 40; depth += 1) {
    if (!current || visited.has(current.id)) break;
    visited.add(current.id);
    ancestors.unshift(current);
    const parentId = current.inReplyToStatusId;
    if (!parentId) break;
    const parent = ownTweet(parentId);
    if (!parent) {
      missingParent = { id: parentId, screenName: current.inReplyToScreenName || null };
      break;
    }
    current = parent;
  }
  const root = ancestors[0];
  const collected = new Map();
  for (const tweet of ancestors) collected.set(tweet.id, tweet);
  const queue = [root];
  const seenQueue = new Set([root.id]);
  while (queue.length && collected.size < 120) {
    const node = queue.shift();
    const children = state.children.get(node.id) || [];
    for (const child of children) {
      if (seenQueue.has(child.id)) continue;
      seenQueue.add(child.id);
      collected.set(child.id, child);
      queue.push(child);
    }
  }
  if (!collected.has(selected.id)) collected.set(selected.id, selected);
  const thread = [...collected.values()].sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
  return { selected, ancestors, thread, missingParent };
}

function renderThread(id) {
  const content = $("thread-content");
  const title = $("thread-title");
  if (!content || !title) return;
  const result = buildThread(id);
  if (!result) {
    title.textContent = "Tweet unavailable";
    content.innerHTML = `<p class="empty-state">This tweet was not found in the archive.</p>`;
    return;
  }
  const isExternalOnly = Boolean(result.selected.author);
  title.textContent = isExternalOnly ? "Thread context" : `Thread · ${result.thread.length} archived tweet${result.thread.length === 1 ? "" : "s"}`;
  const parts = [];
  if (result.missingParent) {
    const target = twitterUrl(result.missingParent.screenName, result.missingParent.id);
    parts.push(`<div class="thread-note">The parent tweet ${result.missingParent.screenName ? `from @${escapeHtml(result.missingParent.screenName)} ` : ""}(#${escapeHtml(result.missingParent.id)}) is not in the local exports or public archive cache. <a href="${escapeHtml(target)}" target="_blank" rel="noreferrer nofollow">View on X ↗</a> · <a href="https://web.archive.org/web/*/${escapeHtml(target)}" target="_blank" rel="noreferrer">Search Wayback ↗</a></div>`);
  }
  if (result.thread.length) parts.push(result.thread.map((tweet) => tweetCardMarkup(tweet, { selected: tweet.id === result.selected.id })).join(""));
  if (result.thread.length <= 1) parts.push('<p class="thread-note">No other archived tweets are recorded in this thread.</p>');
  content.innerHTML = parts.join("");
  wireBrokenImages(content);
}

function openThread(id, options = {}) {
  const tweetId = String(id);
  state.openThreadId = tweetId;
  renderThread(tweetId);
  const overlay = $("thread-overlay");
  if (overlay) overlay.hidden = false;
  document.body.classList.add("modal-open");
  if (options.push !== false) {
    const targetPath = `/t/${tweetId}`;
    if (location.pathname !== targetPath) history.pushState({ tweetId }, "", targetPath);
  }
  const close = $("close-thread");
  if (close) close.focus({ preventScroll: true });
  if (!state.externalLoaded) {
    loadExternalTweets().then(() => {
      if (state.openThreadId === tweetId) renderThread(tweetId);
    });
  }
}

function closeThread(options = {}) {
  state.openThreadId = null;
  const overlay = $("thread-overlay");
  if (overlay) overlay.hidden = true;
  document.body.classList.remove("modal-open");
  if (options.push !== false) {
    if (location.pathname.startsWith("/t/")) history.pushState({}, "", "/");
  }
}

function openMedia(src) {
  const content = $("media-content");
  const overlay = $("media-overlay");
  if (!content || !overlay) return;
  if (!/^(?:\/media\/|https:\/\/pbs\.twimg\.com\/|https:\/\/video\.twimg\.com\/)/.test(src)) return;
  content.innerHTML = `<img src="${escapeHtml(src)}" alt="Archived tweet media">`;
  overlay.hidden = false;
  document.body.classList.add("modal-open");
}

function closeMedia() {
  const overlay = $("media-overlay");
  if (overlay) overlay.hidden = true;
  if ($("thread-overlay")?.hidden !== false) document.body.classList.remove("modal-open");
}

function renderYearChart(byYear) {
  const target = $("year-chart");
  if (!target) return;
  if (!Array.isArray(byYear) || !byYear.length) {
    target.innerHTML = '<p class="muted small">No yearly data recorded.</p>';
    return;
  }
  const width = 720;
  const height = 280;
  const pad = { top: 20, right: 16, bottom: 44, left: 58 };
  const plotWidth = width - pad.left - pad.right;
  const plotHeight = height - pad.top - pad.bottom;
  const max = Math.max(...byYear.map((row) => Number(row.total) || 0), 1);
  const step = plotWidth / byYear.length;
  const barWidth = Math.max(6, step * 0.68);
  const grid = [0, 0.25, 0.5, 0.75, 1].map((ratio) => {
    const value = max * ratio;
    const y = pad.top + plotHeight - ratio * plotHeight;
    return `<line class="grid-line" x1="${pad.left}" y1="${y.toFixed(1)}" x2="${width - pad.right}" y2="${y.toFixed(1)}"></line><text class="axis-label" x="${pad.left - 8}" y="${(y + 3).toFixed(1)}" text-anchor="end">${escapeHtml(formatCompact(value))}</text>`;
  }).join("");
  const bars = byYear.map((row, index) => {
    const x = pad.left + step * index + (step - barWidth) / 2;
    const present = Number(row.present) || 0;
    const deleted = Number(row.deleted) || 0;
    const total = present + deleted;
    const presentHeight = (present / max) * plotHeight;
    const deletedHeight = (deleted / max) * plotHeight;
    const bottom = pad.top + plotHeight;
    const yPresent = bottom - presentHeight;
    const yDeleted = yPresent - deletedHeight;
    const labelY = height - 16;
    const aria = `${row.year}: ${formatNumber(total)} archived tweets, ${formatNumber(deleted)} deleted, ${formatNumber(present)} present`;
    const truncated = Boolean(row.year === "2026" || total === 0) ? "" : "";
    return `<g class="year-group" data-filter-year="${escapeHtml(row.year)}" tabindex="0" role="button" aria-label="${escapeHtml(aria)}">
      <title>${escapeHtml(aria)}</title>
      ${present > 0 ? `<rect class="bar-present" x="${x.toFixed(1)}" y="${yPresent.toFixed(1)}" width="${barWidth.toFixed(1)}" height="${Math.max(1, presentHeight).toFixed(1)}" rx="2"></rect>` : ""}
      ${deleted > 0 ? `<rect class="bar-deleted" x="${x.toFixed(1)}" y="${yDeleted.toFixed(1)}" width="${barWidth.toFixed(1)}" height="${Math.max(1, deletedHeight).toFixed(1)}" rx="2"></rect>` : ""}
      <text class="axis-label" x="${(x + barWidth / 2).toFixed(1)}" y="${labelY}" text-anchor="middle">${escapeHtml(row.year)}</text>
      ${total ? `<text class="bar-label" x="${(x + barWidth / 2).toFixed(1)}" y="${(Math.max(pad.top + 10, yDeleted - 4)).toFixed(1)}" text-anchor="middle">${escapeHtml(formatCompact(total))}</text>` : ""}
    </g>`;
  }).join("");
  target.innerHTML = `<svg class="year-chart" viewBox="0 0 ${width} ${height}" role="img" aria-label="Archived tweets per year">${grid}${bars}</svg>`;
}

function renderExportChart(exports) {
  const target = $("export-chart");
  if (!target) return;
  if (!Array.isArray(exports) || !exports.length) {
    target.innerHTML = '<p class="muted small">No exports recorded.</p>';
    return;
  }
  const max = Math.max(...exports.map((entry) => Number(entry.tweetCount) || 0), 1);
  target.innerHTML = exports.map((entry) => {
    const width = Math.max(4, ((Number(entry.tweetCount) || 0) / max) * 100);
    const added = Number(entry.addedSincePrevious) || 0;
    const removed = Number(entry.removedSincePrevious) || 0;
    return `<div class="export-row">
      <div class="export-row-head"><strong>${escapeHtml(entry.label)}</strong><span>${formatNumber(entry.tweetCount)} tweets</span></div>
      <div class="export-bar-track"><span class="export-bar-fill" style="width:${width.toFixed(1)}%"></span></div>
      <div class="export-row-meta"><span>${escapeHtml(entry.format || "export")}</span>${added ? `<span class="up">+${formatNumber(added)} new</span>` : ""}${removed ? `<span class="down">−${formatNumber(removed)} removed</span>` : ""}<span>${formatNumber(entry.mediaFiles || 0)} media</span></div>
    </div>`;
  }).join("");
}

function renderTopList(id, items, type, formatLabel) {
  const target = $(id);
  if (!target) return;
  if (!Array.isArray(items) || !items.length) {
    target.innerHTML = '<p class="muted small">No records.</p>';
    return;
  }
  const max = Math.max(...items.map((item) => Number(item.count) || 0), 1);
  target.innerHTML = items.slice(0, 12).map((item) => {
    const label = formatLabel(item);
    const value = type === "domain" ? item.domain : type === "hashtag" ? item.tag : item.screenName;
    const width = Math.max(4, ((Number(item.count) || 0) / max) * 100);
    return `<button type="button" class="tag-row" data-filter-${type}="${escapeHtml(value)}">
      <span>${escapeHtml(label)}</span>
      <span class="tag-track"><span class="tag-fill" style="width:${width.toFixed(1)}%"></span></span>
      <strong>${formatNumber(item.count)}${item.deletedCount ? ` <span class="tag-deleted">· ${formatNumber(item.deletedCount)} del</span>` : ""}</strong>
    </button>`;
  }).join("");
}

function renderExportsDetail(exports, media) {
  const target = $("exports-detail");
  if (!target) return;
  if (!Array.isArray(exports) || !exports.length) {
    target.innerHTML = '<p class="empty-state">No export snapshots recorded.</p>';
    return;
  }
  const totalTweets = state.index?.totals?.tweets || 0;
  const cards = exports.slice().reverse().map((entry) => {
    const added = Number(entry.addedSincePrevious) || 0;
    const removed = Number(entry.removedSincePrevious) || 0;
    const duplicateCount = new Set(entry.duplicateFiles || []).size;
    return `<article class="export-card">
      <p class="card-kicker">${escapeHtml(entry.format || "Twitter export")}</p>
      <h3>${escapeHtml(entry.label)}</h3>
      <div class="export-counts">
        <div><span>Tweets</span><strong>${formatNumber(entry.tweetCount)}</strong></div>
        <div><span>Media files</span><strong>${formatNumber(entry.mediaFiles || 0)}</strong></div>
        <div><span>Added vs previous</span><strong>${added ? "+" + formatNumber(added) : "—"}</strong></div>
        <div><span>Removed vs previous</span><strong>${removed ? "−" + formatNumber(removed) : "—"}</strong></div>
      </div>
      <p class="export-meta">${entry.explicitDeletedCount ? `${formatNumber(entry.explicitDeletedCount)} explicit deletion record${entry.explicitDeletedCount === 1 ? "" : "s"}. ` : ""}Source file: <code>${escapeHtml(entry.sourceFile)}</code>${duplicateCount ? ` · ${formatNumber(duplicateCount)} duplicate cop${duplicateCount === 1 ? "y" : "ies"} across local folders` : ""}${entry.date ? ` · dated ${escapeHtml(formatDate(entry.date))}` : ""}</p>
      <div class="export-actions"><button type="button" class="link-button" data-filter-export="${escapeHtml(entry.id)}">Browse tweets seen in this snapshot →</button></div>
    </article>`;
  }).join("");
  const mediaNote = media ? `<p class="muted small">Archived media: ${formatNumber(media.files)} files (${escapeHtml(formatBytes(media.bytes))}) copied from the export zips. Media filenames include the tweet ID and media key.</p>` : "";
  target.innerHTML = cards + mediaNote;
}

function renderEnrichmentNote(enrichment) {
  const target = $("enrichment-note");
  if (!target) return;
  if (!enrichment || !enrichment.applied) {
    target.textContent = enrichment?.error ? `Public archive enrichment was not applied: ${enrichment.error}` : "No public archive enrichment records are included in this build yet.";
    return;
  }
  const summary = enrichment.summary || {};
  const parts = [];
  parts.push(`${formatNumber(summary.pagesParsed || 0)} archived page${summary.pagesParsed === 1 ? "" : "s"} parsed`);
  parts.push(`${formatNumber(summary.capturesFound || 0)} capture${summary.capturesFound === 1 ? "" : "s"} found`);
  parts.push(`${formatNumber(summary.externalTweets || summary.externalTweetsCount || enrichment.externalTweets || 0)} thread context tweet${Number(summary.externalTweets || enrichment.externalTweets || 0) === 1 ? "" : "s"}`);
  if (summary.fxtwitter?.conversations) parts.push(`${formatNumber(summary.fxtwitter.conversations)} X conversation${summary.fxtwitter.conversations === 1 ? "" : "s"}`);
  if (summary.wildcard?.status && summary.wildcard.status !== "skipped") parts.push(`Wayback wildcard: ${summary.wildcard.status}`);
  if (summary.arquivoWildcard?.status && summary.arquivoWildcard.status !== "skipped") parts.push(`Arquivo.pt wildcard: ${summary.arquivoWildcard.status}`);
  if (summary.failures) parts.push(`${formatNumber(summary.failures)} archive request failure${summary.failures === 1 ? "" : "s"}`);
  target.textContent = `Public archive enrichment: ${parts.join(" · ")}. ${summary.note || "Records are added only when an archived page contains them."}`;
}

function renderHeader() {
  const index = state.index;
  if (!index) return;
  const profile = index.profile || {};
  const totals = index.totals || {};
  const avatar = $("profile-avatar");
  if (avatar) {
    avatar.src = profile.avatarLocal || profile.avatar || "/favicon.svg";
    avatar.alt = `${profile.name || "Profile"} avatar`;
    avatar.onerror = () => { avatar.onerror = null; avatar.src = "/favicon.svg"; };
  }
  const name = $("profile-name");
  if (name) name.textContent = `${profile.name || "Benjamin Lupton"}'s Twitter archive`;
  const link = $("profile-link");
  if (link) {
    link.textContent = `@${profile.screenName || "balupton"}`;
    link.href = `https://twitter.com/${profile.screenName || "balupton"}`;
  }
  const created = $("profile-created");
  if (created) created.textContent = profile.createdAt ? `joined ${formatMonthYear(profile.createdAt)}` : "Twitter archive";
  const bio = $("profile-bio");
  if (bio) bio.textContent = profile.bio || "Public tweets from historical exports of @balupton. Direct messages are excluded.";
  const setText = (id, value) => { const node = $(id); if (node) node.textContent = value; };
  setText("stat-tweets", formatNumber(totals.tweets || 0));
  setText("stat-range", totals.earliest && totals.latest ? `${formatDate(totals.earliest)} – ${formatDate(totals.latest)}` : "No dates recorded");
  setText("stat-deleted", formatNumber(totals.deleted || 0));
  setText("stat-exports", formatNumber((index.exports || []).length));
  const exportDates = (index.exports || []).map((entry) => entry.label).filter(Boolean).sort();
  setText("stat-exports-note", exportDates.length ? `${exportDates[0]} – ${exportDates[exportDates.length - 1]}` : "No exports");
  setText("stat-media", formatNumber(totals.mediaItems || 0));
  setText("stat-media-note", index.media ? `${formatNumber(index.media.files)} files · ${formatBytes(index.media.bytes)}` : "Archived media");
  document.title = `${profile.name || "Benjamin Lupton"}'s Twitter archive — ${formatNumber(totals.tweets || 0)} tweets`;
}

function renderStats() {
  const index = state.index;
  if (!index) return;
  renderYearChart(index.byYear || []);
  renderExportChart(index.exports || []);
  renderTopList("top-hashtags", index.topHashtags, "hashtag", (item) => `#${item.tag}`);
  renderTopList("top-mentions", index.topMentions, "mention", (item) => `@${item.screenName}`);
  renderTopList("top-domains", index.topDomains, "domain", (item) => item.domain);
  renderExportsDetail(index.exports || [], index.media);
  renderEnrichmentNote(index.enrichment);
}

function populateYearFilter() {
  const select = $("filter-year");
  if (!select) return;
  const years = (state.index?.byYear || []).map((row) => String(row.year)).filter(Boolean);
  select.innerHTML = '<option value="all">All years</option>' + years.slice().reverse().map((year) => `<option value="${escapeHtml(year)}">${escapeHtml(year)}</option>`).join("");
}

function normalizeState() {
  const filters = state.filters;
  const yearSelect = $("filter-year");
  const statusSelect = $("filter-status");
  const typeSelect = $("filter-type");
  const sortSelect = $("filter-sort");
  if (yearSelect) yearSelect.value = filters.year;
  if (statusSelect) statusSelect.value = filters.status;
  if (typeSelect) typeSelect.value = filters.type;
  if (sortSelect) sortSelect.value = filters.sort;
  const search = $("search-input");
  if (search && search.value !== filters.query) search.value = filters.query;
}

function matchesFilters(tweet) {
  const filters = state.filters;
  if (filters.year !== "all" && String(tweet.createdAt || "").slice(0, 4) !== filters.year) return false;
  if (filters.status === "deleted" && !tweet.archive?.deleted) return false;
  if (filters.status === "present" && !tweet.archive?.presentInLatest) return false;
  if (filters.status === "recovered" && !tweet.archive?.recoveredFromArchives) return false;
  if (filters.type === "original" && (tweet.isRetweet || tweet.inReplyToStatusId)) return false;
  if (filters.type === "reply" && (!tweet.inReplyToStatusId || tweet.isRetweet)) return false;
  if (filters.type === "retweet" && !tweet.isRetweet) return false;
  if (filters.type === "quote" && !tweet.quotedStatusId) return false;
  if (filters.type === "media" && !(tweet.media?.length)) return false;
  if (filters.hashtag && !(tweet.hashtags || []).some((tag) => tag.toLowerCase() === filters.hashtag.toLowerCase())) return false;
  if (filters.mention && !(tweet.mentions || []).some((mention) => String(mention.screenName || "").toLowerCase() === filters.mention.toLowerCase())) return false;
  if (filters.domain) {
    const matchesDomain = (tweet.urls || []).some((url) => {
      try { return new URL(url.expandedUrl || url.url).hostname.replace(/^www\./, "").toLowerCase() === filters.domain.toLowerCase(); } catch { return false; }
    });
    if (!matchesDomain) return false;
  }
  if (filters.exportId && !(tweet.archive?.seenIn || []).includes(filters.exportId)) return false;
  const query = filters.query.trim().toLowerCase();
  if (query) {
    const haystack = [
      tweet.text,
      ...(tweet.hashtags || []).map((tag) => `#${tag}`),
      ...(tweet.mentions || []).map((mention) => `@${mention.screenName}`),
      ...(tweet.urls || []).map((url) => url.expandedUrl || url.url),
      tweet.retweet?.text,
      tweet.retweet?.author,
      String(tweet.id),
    ].filter(Boolean).join(" ").toLowerCase();
    for (const term of query.split(/\s+/).filter(Boolean)) {
      if (!haystack.includes(term)) return false;
    }
  }
  return true;
}

function sortTweets(list) {
  const sort = state.filters.sort;
  const sorted = list.slice();
  if (sort === "oldest") sorted.sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || a.id.localeCompare(b.id));
  else if (sort === "favorites") sorted.sort((a, b) => (Number(b.metrics?.favorites) || 0) - (Number(a.metrics?.favorites) || 0) || String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  else if (sort === "retweets") sorted.sort((a, b) => (Number(b.metrics?.retweets) || 0) - (Number(a.metrics?.retweets) || 0) || String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  else sorted.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")) || b.id.localeCompare(a.id));
  return sorted;
}

function renderActiveFilters() {
  const target = $("active-filters");
  if (!target) return;
  const chips = [];
  const filters = state.filters;
  if (filters.query) chips.push({ key: "query", label: `Search: ${filters.query}` });
  if (filters.year !== "all") chips.push({ key: "year", label: `Year: ${filters.year}` });
  if (filters.status !== "all") chips.push({ key: "status", label: `Status: ${filters.status}` });
  if (filters.type !== "all") chips.push({ key: "type", label: `Type: ${filters.type}` });
  if (filters.hashtag) chips.push({ key: "hashtag", label: `#${filters.hashtag}` });
  if (filters.mention) chips.push({ key: "mention", label: `@${filters.mention}` });
  if (filters.domain) chips.push({ key: "domain", label: filters.domain });
  if (filters.exportId) {
    const label = state.index?.exports?.find((entry) => entry.id === filters.exportId)?.label || filters.exportId;
    chips.push({ key: "exportId", label: `Seen in ${label}` });
  }
  target.innerHTML = chips.map((chip) => `<span class="filter-chip">${escapeHtml(chip.label)}<button type="button" data-clear-filter="${escapeHtml(chip.key)}" aria-label="Remove filter">×</button></span>`).join("");
  const clear = $("clear-filters");
  if (clear) clear.hidden = chips.length === 0;
}

function wireBrokenImages(container) {
  if (!container) return;
  for (const img of container.querySelectorAll("img")) {
    if (img.dataset.errorBound) continue;
    img.dataset.errorBound = "1";
    img.addEventListener("error", () => {
      if (img.classList.contains("avatar")) {
        img.src = "/favicon.svg";
        return;
      }
      const item = img.closest(".media-item");
      if (item) item.remove();
    });
  }
}

function renderTweets() {
  const list = $("tweet-list");
  if (!list) return;
  const slice = state.filtered.slice(0, state.rendered);
  const count = $("result-count");
  if (count) {
    count.textContent = state.filtered.length
      ? `Showing ${formatNumber(slice.length)} of ${formatNumber(state.filtered.length)} matching tweet${state.filtered.length === 1 ? "" : "s"}`
      : "No tweets match these filters";
  }
  if (!state.filtered.length) {
    list.innerHTML = '<div class="empty-state">No archived tweets match these filters. Clear a filter or try a different search.</div>';
  } else {
    list.innerHTML = slice.map((tweet) => tweetCardMarkup(tweet)).join("");
    wireBrokenImages(list);
  }
  const more = $("load-more");
  if (more) {
    more.hidden = slice.length >= state.filtered.length;
    more.textContent = `Load more tweets (${formatNumber(slice.length)} of ${formatNumber(state.filtered.length)})`;
  }
  renderActiveFilters();
}

function applyFilters(options = {}) {
  if (options.resetPage !== false) {
    state.rendered = state.pageSize;
  }
  state.filtered = sortTweets(state.tweets.filter(matchesFilters));
  renderTweets();
}

function clearFilter(key) {
  const filters = state.filters;
  if (key === "query") filters.query = "";
  else if (key === "year") filters.year = "all";
  else if (key === "status") filters.status = "all";
  else if (key === "type") filters.type = "all";
  else if (key === "hashtag") filters.hashtag = null;
  else if (key === "mention") filters.mention = null;
  else if (key === "domain") filters.domain = null;
  else if (key === "exportId") filters.exportId = null;
  normalizeState();
  applyFilters();
}

function clearAllFilters() {
  state.filters = { query: "", year: "all", status: "all", type: "all", sort: "newest", hashtag: null, mention: null, domain: null, exportId: null };
  normalizeState();
  applyFilters();
}

function wireEvents() {
  const search = $("search-input");
  let searchTimer = null;
  if (search) {
    search.addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.filters.query = search.value;
        applyFilters();
      }, 160);
    });
  }
  for (const [id, key] of [["filter-year", "year"], ["filter-status", "status"], ["filter-type", "type"], ["filter-sort", "sort"]]) {
    const select = $(id);
    if (select) select.addEventListener("change", () => {
      state.filters[key] = select.value;
      applyFilters();
    });
  }
  const more = $("load-more");
  if (more) more.addEventListener("click", () => {
    state.rendered += state.pageSize;
    renderTweets();
  });
  const clear = $("clear-filters");
  if (clear) clear.addEventListener("click", clearAllFilters);
  const showDeleted = $("show-deleted-button");
  if (showDeleted) showDeleted.addEventListener("click", () => {
    state.filters.status = "deleted";
    normalizeState();
    applyFilters();
    document.getElementById("browse")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });
  document.addEventListener("click", (event) => {
    const clearButton = event.target.closest("[data-clear-filter]");
    if (clearButton) {
      clearFilter(clearButton.dataset.clearFilter);
      return;
    }
    const openThreadEl = event.target.closest("[data-open-thread]");
    if (openThreadEl) {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      openThread(openThreadEl.dataset.openThread);
      return;
    }
    const hashtag = event.target.closest("[data-filter-hashtag]");
    if (hashtag) {
      event.preventDefault();
      state.filters.hashtag = hashtag.dataset.filterHashtag;
      state.filters.mention = null;
      state.filters.domain = null;
      state.filters.exportId = null;
      applyFilters();
      if (!state.openThreadId) document.getElementById("browse")?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    const mention = event.target.closest("[data-filter-mention]");
    if (mention) {
      event.preventDefault();
      state.filters.mention = mention.dataset.filterMention;
      state.filters.hashtag = null;
      state.filters.domain = null;
      state.filters.exportId = null;
      applyFilters();
      if (!state.openThreadId) document.getElementById("browse")?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    const domain = event.target.closest("[data-filter-domain]");
    if (domain) {
      event.preventDefault();
      state.filters.domain = domain.dataset.filterDomain;
      state.filters.hashtag = null;
      state.filters.mention = null;
      state.filters.exportId = null;
      applyFilters();
      if (!state.openThreadId) document.getElementById("browse")?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    const yearEl = event.target.closest("[data-filter-year]");
    if (yearEl) {
      state.filters.year = yearEl.dataset.filterYear;
      normalizeState();
      applyFilters();
      document.getElementById("browse")?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    const exportEl = event.target.closest("[data-filter-export]");
    if (exportEl) {
      state.filters.exportId = exportEl.dataset.filterExport;
      state.filters.hashtag = null;
      state.filters.mention = null;
      state.filters.domain = null;
      applyFilters();
      document.getElementById("browse")?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    const mediaEl = event.target.closest("[data-open-media]");
    if (mediaEl) {
      openMedia(mediaEl.dataset.openMedia);
      return;
    }
    const exportsFor = event.target.closest("[data-open-exports]");
    if (exportsFor) {
      const tweet = ownTweet(exportsFor.dataset.openExports);
      if (tweet) openThread(tweet.id);
      return;
    }
  });
  const yearChart = $("year-chart");
  if (yearChart) yearChart.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const group = event.target.closest("[data-filter-year]");
    if (!group) return;
    event.preventDefault();
    state.filters.year = group.dataset.filterYear;
    normalizeState();
    applyFilters();
    document.getElementById("browse")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });
  const closeThreadButton = $("close-thread");
  if (closeThreadButton) closeThreadButton.addEventListener("click", () => closeThread());
  const threadOverlay = $("thread-overlay");
  if (threadOverlay) threadOverlay.addEventListener("click", (event) => {
    if (event.target === threadOverlay) closeThread();
  });
  const closeMediaButton = $("close-media");
  if (closeMediaButton) closeMediaButton.addEventListener("click", closeMedia);
  const mediaOverlay = $("media-overlay");
  if (mediaOverlay) mediaOverlay.addEventListener("click", (event) => {
    if (event.target === mediaOverlay) closeMedia();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!$("media-overlay")?.hidden) closeMedia();
    else if (!$("thread-overlay")?.hidden) closeThread();
  });
  window.addEventListener("popstate", () => {
    const match = location.pathname.match(/^\/t\/(\d+)\/?$/);
    if (match) openThread(match[1], { push: false });
    else if (state.openThreadId) closeThread({ push: false });
  });
}

function buildThreadIndex() {
  state.children = new Map();
  const addChild = (parentId, child) => {
    if (!parentId) return;
    if (!state.children.has(parentId)) state.children.set(parentId, []);
    state.children.get(parentId).push(child);
  };
  for (const tweet of state.byId.values()) addChild(tweet.inReplyToStatusId, tweet);
  for (const tweet of state.external.values()) addChild(tweet.inReplyToStatusId || tweet.threadId || tweet.contextTweetId, tweet);
}

function loadExternalTweets() {
  if (state.externalLoaded) return Promise.resolve(state.external);
  if (!state.externalPromise) {
    state.externalPromise = fetch("/v1/external-tweets.json")
      .then((response) => response.ok ? response.json() : [])
      .catch(() => [])
      .then((external) => {
        state.external = new Map((Array.isArray(external) ? external : []).map((tweet) => [String(tweet.id), tweet]));
        state.externalLoaded = true;
        state.externalPromise = null;
        buildThreadIndex();
        return state.external;
      });
  }
  return state.externalPromise;
}

async function init() {
  wireEvents();
  try {
    const [index, tweets] = await Promise.all([
      fetch("/v1/index.json").then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status} for archive index`);
        return response.json();
      }),
      fetch("/v1/tweets.json").then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status} for tweets`);
        return response.json();
      }),
    ]);
    state.index = index;
    state.tweets = Array.isArray(tweets) ? tweets : [];
    state.byId = new Map(state.tweets.map((tweet) => [String(tweet.id), tweet]));
    buildThreadIndex();
    renderHeader();
    renderStats();
    populateYearFilter();
    normalizeState();
    applyFilters();
    const pathMatch = location.pathname.match(/^\/t\/(\d+)\/?$/);
    if (pathMatch) {
      await loadExternalTweets();
      openThread(pathMatch[1], { push: false });
    } else {
      loadExternalTweets().then(() => {
        if (!state.openThreadId) renderTweets();
      });
    }
    const yearMatch = location.pathname.match(/^\/year\/(\d{4})\/?$/);
    if (yearMatch) {
      state.filters.year = yearMatch[1];
      normalizeState();
      applyFilters();
    }
    const exportMatch = new URLSearchParams(location.search).get("export");
    if (exportMatch) {
      state.filters.exportId = exportMatch;
      applyFilters();
    }
  } catch (error) {
    const list = $("tweet-list");
    if (list) list.innerHTML = `<div class="empty-state">Could not load the archive: ${escapeHtml(error?.message || String(error))}</div>`;
    const count = $("result-count");
    if (count) count.textContent = "Archive unavailable";
    const bio = $("profile-bio");
    if (bio) bio.textContent = "The archive data could not be loaded.";
  }
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
else init();