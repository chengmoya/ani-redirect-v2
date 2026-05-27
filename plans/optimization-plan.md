# ani-redirect 优化实施方案

> **项目**: Cloudflare Workers 动画视频流媒体反向代理  
> **约束**: 用户通过链接直接访问，不能添加认证机制，所有优化必须保持链接直接可用  
> **涉及文件**: [`src/worker.js`](src/worker.js), [`wrangler.toml`](wrangler.toml), [`package.json`](package.json)

---

## 实施阶段总览

```mermaid
gantt
    title 优化实施阶段
    dateFormat X
    axisFormat %s
    section Phase 1 - P0 安全修复
    S1 开放代理漏洞           :a1, 0, 1
    S2 Base64解码异常处理      :a2, 1, 2
    S3 CORS配置收紧           :a3, 2, 3
    section Phase 2 - P1 性能与质量
    F5 Scheme验证             :b1, 3, 4
    S4 健康检查信息泄露        :b2, 4, 5
    Q3 错误处理粒度            :b3, 5, 6
    Q2 文本重写范围过宽        :b4, 6, 7
    P1 base64编码优化          :b5, 7, 8
    P2 Cache API缓存           :b6, 8, 9
    section Phase 3 - P2-P3 低优先级
    P4 rewriteText合并扫描     :c1, 9, 10
    Q4 wrangler版本锁定        :c2, 10, 11
```

---

## Phase 1: P0 安全修复（必须优先实施）

### S1: 开放代理漏洞

**问题**: [`STRICT_VIDEO_HOST_ALLOWLIST`](src/worker.js:4) 默认为 `false`，导致 [`resolveTargetUrl()`](src/worker.js:107) 中第 113 行的 host 检查被跳过。任何人可通过 `/__ani_proxy__/<base64url>` 将 Worker 作为开放代理访问任意互联网资源。同样，[`rewriteMediaUri()`](src/worker.js:291) 第 304 行在 `STRICT_VIDEO_HOST_ALLOWLIST` 为 `false` 时也会将任意主机 URL 重写为代理路径。

**修改方案**:

| # | 位置 | 修改内容 |
|---|------|---------|
| 1 | [`src/worker.js:4`](src/worker.js:4) | 将 `const STRICT_VIDEO_HOST_ALLOWLIST = false;` 改为 `const STRICT_VIDEO_HOST_ALLOWLIST = true;` |

**无需修改 `wrangler.toml`** — 当前 [`wrangler.toml:9`](wrangler.toml:9) 已配置 `ALLOWED_VIDEO_HOSTS = "openani.an-i.workers.dev"`，加上 [`getAllowedHosts()`](src/worker.js:326) 自动包含 upstream hostname，所以将默认值改为 `true` 后，已允许的视频主机不受影响。

**风险评估**:
- ⚠️ **副作用**: 如果有用户依赖当前默认值 `false` 来代理非白名单主机的内容，改为 `true` 后这些请求会返回 403
- ✅ **应对**: 这是**预期行为**，正是修复漏洞的目的。用户可通过 `wrangler.toml` 的 `ALLOWED_VIDEO_HOSTS` 添加需要的主机
- ✅ **直接链接访问**: 不受影响 — 白名单内的主机仍正常代理

---

### S2: Base64 解码无异常处理

**问题**: [`resolveTargetUrl()`](src/worker.js:107) 第 110-111 行，`base64UrlDecode(encoded)` 可能因非法 base64 抛出 `DOMException`，`new URL(decodedUrl)` 可能因无效 URL 抛出 `TypeError`。这些异常会被外层 [`fetch()`](src/worker.js:54) 的 catch 捕获并返回 502，语义不正确。

**修改方案**:

| # | 位置 | 修改内容 |
|---|------|---------|
| 1 | [`src/worker.js:107-118`](src/worker.js:107) | 在 `resolveTargetUrl()` 的外部代理分支中添加 try-catch |

具体代码变更 — 将 [`resolveTargetUrl()`](src/worker.js:107) 修改为：

