// ============================================================
// ani-redirect-v2 — Cloudflare Workers 反向代理
// 基于 ani-redirect，应用 Phase 1-3 全部优化
// 优化标记: [S1] [S2] [S3] [F5] [S4] [Q3] [Q2] [P1] [P2] [P4]
// ============================================================

const DEFAULT_UPSTREAM_ORIGIN = "https://openani.an-i.workers.dev";
const EXTERNAL_PROXY_PREFIX = "/__ani_proxy__/";
const INTERNAL_HEALTH_PATH = "/__health";

// [S1] 开放代理漏洞修复: 默认值从 false 改为 true，强制启用主机白名单
const STRICT_VIDEO_HOST_ALLOWLIST = true;

const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

const REQUEST_HEADERS_TO_DROP = [
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-real-ip",
];

const RESPONSE_HEADERS_TO_DROP = [
  "content-security-policy",
  "content-security-policy-report-only",
  "clear-site-data",
  "x-frame-options",
];

const PLAYLIST_CONTENT_TYPES = [
  "application/vnd.apple.mpegurl",
  "application/x-mpegurl",
  "audio/mpegurl",
  "audio/x-mpegurl",
];

// [Q2] 文本重写范围收窄: 移除 application/json 和 text/plain，
// 新增 application/x-javascript，避免破坏 JSON API 数据
const TEXT_REWRITE_CONTENT_TYPES = [
  "text/html",
  "text/css",
  "application/javascript",
  "text/javascript",
  "application/x-javascript",
];

const VIDEO_PATH_RE =
  /\.(m3u8|ts|m4s|mp4|mkv|webm|flv|mov|aac|m4a|mp3|vtt|srt|ass|ssa|ttf|otf|woff|woff2)(\?.*)?$/i;

