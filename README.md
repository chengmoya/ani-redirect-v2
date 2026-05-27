# ani-redirect-v2

> 部署在 Cloudflare Workers 上的动画视频流媒体反向代理，将用户请求透明代理到上游源站，并对响应内容进行 URL 重写，使所有上游引用（播放列表、视频分段、字幕、字体等）都通过 Worker 域名访问，从而实现绕过网络限制。

## ✨ 核心特性

- **透明代理** — 用户访问 Worker 域名即可获取上游源站内容，无需修改原始 URL 结构
- **URL 重写** — 自动重写播放列表（m3u8）和文本资源中的上游 URL，确保所有资源请求经过 Worker
- **Cache API 缓存** — 利用 Cloudflare Workers Cache API 缓存视频分段，减少上游请求，降低延迟
- **CORS 支持** — 自动为响应添加 CORS 头，支持跨域视频播放器嵌入
- **主机白名单** — 默认启用严格主机白名单机制，防止 Worker 被滥用为开放代理
- **零外部依赖** — 纯原生 Workers API 实现，无任何 npm 运行时依赖

---

## 🔄 工作原理

```mermaid
flowchart LR
    A[用户请求] --> B[Worker 接收]
    B --> C{路径判断}
    C -->|/__health| D[返回健康状态]
    C -->|/__ani_proxy__/...| E[Base64 解码目标 URL]
    C -->|其他路径| F[拼接上游源站 URL]
    E --> G{主机白名单检查}
    F --> H[代理请求到上游]
    G -->|通过| H
    G -->|拒绝| I[返回 403]
    H --> J{响应类型判断}
    J -->|播放列表 m3u8| K[重写播放列表 URL]
    J -->|文本 HTML/CSS/JS| L[重写文本中的上游引用]
    J -->|二进制 视频/字体| M[直接透传]
    K --> N[返回给用户]
    L --> N
    M --> N
```

**简要流程**：

1. 用户向 Worker 域名发起请求
2. Worker 根据路径判断处理方式（健康检查 / 代理路径 / 透明代理）
3. 对于代理路径，解码 Base64 URL 并验证主机白名单
4. 对于透明代理，将请求 URL 映射到上游源站
5. Worker 向上游源站发起代理请求
6. 根据响应 Content-Type 对内容进行 URL 重写或直接透传
7. 添加 CORS 头和缓存头后返回给用户

---

## 🆕 V2 改进

相比 v1 版本，ani-redirect-v2 应用了 Phase 1–3 共 10 项优化，涵盖安全修复、性能提升和代码质量改进：

| # | 标记 | 优化项 | 类别 | 说明 |
|---|------|--------|------|------|
| 1 | S1 | 开放代理漏洞修复 | 🔴 安全 | [`STRICT_VIDEO_HOST_ALLOWLIST`](src/worker.js:12) 默认值从 `false` 改为 `true`，堵住可被用作开放代理的最大漏洞 |
| 2 | S2 | Base64 解码异常处理 | 🔴 安全 | [`resolveTargetUrl()`](src/worker.js:144) 中对 Base64 解码和 URL 解析添加 try-catch，非法输入返回 400 而非 502 |
| 3 | S3 | CORS 配置收紧 | 🔴 安全 | [`applyCors()`](src/worker.js:325) 移除 `access-control-allow-credentials`，`allow-methods` 收窄为 `GET, HEAD, OPTIONS`，降低 CSRF 风险 |
| 4 | F5 | 代理 URL Scheme 验证 | 🟡 安全 | 解码后的 URL 仅允许 `http:` 和 `https:` 协议，阻止 `file://`、`ftp://` 等非 HTTP(S) 协议被代理 |
| 5 | S4 | 健康检查信息隐藏 | 🟡 安全 | [`/__health`](src/worker.js:98) 端点移除 `upstream` 字段，防止泄露上游源站地址 |
| 6 | Q3 | 错误处理粒度提升 | 🟡 质量 | URL 解析失败返回 400，上游配置无效返回 502，网络错误返回 502，不再统一返回 502 |
| 7 | Q2 | 文本重写范围收窄 | 🟡 质量 | [`TEXT_REWRITE_CONTENT_TYPES`](src/worker.js:51) 移除 `application/json` 和 `text/plain`，避免破坏 JSON API 数据；新增 `application/x-javascript` |
| 8 | P1 | base64UrlEncode 性能优化 | 🟢 性能 | [`base64UrlEncode()`](src/worker.js:491) 使用 `String.fromCharCode(...bytes)` 替代 O(n²) 字符串拼接循环 |
| 9 | P2 | Cache API 缓存 | 🟢 性能 | [`proxyToTarget()`](src/worker.js:176) 利用 `caches.default` 缓存视频分段，减少上游请求；本地开发环境自动降级 |
| 10 | P4 | rewriteText 合并替换 | 🟢 性能 | [`rewriteText()`](src/worker.js:423) 将三次 `replaceAll` 合并为单次正则替换，减少字符串扫描次数 |