```javascript
function resolveTargetUrl(publicUrl, upstreamOrigin, allowedHosts) {
  if (publicUrl.pathname.startsWith(EXTERNAL_PROXY_PREFIX)) {
    const encoded = publicUrl.pathname.slice(EXTERNAL_PROXY_PREFIX.length);
    let decodedUrl;
    let targetUrl;
    try {
      decodedUrl = base64UrlDecode(encoded);
      targetUrl = new URL(decodedUrl);
    } catch {
      return { error: 400 };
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
```

同时需要修改 [`handleRequest()`](src/worker.js:70) 中对 `resolveTargetUrl()` 返回值的处理，增加对 `{ error: 400 }` 的判断：

```javascript
const targetUrl = resolveTargetUrl(publicUrl, upstreamOrigin, allowedHosts);

if (targetUrl && targetUrl.error === 400) {
  return new Response("Bad Request: invalid proxy URL.", {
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
```

**风险评估**:
- ✅ **副作用**: 无 — 之前返回 502 的非法请求现在返回更准确的 400
- ✅ **直接链接访问**: 不受影响 — 合法的 base64 编码 URL 不受影响

---

### S3: CORS 配置过于宽松

**问题**: [`applyCors()`](src/worker.js:217) 第 219 行直接反射 `Origin` 头，第 231 行设置 `access-control-allow-credentials: true`。对于视频播放场景，credentials 不是必需的，但增加了 CSRF 风险。

**修改方案**:

| # | 位置 | 修改内容 |
|---|------|---------|
| 1 | [`src/worker.js:230-233`](src/worker.js:230) | 移除 `access-control-allow-credentials: true` 的设置 |

具体代码变更 — 在 [`applyCors()`](src/worker.js:217) 中删除以下代码块：

```javascript
// 删除这段
if (origin) {
  headers.set("access-control-allow-credentials", "true");
  appendVary(headers, "Origin");
}
```

同时修改第 219 行，当无 Origin 时仍返回 `*`，有 Origin 时反射 Origin 并添加 Vary：

```javascript
function applyCors(headers, request) {
  const origin = request.headers.get("origin");
  headers.set("access-control-allow-origin", origin || "*");
  headers.set("access-control-allow-methods", "GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS");
  headers.set(
    "access-control-allow-headers",
    request.headers.get("access-control-request-headers") || "Range, Content-Type, Authorization",
  );
  headers.set(
    "access-control-expose-headers",
    "Accept-Ranges, Content-Length, Content-Range, ETag, Last-Modified, Cache-Control",
  );

  if (origin) {
    appendVary(headers, "Origin");
  }
}
```

**风险评估**:
- ⚠️ **副作用**: 如果有前端代码依赖 `withCredentials: true` 发起跨域请求携带 Cookie，移除 credentials 后这些请求会失败
- ✅ **应对**: 视频播放器（HLS.js、DPlayer 等）默认不使用 credentials 模式，不受影响。本项目的使用场景是直接链接访问，不涉及 Cookie 认证
- ✅ **直接链接访问**: 不受影响 — 直接链接访问不经过 CORS 预检

---

## Phase 2: P1 性能与代码质量

### F5: 代理 URL Scheme 验证

**问题**: [`resolveTargetUrl()`](src/worker.js:107) 中解码后的 URL 未验证 scheme，`file://`、`ftp://` 等非 HTTP(S) URL 也可被代理。

**修改方案**:

| # | 位置 | 修改内容 |
|---|------|---------|
| 1 | [`src/worker.js:107-118`](src/worker.js:107) | 在 `resolveTargetUrl()` 的 try 块中，`new URL()` 成功后添加 scheme 验证 |

在 S2 修改后的 `resolveTargetUrl()` try 块中添加：

```javascript
try {
  decodedUrl = base64UrlDecode(encoded);
  targetUrl = new URL(decodedUrl);
} catch {
  return { error: 400 };
}

if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
  return { error: 400 };
}
```

**风险评估**:
- ✅ **副作用**: 无 — `file://`、`ftp://` 等协议本就不应被代理
- ✅ **直接链接访问**: 不受影响

---

### S4: 健康检查信息泄露

**问题**: [`handleRequest()`](src/worker.js:70) 第 79-83 行的健康检查端点暴露了 `upstream` 字段，泄露上游源站地址。

**修改方案**:

| # | 位置 | 修改内容 |
|---|------|---------|
| 1 | [`src/worker.js:79-83`](src/worker.js:79) | 从健康检查响应中移除 `upstream` 字段 |

