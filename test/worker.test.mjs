import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { handleRequest } from "../worker/index.js";

const env = {
  ASSETS: {
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/index.html") {
        return new Response("<!doctype html><title>archive</title><script src=\"/app.js\"></script>", {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      if (path === "/data/index.json") {
        return new Response('{"totals":{"tweets":1}}\n', { headers: { "Content-Type": "application/json; charset=utf-8" } });
      }
      if (path === "/data/tweets.json") {
        return new Response("[]\n", { headers: { "Content-Type": "application/json; charset=utf-8" } });
      }
      if (path === "/data/external-tweets.json") {
        return new Response("[]\n", { headers: { "Content-Type": "application/json; charset=utf-8" } });
      }
      if (path === "/media/test.jpg") {
        return new Response("image", { headers: { "Content-Type": "image/jpeg" } });
      }
      if (path === "/robots.txt") {
        return new Response("User-agent: *\nDisallow: /\n", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
      }
      return new Response("Not found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    },
  },
};

function request(path, init = {}) {
  return handleRequest(new Request(`https://twitter.balupton.com${path}`, init), env);
}

test("serves the static archive shell with security and no-store headers", async () => {
  for (const path of ["/", "/index.html", "/t/514656553404616704", "/year/2020"]) {
    const response = await request(path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type"), /text\/html/, path);
    assert.equal(response.headers.get("cache-control"), "no-cache, no-store, must-revalidate", path);
    assert.ok(response.headers.get("content-security-policy").includes("frame-ancestors 'none'"), path);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff", path);
    assert.match(response.headers.get("x-robots-tag"), /noindex/, path);
    assert.match(await response.text(), /archive/, path);
  }
});

test("serves versioned JSON API aliases with cache headers", async () => {
  const index = await request("/v1/index.json");
  assert.equal(index.status, 200);
  assert.match(index.headers.get("content-type"), /application\/json/);
  assert.match(index.headers.get("cache-control"), /max-age=300/);
  assert.match(index.headers.get("x-robots-tag"), /noindex/);
  assert.equal(index.headers.get("access-control-allow-origin"), "*");
  assert.deepEqual(await index.json(), { totals: { tweets: 1 } });

  const tweets = await request("/v1/tweets.json");
  assert.equal(tweets.status, 200);
  assert.deepEqual(await tweets.json(), []);

  const external = await request("/v1/external-tweets.json");
  assert.equal(external.status, 200);
  assert.deepEqual(await external.json(), []);
});

test("serves health, media cache headers, 404s, and method limits", async () => {
  const health = await request("/healthz");
  assert.equal(health.status, 200);
  assert.equal((await health.json()).service, "twitter-export-relay");

  const media = await request("/media/test.jpg");
  assert.equal(media.status, 200);
  assert.match(media.headers.get("cache-control"), /immutable/);

  const missing = await request("/v1/unknown.json");
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get("cache-control"), "no-store");

  const post = await request("/", { method: "POST" });
  assert.equal(post.status, 405);
  assert.equal(post.headers.get("allow"), "GET, HEAD");

  const head = await request("/v1/index.json", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.match(head.headers.get("x-robots-tag"), /noindex/);

  const robots = await request("/robots.txt");
  assert.equal(robots.status, 200);
  assert.match(robots.headers.get("content-type"), /text\/plain/);
  assert.match(robots.headers.get("x-robots-tag"), /noindex/);
});

test("ships a history notice banner and a disallow-all robots policy", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(html, /class="history-banner"/);
  assert.match(html, /Historical opinions, positions, and musings do not reflect current opinions/);
  assert.match(html, /renewal of the human spirit/);
  assert.match(html, /<meta name="robots" content="noindex, nofollow, noarchive/);

  const robots = readFileSync(new URL("../public/robots.txt", import.meta.url), "utf8");
  assert.match(robots, /^User-agent: \*\nContent-Signal: search=no,ai-train=no,use=none\nDisallow: \/\nDisallow: \/\*$/m);
  for (const bot of ["Googlebot", "Bingbot", "GPTBot", "ClaudeBot", "CCBot", "PerplexityBot"]) {
    assert.match(robots, new RegExp("User-agent: " + bot + "\\nDisallow: /"));
  }
});