export default {
  async fetch(request, env) {
    try {
      return await handleRequest(request, env);
    } catch (error) {
      // [Q3] 顶层 catch 保留作为最后防线
      console.error("Worker proxy error", error);
      return new Response("Proxy error.", {
        status: 502,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }
  },
};

async function handleRequest(request, env) {
  // [Q3] URL 解析失败单独 try-catch，返回 400
  let publicUrl;
  try {
    publicUrl = new URL(request.url);
  } catch {
    return new Response("Bad Request: invalid URL.", {
      status: 400,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  if (publicUrl.protocol === "http:") {
    publicUrl.protocol = "https:";
    return Response.redirect(publicUrl.href, 301);
  }

  // [S4] 健康检查信息隐藏: 移除 upstream 字段，只保留 status 和 timestamp
  if (publicUrl.pathname === INTERNAL_HEALTH_PATH) {
    return json({
      status: "ok",
      timestamp: new Date().toISOString(),
    });
  }

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: createCorsHeaders(request),
    });
  }

  // [Q3] upstream origin 解析失败返回 502
  let upstreamOrigin;
  try {
    upstreamOrigin = new URL(getUpstreamOrigin(env));
  } catch {
    return new Response("Bad Gateway: invalid upstream origin.", {
      status: 502,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  const allowedHosts = getAllowedHosts(env, upstreamOrigin.hostname);
  const targetUrl = resolveTargetUrl(publicUrl, upstreamOrigin, allowedHosts);

  // [S2] 处理 base64 解码 / URL 解析 / scheme 验证错误
  if (targetUrl && targetUrl.error) {
    return new Response(`Bad Request: ${targetUrl.message}`, {
      status: 400,
      headers: createCorsHeaders(request),
    });
  }

  if (!targetUrl) {
    return new Response("Target host is not allowed.", {
      status: 403,
      headers: createCorsHeaders(request),
    });
  }

  return proxyToTarget(request, targetUrl, publicUrl, upstreamOrigin, allowedHosts);
}

function resolveTargetUrl(publicUrl, upstreamOrigin, allowedHosts) {
  if (publicUrl.pathname.startsWith(EXTERNAL_PROXY_PREFIX)) {
    const encoded = publicUrl.pathname.slice(EXTERNAL_PROXY_PREFIX.length);

    // [S2] Base64 解码异常处理: 捕获 base64UrlDecode 和 new URL 的异常
    let decodedUrl;
    let targetUrl;
    try {
      decodedUrl = base64UrlDecode(encoded);
      targetUrl = new URL(decodedUrl);
    } catch {
      return { error: true, message: "Invalid proxy URL" };
    }

    // [F5] 代理 URL scheme 验证: 只允许 http: 和 https:
    if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
      return { error: true, message: "Only HTTP(S) URLs are allowed" };
    }

    if (STRICT_VIDEO_HOST_ALLOWLIST && !isAllowedHost(targetUrl.hostname, allowedHosts)) {
      return null;
    }

    return targetUrl;
  }

  const targetUrl = new URL(publicUrl.href);
  targetUrl.protocol = upstreamOrigin.protocol;
  targetUrl.host = upstreamOrigin.host;
  return targetUrl;
}

async function proxyToTarget(request, targetUrl, publicUrl, upstreamOrigin, allowedHosts) {
  // [P2] 利用 Cloudflare Cache API 缓存视频分段
  const isCacheableRequest = request.method === "GET" && VIDEO_PATH_RE.test(targetUrl.pathname);

  if (isCacheableRequest) {
    try {
      const cache = caches.default;
      const cacheKey = new Request(targetUrl.href, { method: "GET" });
      const cachedResponse = await cache.match(cacheKey);
      if (cachedResponse) {
        return cachedResponse;
      }
    } catch {
      // Cache API 在 wrangler dev 本地环境不可用，降级为直接代理
    }
  }

  const requestHeaders = buildProxyRequestHeaders(request, targetUrl);
  const init = {
    method: request.method,
    headers: requestHeaders,
    redirect: "follow",
  };

  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
  }

  // [Q3] 网络错误（fetch 失败）返回 502
  let upstreamResponse;
  try {
    upstreamResponse = await fetch(targetUrl.href, init);
  } catch {
    return new Response("Bad Gateway: upstream fetch failed.", {
      status: 502,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  const responseHeaders = buildProxyResponseHeaders(request, upstreamResponse.headers);
  const contentType = (responseHeaders.get("content-type") || "").toLowerCase();
  const pathname = targetUrl.pathname.toLowerCase();

  tuneCacheHeaders(responseHeaders, request.method, pathname, contentType);

  let finalResponse;

  if (request.method !== "HEAD" && shouldRewritePlaylist(pathname, contentType)) {
    const playlist = await upstreamResponse.text();
    const rewritten = rewritePlaylist(playlist, targetUrl, publicUrl, upstreamOrigin, allowedHosts);
    responseHeaders.delete("content-encoding");
    responseHeaders.delete("content-length");

    finalResponse = new Response(rewritten, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  } else if (request.method !== "HEAD" && shouldRewriteText(contentType)) {
    const text = await upstreamResponse.text();
    const rewritten = rewriteText(text, publicUrl, upstreamOrigin);
    responseHeaders.delete("content-encoding");
    responseHeaders.delete("content-length");

    finalResponse = new Response(rewritten, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  } else {
    finalResponse = new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  }

  // [P2] 对可缓存的视频分段写入 Cache API
  if (isCacheableRequest && shouldCacheResponse(finalResponse)) {
    try {
      const cache = caches.default;
      const cacheKey = new Request(targetUrl.href, { method: "GET" });
      await cache.put(cacheKey, finalResponse.clone());
    } catch {
      // Cache API 在 wrangler dev 本地环境不可用，降级处理
    }
  }

  return finalResponse;
}

// [P2] 辅助函数: 判断响应是否应缓存（基于 status 和 content-type）
function shouldCacheResponse(response) {
  if (response.status !== 200) return false;
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  // 不缓存文本、JSON、播放列表内容
  if (
    contentType.startsWith("text/") ||
    contentType.includes("json") ||
    contentType.includes("mpegurl")
  ) {
    return false;
  }
  return true;
}

function buildProxyRequestHeaders(request, targetUrl) {
  const headers = new Headers(request.headers);

  for (const headerName of HOP_BY_HOP_HEADERS) {
    headers.delete(headerName);
  }

  for (const headerName of REQUEST_HEADERS_TO_DROP) {
    headers.delete(headerName);
  }

  if (headers.has("origin")) {
    headers.set("origin", targetUrl.origin);
  }

  if (headers.has("referer")) {
    headers.set("referer", targetUrl.href);
  }

  return headers;
}

function buildProxyResponseHeaders(request, upstreamHeaders) {
  const headers = new Headers(upstreamHeaders);

  for (const headerName of HOP_BY_HOP_HEADERS) {
    headers.delete(headerName);
  }

  for (const headerName of RESPONSE_HEADERS_TO_DROP) {
    headers.delete(headerName);
  }

  applyCors(headers, request);
  headers.set("cross-origin-resource-policy", "cross-origin");

  return headers;
}

// [S3] CORS 配置收紧: 移除 allow-credentials，收窄 allow-methods
function applyCors(headers, request) {
  const origin = request.headers.get("origin");
  headers.set("access-control-allow-origin", origin || "*");
  // [S3] 只保留视频播放所需的 GET, HEAD, OPTIONS
  headers.set("access-control-allow-methods", "GET, HEAD, OPTIONS");
  headers.set(
    "access-control-allow-headers",
    request.headers.get("access-control-request-headers") || "Range, Content-Type, Authorization",
  );
  headers.set(
    "access-control-expose-headers",
    "Accept-Ranges, Content-Length, Content-Range, ETag, Last-Modified, Cache-Control",
  );

  // [S3] 移除 access-control-allow-credentials 以降低 CSRF 风险
  // 保留 Vary: Origin 以便正确缓存不同来源的响应
  if (origin) {
    appendVary(headers, "Origin");
  }
}

function createCorsHeaders(request) {
  const headers = new Headers();
  applyCors(headers, request);
  headers.set("access-control-max-age", "86400");
  headers.set("content-length", "0");
  return headers;
}

function tuneCacheHeaders(headers, method, pathname, contentType) {
  if (method !== "GET" && method !== "HEAD") {
    headers.set("cache-control", "no-store");
    return;
  }

  if (shouldRewritePlaylist(pathname, contentType)) {
    headers.set("cache-control", "public, max-age=30");
    return;
  }

  if (VIDEO_PATH_RE.test(pathname) && !headers.has("cache-control")) {
    headers.set("cache-control", "public, max-age=86400");
  }
}

function shouldRewritePlaylist(pathname, contentType) {
  return pathname.endsWith(".m3u8") || PLAYLIST_CONTENT_TYPES.some((type) => contentType.includes(type));
}

function shouldRewriteText(contentType) {
  return TEXT_REWRITE_CONTENT_TYPES.some((type) => contentType.includes(type));
}

function rewritePlaylist(text, targetUrl, publicUrl, upstreamOrigin, allowedHosts) {
  const publicOrigin = publicUrl.origin;

  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();

      if (!trimmed) {
        return line;
      }

      if (trimmed.startsWith("#")) {
        return line.replace(/URI=(["'])(.*?)\1/g, (_match, quote, uri) => {
          return `URI=${quote}${rewriteMediaUri(uri, targetUrl, publicOrigin, upstreamOrigin, allowedHosts)}${quote}`;
        });
      }

      return rewriteMediaUri(line, targetUrl, publicOrigin, upstreamOrigin, allowedHosts);
    })
    .join("\n");
}

function rewriteMediaUri(uri, baseUrl, publicOrigin, upstreamOrigin, allowedHosts) {
  const value = uri.trim();

  if (!value || value.startsWith("data:") || value.startsWith("blob:")) {
    return uri;
  }

  const target = new URL(value, baseUrl);

  if (sameHost(target, upstreamOrigin)) {
    return `${publicOrigin}${target.pathname}${target.search}${target.hash}`;
  }

  if (!STRICT_VIDEO_HOST_ALLOWLIST || isAllowedHost(target.hostname, allowedHosts)) {
    return `${publicOrigin}${EXTERNAL_PROXY_PREFIX}${base64UrlEncode(target.href)}`;
  }

  return uri;
}

// [P4] rewriteText 合并替换: 将三次 replaceAll 合并为单次正则替换
// 正则 alternation 从左到右匹配，最长模式（完整 origin）优先，确保替换语义等价
function rewriteText(text, publicUrl, upstreamOrigin) {
  const publicOrigin = publicUrl.origin;
  const publicHost = publicUrl.host;
  const upstreamHost = upstreamOrigin.host;

  // 转义正则特殊字符
  const upstreamOriginEscaped = upstreamOrigin.origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const upstreamHostEscaped = upstreamHost.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  // 单次正则: 完整 origin → //host → 裸 host，最长优先
  const pattern = new RegExp(
    `${upstreamOriginEscaped}|//${upstreamHostEscaped}|${upstreamHostEscaped}`,
    "g",
  );

  return text.replace(pattern, (match) => {
    if (match === upstreamOrigin.origin) return publicOrigin;
    if (match === `//${upstreamHost}`) return `//${publicHost}`;
    return publicHost;
  });
}

function getUpstreamOrigin(env) {
  return env?.UPSTREAM_ORIGIN || DEFAULT_UPSTREAM_ORIGIN;
}

function getAllowedHosts(env, upstreamHostname) {
  const configuredHosts = (env?.ALLOWED_VIDEO_HOSTS || "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);

  return new Set([upstreamHostname.toLowerCase(), ...configuredHosts]);
}

function isAllowedHost(hostname, allowedHosts) {
  const normalized = hostname.toLowerCase();
  return allowedHosts.has(normalized) || [...allowedHosts].some((host) => host.startsWith("*.") && normalized.endsWith(host.slice(1)));
}

function sameHost(url, upstreamOrigin) {
  return url.hostname.toLowerCase() === upstreamOrigin.hostname.toLowerCase();
}

function appendVary(headers, value) {
  const current = headers.get("vary");

  if (!current) {
    headers.set("vary", value);
    return;
  }

  const values = current.split(",").map((item) => item.trim().toLowerCase());
  if (!values.includes(value.toLowerCase())) {
    headers.set("vary", `${current}, ${value}`);
  }
}

function json(value) {
  return new Response(JSON.stringify(value, null, 2), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

// [P1] base64UrlEncode 性能优化: 使用 String.fromCharCode(...bytes) 替代循环拼接
function base64UrlEncode(value) {
  const bytes = new TextEncoder().encode(value);
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlDecode(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }

  return new TextDecoder().decode(bytes);
}