```javascript
if (publicUrl.pathname === INTERNAL_HEALTH_PATH) {
  return json({
    ok: true,
    time: new Date().toISOString(),
  });
}
```

**风险评估**:
- ✅ **副作用**: 运维人员无法通过健康检查端点确认当前 upstream 配置
- ✅ **应对**: 如需确认 upstream，可通过 `wrangler.toml` 直接查看；也可通过 Cloudflare Dashboard 环境变量确认
- ✅ **直接链接访问**: 不受影响

---

### Q3: 错误处理粒度不足

**问题**: [`fetch()`](src/worker.js:54) 的外层 catch 统一返回 502，无法区分 URL 解析失败（应为 400）和网络错误（应为 502）。

**修改方案**:

| # | 位置 | 修改内容 |
|---|------|---------|
| 1 | [`src/worker.js:70-71`](src/worker.js:70) | 在 `handleRequest()` 中对 `new URL(request.url)` 添加 try-catch |
| 2 | [`src/worker.js:93`](src/worker.js:93) | 对 `new URL(getUpstreamOrigin(env))` 添加 try-catch |

```javascript
async function handleRequest(request, env) {
  let publicUrl;
  try {
    publicUrl = new URL(request.url);
  } catch {
    return new Response("Bad Request: invalid URL.", {
      status: 400,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  // ... HTTP 升级和健康检查逻辑不变 ...

  let upstreamOrigin;
  try {
    upstreamOrigin = new URL(getUpstreamOrigin(env));
  } catch {
    return new Response("Bad Gateway: invalid upstream origin.", {
      status: 502,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  // ... 后续逻辑不变 ...
}
```

**风险评估**:
- ✅ **副作用**: 无 — 只是让错误响应更精确
- ✅ **直接链接访问**: 不受影响

---

### Q2: 文本重写范围过宽

**问题**: [`TEXT_REWRITE_CONTENT_TYPES`](src/worker.js:41) 包含 `application/json` 和 `text/plain`，导致 JSON API 响应和纯文本内容被 [`rewriteText()`](src/worker.js:311) 错误替换。例如 JSON 中的 `"server": "openani.an-i.workers.dev"` 会被替换，破坏 API 数据。

**修改方案**:

| # | 位置 | 修改内容 |
|---|------|---------|
| 1 | [`src/worker.js:41-48`](src/worker.js:41) | 从 `TEXT_REWRITE_CONTENT_TYPES` 中移除 `application/json` 和 `text/plain` |

```javascript
const TEXT_REWRITE_CONTENT_TYPES = [
  "text/html",
  "text/css",
  "application/javascript",
  "text/javascript",
];
```

**风险评估**:
- ⚠️ **副作用**: 如果上游返回的 JSON 或纯文本中包含上游源站 URL 引用，这些引用将不再被重写为代理 URL
- ✅ **应对**: JSON API 数据中的 URL 替换本就是错误行为（会破坏数据完整性）。对于 JSON 中的视频 URL，HLS 播放器会自行解析 m3u8 中的 URL，不依赖 JSON 重写。纯文本中的 URL 替换也不是核心功能
- ✅ **直接链接访问**: 不受影响 — 视频/播放列表路径的重写逻辑独立不受影响

---

### P1: base64UrlEncode 低效

**问题**: [`base64UrlEncode()`](src/worker.js:367) 第 371-373 行使用字符串拼接循环，每次迭代创建新字符串对象，时间复杂度为 O(n²)。

**修改方案**:

| # | 位置 | 修改内容 |
|---|------|---------|
| 1 | [`src/worker.js:367-376`](src/worker.js:367) | 改用 `String.fromCharCode(...bytes)` |

```javascript
function base64UrlEncode(value) {
  const bytes = new TextEncoder().encode(value);
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}
```

**风险评估**:
- ⚠️ **副作用**: `String.fromCharCode(...bytes)` 使用展开运算符，对于超大字符串可能超出调用栈限制。但本项目 base64 编码的输入是 URL（通常 < 2048 字节），远低于 V8 的调用栈限制（约 65535 参数）
- ✅ **应对**: 无需额外处理，URL 长度在安全范围内
- ✅ **直接链接访问**: 不受影响 — 编码结果完全相同

