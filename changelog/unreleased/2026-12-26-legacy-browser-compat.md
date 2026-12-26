### 管理后台

- **兼容旧内网电脑的 Chromium 61–63**：接入 `@vitejs/plugin-legacy`（`targets: ['chrome >= 61']`），现代浏览器走现代 chunk，支持 ESM 但缺动态 `import` / `import.meta.resolve` 的旧内核自动回落到 SystemJS legacy chunk；补齐 `core-js`（`Promise.allSettled` / `Promise.withResolvers` / `Array.prototype.flatMap` / `Object.fromEntries` / `Object.hasOwn` / `queueMicrotask` 等）与 `ResizeObserver` 兜底，并在构建期把 `marked`、`highlight.js`（xml / python / haskell）与 Element Plus 按钮中的 `\p{...}` Unicode 属性转义正则改写为旧内核可解析的等价写法；`MarkdownContent` 去掉 `:has()` 选择器，mermaid 加载失败时静默降级并保留源码块。旧内核可正常打开登录、列表、详情、表单与 Markdown 渲染；flex `gap` / `color-mix()` / `:has()` 等样式会降级，PDF 预览与 Mermaid 图表在旧内核不保证可用（不影响其他功能）。

### 前端（桌面 / Web / 安卓）

- **桌面 Web 客户端兼容 Chromium 61–63**：`desktop` 接入 `@vitejs/plugin-legacy`（`targets: ['chrome >= 61']`），旧内核自动回落到 SystemJS legacy chunk；补齐 `core-js`、`abortcontroller-polyfill` 与 `ResizeObserver` 兜底，并在构建期改写 `marked`、Element Plus 与云项目 slug 校验中的 `\p{...}` 正则；Monaco 内置 marked 运行时拼接进 `RegExp` 的 `\p{P}\p{S}` 字符类同样在构建期替换为等价的 `\u{...}` 码点范围，语法高亮加载失败时退化为纯文本代码块，不再拖垮 Markdown 渲染。旧内核可打开登录与会话主流程；Monaco 编辑器、PDF 预览与 Mermaid 图表不保证可用，flex `gap` / `:has()` / `color-mix()` 等样式会降级。
- **Web Embed SDK 兼容 Chromium 61–63**：构建目标降至 `chrome61`，补齐 `Array.prototype.at` / `Object.hasOwn` / `Promise.prototype.finally` 兜底，`crypto.randomUUID` 增加 `getRandomValues` 回落，缺少 `AbortController` 时降级为不中断请求；产物版本更新为 0.3.6，重建 `mao-chat.js` 与 `mao-chat.v0.3.6.js`。