---

## 📦 部署指南

### 前置条件

- [Node.js](https://nodejs.org/) 18+ （推荐 LTS 版本）
- [Cloudflare 账户](https://dash.cloudflare.com/sign-up)（免费版即可使用 Workers）
- 已登录 Cloudflare Dashboard 并开通 Workers 服务

### 快速部署

```bash
# 1. 克隆项目
git clone <repository-url>
cd ani-redirect-v2

# 2. 安装依赖
npm install

# 3. 登录 Cloudflare
npx wrangler login

# 4. 部署到 Cloudflare Workers
npm run deploy
```

部署成功后，Wrangler 会输出 Worker 的访问 URL，格式类似：

```
https://ani-redirect-v2.<your-subdomain>.workers.dev
```

### 本地开发测试

```bash
# 启动本地开发服务器
npm run dev
```

本地开发服务器默认监听 `http://localhost:8787`。

> ⚠️ **注意**：Workers Cache API 在 `wrangler dev` 本地环境中不可用，缓存相关操作会自动降级为直接代理，不影响功能测试。

### 语法检查

```bash
npm run check
```

### wrangler.toml 配置说明

[`wrangler.toml`](wrangler.toml) 是 Worker 的部署配置文件，各字段含义如下：

| 字段 | 值 | 说明 |
|------|-----|------|
| `name` | `"ani-redirect-v2"` | Worker 名称，部署后在 Workers Dashboard 中显示，也影响默认的 `*.workers.dev` 子域名 |
| `main` | `"src/worker.js"` | Worker 入口文件路径，使用 ES Module 格式导出 `fetch` 处理函数 |
| `compatibility_date` | `"2025-12-01"` | Workers 运行时兼容性日期，决定可用的 API 特性集 |
| `compatibility_flags` | `["global_fetch_strictly_public"]` | 启用 `fetch()` 严格公共网络访问，阻止 Worker 向自身发起递归请求 |
| `workers_dev` | `true` | 启用 `*.workers.dev` 域名访问 |
| `[vars]` | — | 环境变量段，定义 Worker 运行时可访问的配置项 |
| `UPSTREAM_ORIGIN` | `"https://openani.an-i.workers.dev"` | 上游源站地址，Worker 将请求代理到此源站 |
| `ALLOWED_VIDEO_HOSTS` | `"openani.an-i.workers.dev"` | 允许代理的视频主机白名单，多个主机用逗号分隔 |

---

## ⚙️ 配置说明

### 环境变量

| 变量名 | 必填 | 默认值 | 说明 |
|--------|------|--------|------|
| `UPSTREAM_ORIGIN` | 否 | `https://openani.an-i.workers.dev` | 上游源站完整 URL（含协议），Worker 将所有非代理路径的请求转发到此地址 |
| `ALLOWED_VIDEO_HOSTS` | 否 | `""` (空) | 额外允许代理的主机名列表，逗号分隔。上游源站主机名会自动加入白名单，无需重复添加 |

### 修改上游源站

将 [`wrangler.toml`](wrangler.toml) 中的 `UPSTREAM_ORIGIN` 修改为目标源站地址：

```toml
[vars]
UPSTREAM_ORIGIN = "https://your-upstream-server.example.com"
```

同时更新 `ALLOWED_VIDEO_HOSTS` 以包含新源站可能引用的其他主机：

```toml
[vars]
UPSTREAM_ORIGIN = "https://your-upstream-server.example.com"
ALLOWED_VIDEO_HOSTS = "cdn1.example.com,cdn2.example.com"
```

### 添加白名单主机

当播放列表或视频资源引用了非上游源站的主机时，需要将这些主机添加到白名单：

```toml
[vars]
ALLOWED_VIDEO_HOSTS = "video-cdn.example.com,subtitle-server.example.com"
```

白名单支持通配符格式，例如 `*.example.com` 可匹配所有 `example.com` 子域名。

> 💡 上游源站的主机名会自动包含在白名单中，无需在 `ALLOWED_VIDEO_HOSTS` 中重复添加。

### 配置方式

环境变量可通过以下三种方式配置：

| 方式 | 适用场景 | 操作方法 |
|------|---------|---------|
| `wrangler.toml` `[vars]` 段 | 非敏感配置，随代码版本管理 | 直接编辑 [`wrangler.toml`](wrangler.toml) 中的 `[vars]` 段 |
| Cloudflare Dashboard | 不想修改代码文件 | Workers & Pages → 选择 Worker → Settings → Variables |
| `wrangler secret` | 敏感信息（如含认证令牌的 URL） | 执行 `npx wrangler secret put UPSTREAM_ORIGIN` |

---

## 📖 使用方式

### 透明代理访问

直接访问 Worker 域名下的任意路径，即可获取上游源站对应路径的内容：

```
https://your-worker.workers.dev/api/v1/playlist  →  https://upstream.example.com/api/v1/playlist
https://your-worker.workers.dev/video/ep01.m3u8  →  https://upstream.example.com/video/ep01.m3u8
```

路径和查询参数完全保留，无需任何修改。

### 播放列表自动重写

当 Worker 返回 m3u8 播放列表时，会自动将其中所有上游 URL 重写为 Worker 域名下的 URL：

- **上游源站 URL** → 替换为 `https://your-worker.workers.dev/原始路径`
- **白名单内其他主机 URL** → 替换为 `https://your-worker.workers.dev/__ani_proxy__/<base64编码URL>`
- **非白名单主机 URL** → 保持不变（不重写）

例如，上游返回的 m3u8 内容：

```
#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000
https://upstream.example.com/video/720/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1500000
https://cdn.example.com/video/1080/index.m3u8
```

重写后用户收到的内容：

```
#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000
https://your-worker.workers.dev/video/720/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1500000
https://your-worker.workers.dev/__ani_proxy__/aHR0cHM6Ly9jZG4uZXhhbXBsZS5jb20vdmlkZW8vMTA4MC9pbmRleC5tM3U4
```

### 健康检查端点

访问 `/__health` 可检查 Worker 是否正常运行：

```bash
curl https://your-worker.workers.dev/__health
```

响应示例：

```json
{
  "status": "ok",
  "timestamp": "2025-05-27T12:00:00.000Z"
}
```

> 🔒 V2 版本已移除 `upstream` 字段，防止泄露上游源站地址。

### 视频播放完整流程

以 HLS 视频播放为例，完整请求流程如下：

```
1. 用户请求 → https://worker.dev/anime/ep01.m3u8
2. Worker 代理到 → https://upstream/anime/ep01.m3u8
3. Worker 重写 m3u8 中的 URL 后返回给用户
4. 播放器请求 → https://worker.dev/anime/seg001.ts
5. Worker 代理到 → https://upstream/anime/seg001.ts
6. Worker 缓存并返回视频分段给播放器
7. 重复步骤 4-6 直到播放完成
```

### 在网页中嵌入播放器

Worker 自动添加 CORS 头和 `cross-origin-resource-policy: cross-origin`，并移除 `X-Frame-Options` 和 `Content-Security-Policy` 等限制头，因此可以直接在网页中嵌入视频播放器：

```html
<!DOCTYPE html>
<html>
<head>
  <title>视频播放</title>
  <script src="https://cdn.jsdelivr.net/npm/hls.js@latest"></script>
</head>
<body>
  <video id="player" controls style="width: 100%; max-width: 800px;"></video>
  <script>
    const video = document.getElementById('player');
    const url = 'https://your-worker.workers.dev/anime/ep01.m3u8';

    if (Hls.isSupported()) {
      const hls = new Hls();
      hls.loadSource(url);
      hls.attachMedia(video);
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      // Safari 原生 HLS 支持
      video.src = url;
    }
  </script>
</body>
</html>
```

---

## 🔌 API 端点

| 端点 | 方法 | 说明 |
|------|------|------|
| `/__health` | `GET` | 健康检查，返回 JSON 格式的状态和时间戳 |
| `/__ani_proxy__/<base64url>` | `GET` / `HEAD` | 内部代理路径，`<base64url>` 为 Base64 URL 编码的目标地址。仅允许白名单主机的 http/https URL |
| `/*`（其他所有路径） | `GET` / `HEAD` / `OPTIONS` | 透明代理到上游源站对应路径 |

> `OPTIONS` 请求会返回 204 和 CORS 预检头，不代理到上游。

---

## 🔒 安全机制

### 主机白名单

[`STRICT_VIDEO_HOST_ALLOWLIST`](src/worker.js:12) 默认为 `true`，强制启用主机白名单检查：

- 透明代理路径：仅代理到 `UPSTREAM_ORIGIN` 指定的源站
- 内部代理路径（`/__ani_proxy__/`）：仅代理到白名单内的主机
- 白名单 = 上游源站主机名 + `ALLOWED_VIDEO_HOSTS` 配置的主机
- 支持通配符匹配，如 `*.example.com`
- 不在白名单的主机请求返回 `403 Target host is not allowed`

### Base64 URL Scheme 验证

通过 `/__ani_proxy__/` 路径代理的 URL 解码后必须满足：

- 是合法的 URL（可被 `new URL()` 解析）
- 协议为 `http:` 或 `https:`（阻止 `file://`、`ftp://`、`javascript:` 等协议）
- 非法输入返回 `400 Bad Request`

### CORS 配置

- `access-control-allow-origin`：反射请求 `Origin` 头，无 Origin 时返回 `*`
- `access-control-allow-methods`：仅允许 `GET, HEAD, OPTIONS`
- `access-control-allow-headers`：`Range, Content-Type, Authorization`（或反射预检请求头）
- `access-control-expose-headers`：暴露 `Accept-Ranges, Content-Length, Content-Range` 等视频播放所需头
- **不设置** `access-control-allow-credentials`，降低 CSRF 风险

### 请求头清理

Worker 向上游发起请求前，会移除以下可能泄露用户信息的请求头：

| 移除的请求头 | 原因 |
|-------------|------|
| `cf-connecting-ip` | 防止泄露用户真实 IP |
| `cf-ipcountry` | 防止泄露用户地理位置 |
| `cf-ray` | 防止泄露 Cloudflare 请求追踪信息 |
| `cf-visitor` | 防止泄露访问者协议信息 |
| `x-forwarded-for` | 防止泄露代理链 IP |
| `x-forwarded-proto` | 防止泄露原始协议 |
| `x-real-ip` | 防止泄露真实 IP |

同时移除所有 Hop-by-Hop 头（`connection`、`keep-alive`、`transfer-encoding` 等），并重写 `origin` 和 `referer` 头为上游地址。

### 响应头清理

Worker 返回响应前，会移除以下阻止嵌入播放器的安全策略头：

| 移除的响应头 | 原因 |
|-------------|------|
| `content-security-policy` | 允许在 iframe 中嵌入播放 |
| `content-security-policy-report-only` | 同上 |
| `x-frame-options` | 允许在 iframe 中嵌入播放 |
| `clear-site-data` | 防止清除用户站点数据 |

同时设置 `cross-origin-resource-policy: cross-origin`，确保跨域资源可被播放器加载。

---

## 📁 项目结构

```
ani-redirect-v2/
├── src/
│   └── worker.js          # Worker 主入口，包含所有代理逻辑
├── plans/
│   └── optimization-plan.md  # V1 → V2 优化实施方案文档
├── .gitignore              # Git 忽略规则（.wrangler/、node_modules/）
├── package.json            # 项目配置与脚本
├── package-lock.json       # 依赖锁定文件
└── wrangler.toml           # Cloudflare Workers 部署配置
```

### 核心文件说明

#### [`src/worker.js`](src/worker.js)

Worker 全部逻辑的单一入口文件，主要包含以下模块：

| 函数 / 常量 | 行号 | 说明 |
|-------------|------|------|
| [`DEFAULT_UPSTREAM_ORIGIN`](src/worker.js:7) | 7 | 默认上游源站地址 |
| [`EXTERNAL_PROXY_PREFIX`](src/worker.js:8) | 8 | 内部代理路径前缀 `/__ani_proxy__/` |
| [`STRICT_VIDEO_HOST_ALLOWLIST`](src/worker.js:12) | 12 | 主机白名单开关，默认 `true` |
| [`handleRequest()`](src/worker.js:80) | 80–142 | 主请求处理函数，路由分发与错误处理 |
| [`resolveTargetUrl()`](src/worker.js:144) | 144–174 | 根据路径判断目标 URL（透明代理 / Base64 代理） |
| [`proxyToTarget()`](src/worker.js:176) | 176–268 | 核心代理逻辑：缓存查找 → 代理请求 → 内容重写 → 缓存写入 |
| [`rewritePlaylist()`](src/worker.js:378) | 378–399 | m3u8 播放列表 URL 重写 |
| [`rewriteText()`](src/worker.js:423) | 423–443 | HTML/CSS/JS 文本中的上游 URL 替换（单次正则） |
| [`rewriteMediaUri()`](src/worker.js:401) | 401–419 | 单个媒体 URI 重写（上游主机 → 透明路径，白名单主机 → 代理路径） |
| [`base64UrlEncode()`](src/worker.js:491) | 491–497 | URL 安全 Base64 编码 |
| [`base64UrlDecode()`](src/worker.js:499) | 499–509 | URL 安全 Base64 解码 |

---

## 🛠 技术栈

| 技术 | 版本 / 规格 | 说明 |
|------|------------|------|
| Cloudflare Workers | — | 边缘计算运行时，全球分布式部署 |
| Workers Cache API | — | 边缘缓存，缓存视频分段减少回源 |
| Wrangler | 4.93.0 | Cloudflare 官方 CLI 开发部署工具 |
| ES Module | — | Worker 入口使用 `export default { fetch() }` 格式 |
| 零外部依赖 | — | 运行时无任何 npm 依赖，纯原生 API 实现 |

---

## 📄 License

[MIT License](https://opensource.org/licenses/MIT)

Copyright © 2025 ani-redirect-v2 contributors