---

### P2: 未利用 Cache API

**问题**: 视频分段（.ts/.m4s 等）每次请求都从上游获取，未利用 Cloudflare Workers 的 `caches.default` API 缓存。

**修改方案**:

| # | 位置 | 修改内容 |
|---|------|---------|
| 1 | [`src/worker.js:126`](src/worker.js:126) | 在 `proxyToTarget()` 开头添加缓存查找逻辑 |
| 2 | [`src/worker.js:126`](src/worker.js:126) | 在获取到视频分段响应后写入缓存 |

在 [`proxyToTarget()`](src/worker.js:126) 中添加缓存逻辑：

```javascript
async function proxyToTarget(request, targetUrl, publicUrl, upstreamOrigin, allowedHosts) {
  // 仅对 GET 请求的视频分段尝试缓存
  const isCacheable = request.method === "GET" && VIDEO_PATH_RE.test(targetUrl.pathname);

  if (isCacheable) {
    const cache = caches.default;
    const cacheKey = new Request(targetUrl.href, { method: "GET" });
    const cachedResponse = await cache.match(cacheKey);
    if (cachedResponse) {
      return cachedResponse;
    }
  }

  // ... 原有的代理请求逻辑 ...

  // 在构建最终响应后，对可缓存的响应写入缓存
  // 注意：需要在最终 Response 构建后添加缓存写入
  if (isCacheable && upstreamResponse.status === 200) {
    const cache = caches.default;
    const cacheKey = new Request(targetUrl.href, { method: "GET" });
    // 使用 response.clone() 因为 response 只能被消费一次
    await cache.put(cacheKey, finalResponse.clone());
  }

  return finalResponse;
}
```

**重要实现细节**:
- 缓存 key 使用**上游原始 URL**（`targetUrl.href`），而非代理 URL，避免缓存键冲突
- 仅缓存 `GET` 请求且路径匹配 `VIDEO_PATH_RE` 的 200 响应
- 播放列表（.m3u8）不缓存到 Cache API（已有 `cache-control: max-age=30` 的 HTTP 缓存策略）
- 需要重构 `proxyToTarget()` 的返回逻辑，将最终 Response 赋值给变量以便 clone

**风险评估**:
- ⚠️ **副作用**: 缓存的视频分段可能过期后仍被返回；Cache API 存储有容量限制
- ✅ **应对**: 依赖 `tuneCacheHeaders()` 设置的 `cache-control` 头，`caches.default` 会尊重 HTTP 缓存语义。当前视频分段已设置 `max-age=86400`，Cache API 会在 TTL 过期后自动失效
- ⚠️ **副作用**: `caches.default` 在 `wrangler dev` 本地开发环境中不可用，会抛异常
- ✅ **应对**: 添加 try-catch 包裹缓存操作，缓存失败时降级为直接代理
- ✅ **直接链接访问**: 不受影响 — 缓存命中时返回相同内容，缓存未命中时行为与原来一致

---

## Phase 3: P2-P3 低优先级

### P4: rewriteText 三次扫描合并

**问题**: [`rewriteText()`](src/worker.js:311) 对文本进行三次 `replaceAll` 扫描，每次都遍历整个字符串。

**修改方案**:

| # | 位置 | 修改内容 |
|---|------|---------|
| 1 | [`src/worker.js:311-320`](src/worker.js:311) | 合并为单次正则替换 |

```javascript
function rewriteText(text, publicUrl, upstreamOrigin) {
  const publicOrigin = publicUrl.origin;
  const publicHost = publicUrl.host;
  const upstreamHost = upstreamOrigin.host;
  const upstreamOriginEscaped = upstreamOrigin.origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const upstreamHostEscaped = upstreamHost.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  // 单次替换：先匹配完整 origin，再匹配 //host 形式，最后匹配裸 host
  const pattern = new RegExp(
    `${upstreamOriginEscaped}|//${upstreamHostEscaped}|${upstreamHostEscaped}`,
    "g"
  );

  return text.replace(pattern, (match) => {
    if (match === upstreamOrigin.origin) return publicOrigin;
    if (match === `//${upstreamHost}`) return `//${publicHost}`;
    return publicHost;
  });
}
```

**风险评估**:
- ⚠️ **副作用**: 正则替换的顺序依赖性 — 必须确保完整 origin 优先匹配，否则 `https://openani.an-i.workers.dev` 中的 `openani.an-i.workers.dev` 部分可能先被替换为 publicHost，导致结果为 `https://newhost.an-i.workers.dev` 而非 `https://newhost/newpath`
- ✅ **应对**: 正则引擎按从左到右的顺序匹配 alternation，且优先匹配最长的。`upstreamOrigin.origin`（如 `https://openani.an-i.workers.dev`）比 `upstreamHost`（如 `openani.an-i.workers.dev`）更长，正则引擎会优先匹配。但为安全起见，将最长模式放在 alternation 最前面
- ✅ **直接链接访问**: 不受影响 — 替换结果与原三次 `replaceAll` 语义等价

