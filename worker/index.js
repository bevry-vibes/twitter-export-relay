// Cloudflare Worker for twitter-export-relay.
// Serves API aliases and tweet routes, then falls through to static assets.

const API_ALIASES = {
  "/v1/index.json": "/data/index.json",
  "/v1/tweets.json": "/data/tweets.json",
  "/v1/external-tweets.json": "/data/external-tweets.json",
};

const HTML_CACHE = "no-cache, no-store, must-revalidate";
const DATA_CACHE = "public, max-age=300, s-maxage=300";

function securityHeaders(contentType = "") {
  const headers = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet, noimageindex",
  };
  if (contentType.includes("text/html")) {
    headers["Content-Security-Policy"] = "default-src 'self'; img-src 'self' data: https://pbs.twimg.com; media-src 'self' https://pbs.twimg.com https://video.twimg.com; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com; connect-src 'self' https://cloudflareinsights.com; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
  }
  return headers;
}

function methodNotAllowed(allow = "GET, HEAD") {
  return new Response(JSON.stringify({ error: "Method not allowed" }) + "\n", {
    status: 405,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Allow": allow,
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet, noimageindex",
    },
  });
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2) + "\n", {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet, noimageindex",
    },
  });
}

export async function handleRequest(request, env = {}) {
  const url = new URL(request.url);
  const pathname = url.pathname;
  const method = request.method;
  const isHead = method === "HEAD";

  if (method !== "GET" && method !== "HEAD") return methodNotAllowed();

  if (pathname === "/healthz") {
    return jsonResponse({ ok: true, service: "twitter-export-relay" });
  }

  if (!env?.ASSETS?.fetch) {
    return new Response("Assets binding is unavailable.\n", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet, noimageindex" },
    });
  }

  let assetPath = null;
  if (API_ALIASES[pathname]) assetPath = API_ALIASES[pathname];
  else if (pathname === "/" || pathname === "/index.html") assetPath = "/index.html";
  else if (/^\/t\/[0-9]+\/?$/.test(pathname)) assetPath = "/index.html";
  else if (/^\/year\/[0-9]{4}\/?$/.test(pathname)) assetPath = "/index.html";
  else if (pathname.startsWith("/v1/")) {
    return jsonResponse({ error: "Not found", status: 404 }, 404);
  } else assetPath = pathname;

  const assetUrl = new URL(assetPath, url);
  const assetRequest = new Request(assetUrl.toString(), {
    method: "GET",
    headers: request.headers,
  });
  const response = await env.ASSETS.fetch(assetRequest);
  const contentType = response.headers.get("content-type") || "";
  const headers = new Headers(response.headers);

  for (const [key, value] of Object.entries(securityHeaders(contentType))) headers.set(key, value);

  if (contentType.includes("text/html")) {
    headers.set("Cache-Control", HTML_CACHE);
  } else if (assetPath.startsWith("/data/") || assetPath.startsWith("/v1/")) {
    headers.set("Cache-Control", DATA_CACHE);
    headers.set("Access-Control-Allow-Origin", "*");
  } else if (assetPath.startsWith("/media/")) {
    headers.set("Cache-Control", "public, max-age=31536000, immutable");
  } else {
    headers.set("Cache-Control", "public, max-age=300");
  }

  if (isHead) return new Response(null, { status: response.status, headers });
  return new Response(response.body, { status: response.status, headers });
}

export default {
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx);
  },
};