---

### Q4: wrangler 版本锁定

**问题**: [`package.json:12`](package.json:12) 中 `"wrangler": "latest"` 可能导致不同时间部署时使用不同版本的 wrangler，引入不可预期的行为变化。

**修改方案**:

| # | 位置 | 修改内容 |
|---|------|---------|
| 1 | [`package.json:12`](package.json:12) | 将 `"wrangler": "latest"` 改为具体版本号 |

```json
"devDependencies": {
  "wrangler": "4.14.1"
}
```

> 注：具体版本号应在实施时查询 `npm view wrangler version` 获取最新稳定版

**风险评估**:
- ⚠️ **副作用**: 锁定版本后需要手动更新以获取安全补丁和新功能
- ✅ **应对**: 定期检查 wrangler 更新，有意地升级版本号
- ✅ **直接链接访问**: 不受影响

---

## 修改依赖关系与实施顺序

```mermaid
flowchart TD
    S1[S1: STRICT默认值改true] --> S2[S2: resolveTargetUrl try-catch]
    S2 --> F5[F5: Scheme验证]
    S2 --> Q3[Q3: handleRequest URL try-catch]
    S3[S3: 移除allow-credentials] --> S3_done[独立修改 无依赖]
    S4[S4: 移除upstream字段] --> S4_done[独立修改 无依赖]
    Q2[Q2: 移除json/plain重写] --> Q2_done[独立修改 无依赖]
    P1[P1: base64UrlEncode优化] --> P1_done[独立修改 无依赖]
    Q2 --> P2[P2: Cache API - 需确认重写范围后再加缓存]
    P4[P4: rewriteText合并] --> P4_done[独立修改 无依赖]
    Q4[Q4: wrangler版本锁定] --> Q4_done[独立修改 无依赖]

    style S1 fill:#ff6b6b,color:#fff
    style S2 fill:#ff6b6b,color:#fff
    style S3 fill:#ff6b6b,color:#fff
    style F5 fill:#ffd93d,color:#333
    style S4 fill:#ffd93d,color:#333
    style Q3 fill:#ffd93d,color:#333
    style Q2 fill:#ffd93d,color:#333
    style P1 fill:#ffd93d,color:#333
    style P2 fill:#ffd93d,color:#333
    style P4 fill:#6bcb77,color:#fff
    style Q4 fill:#6bcb77,color:#fff
```

**推荐实施顺序**（按此顺序逐项修改，每项修改后验证）：

| 步骤 | 优化项 | 依赖说明 |
|------|--------|---------|
| 1 | S1: STRICT 默认值改 true | 无依赖，最先修堵最大漏洞 |
| 2 | S2: resolveTargetUrl try-catch | 修改同一函数，紧跟 S1 |
| 3 | F5: Scheme 验证 | 在 S2 修改后的 try 块中添加，依赖 S2 |
| 4 | S3: 移除 allow-credentials | 独立修改，无依赖 |
| 5 | S4: 移除 upstream 字段 | 独立修改，无依赖 |
| 6 | Q3: handleRequest URL try-catch | 独立修改，无依赖 |
| 7 | Q2: 移除 json/plain 重写 | 独立修改，建议在 P2 之前 |
| 8 | P1: base64UrlEncode 优化 | 独立修改，无依赖 |
| 9 | P2: Cache API 缓存 | 依赖 Q2 完成后确认重写范围，且需重构 proxyToTarget 返回逻辑 |
| 10 | P4: rewriteText 合并 | 独立修改，无依赖 |
| 11 | Q4: wrangler 版本锁定 | 独立修改，最后做 |

---

## wrangler.toml 配置同步

| 优化项 | 是否需要修改 wrangler.toml | 说明 |
|--------|--------------------------|------|
| S1 | ❌ 不需要 | 当前已配置 `ALLOWED_VIDEO_HOSTS`，改默认值即可 |
| S2 | ❌ 不需要 | 纯代码逻辑修改 |
| S3 | ❌ 不需要 | 纯代码逻辑修改 |
| F5 | ❌ 不需要 | 纯代码逻辑修改 |
| S4 | ❌ 不需要 | 纯代码逻辑修改 |
| Q3 | ❌ 不需要 | 纯代码逻辑修改 |
| Q2 | ❌ 不需要 | 纯代码逻辑修改 |
| P1 | ❌ 不需要 | 纯代码逻辑修改 |
| P2 | ❌ 不需要 | Cache API 使用 `caches.default`，无需配置 |
| P4 | ❌ 不需要 | 纯代码逻辑修改 |
| Q4 | ❌ 不需要 | 修改 `package.json`，不涉及 `wrangler.toml` |

**结论**: 本次所有优化项均不需要修改 [`wrangler.toml`](wrangler.toml)。

---

## 综合风险评估

### 高风险修改（需特别注意）

| 修改项 | 风险 | 缓解措施 |
|--------|------|---------|
| S1 | 部分用户可能依赖开放代理功能 | 这是预期行为变更；可通过 `ALLOWED_VIDEO_HOSTS` 添加需要的主机 |
| P2 | Cache API 在本地开发环境不可用 | try-catch 降级；缓存可能返回过期内容，依赖 HTTP 缓存语义自动失效 |
| P4 | 正则替换顺序可能导致替换结果不一致 | 将最长模式放在 alternation 最前面；充分测试 |

### 低风险修改

| 修改项 | 风险 | 缓解措施 |
|--------|------|---------|
| S2 | 无 | 返回更准确的 HTTP 状态码 |
| S3 | 前端 withCredentials 请求会失败 | 视频播放器不使用 credentials 模式 |
| F5 | 无 | 非HTTP协议本不应被代理 |
| S4 | 运维无法通过健康检查确认 upstream | 可通过配置文件确认 |
| Q3 | 无 | 错误响应更精确 |
| Q2 | JSON/纯文本中的上游URL不再被重写 | 这类重写本就是错误行为 |
| P1 | 超大字符串可能超出调用栈 | URL长度远低于限制 |
| Q4 | 需手动更新版本 | 定期检查更新 |

### 对"直接链接访问"的影响

**所有优化项均不影响用户的直接链接访问方式**。原因：

1. **S1**: 白名单内的主机仍正常代理，直接链接访问的 URL 路径不变
2. **S2/S3/F5/Q3**: 仅影响异常请求的处理方式，正常请求不受影响
3. **S4**: 健康检查端点不是用户访问路径
4. **Q2**: 视频/播放列表的重写逻辑独立，不受影响
5. **P1/P4**: 内部实现优化，输入输出不变
6. **P2**: 缓存命中返回相同内容，未命中行为不变
7. **Q4**: 开发工具版本，不影响运行时行为

---

## 验证清单

每项修改完成后，应验证以下场景：

- [ ] 直接访问 Worker 域名根路径，能正常代理到 upstream
- [ ] 访问 `/__ani_proxy__/<base64编码的允许主机URL>`，正常代理
- [ ] 访问 `/__ani_proxy__/<base64编码的非允许主机URL>`，返回 403（S1 修复后）
- [ ] 访问 `/__ani_proxy__/<非法base64>`，返回 400（S2 修复后）
- [ ] 访问 `/__ani_proxy__/<base64编码的ftp://URL>`，返回 400（F5 修复后）
- [ ] 视频播放器跨域请求正常工作，无 credentials 头（S3 修复后）
- [ ] 访问 `/__health`，不包含 upstream 字段（S4 修复后）
- [ ] m3u8 播放列表中的 URL 正确重写
- [ ] 视频 .ts/.m4s 分段正常加载
- [ ] JSON API 响应不被错误替换（Q2 修复后）
