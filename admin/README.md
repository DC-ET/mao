# Mao 管理后台

Vue 3 + TypeScript + Element Plus 管理后台，用于 Agent、模型、用户、技能与会话管理。

## 开发

```bash
npm install
npm run dev    # http://localhost:5200
```

API 通过 Vite 代理转发到 `http://localhost:9080`。

## 构建

```bash
npm run build   # 产物在 dist/
```

生产环境通常由 Nginx 托管静态文件并反代 `/api`。详见根目录 [DEPLOY.md](../DEPLOY.md)。

## 浏览器兼容

构建接入 `@vitejs/plugin-legacy`（`vite.config.ts` 中 `targets: ['chrome >= 61']`）：现代浏览器走现代 chunk，Chromium 61–63 等支持 ES module 但缺动态 `import` / `import.meta.resolve` 的旧内核自动回落到 SystemJS legacy chunk。具体兼容层：

- 入口通过 `src/compat/polyfills.ts` 按需引入 `core-js` polyfill（`Promise.allSettled`、`Promise.withResolvers`、`Array.prototype.flatMap`、`Object.fromEntries`、`Object.hasOwn`、`queueMicrotask` 等）与 `ResizeObserver` 兜底。
- 构建期由 `legacyUnicodeRegexPlugin` 改写 `marked`、`highlight.js`（xml / python / haskell）与 Element Plus 中的 `\p{...}` Unicode 属性转义正则。
- 旧内核下登录、列表、详情、表单与 Markdown 渲染可用；PDF 预览与 Mermaid 图表依赖较新 API，不保证可用（mermaid 加载失败时保留源码块）。flex `gap`、`color-mix()`、`:has()` 等样式会降级，新浏览器不受影响。
- 构建产物会同时生成现代与 legacy 两套 chunk（`dist` 体积约翻倍、构建约 1.5–2 分钟）；需要 **vite ≥ 8.1.4**——更早的 8.0.x 不支持 legacy chunk 的 oxc 压缩会回退 terser，构建慢一倍以上，请勿降级；新增或升级依赖时，如引入含 `\p{...}` 正则的模块，需要确认是否加入该转换插件。

## 时间展示

后台列表、详情、消息记录及移动卡片统一显示 `yyyy-MM-dd HH:mm:ss`（北京时间）。无时区的接口时间按北京时间解释，带 `Z` 或偏移量的时间转换为北京时间；空值显示 `-`，非法值显示「无效时间」。纯日期的统计图坐标与耗时不受影响。

开发时复用 `src/utils/datetime.ts` 的 `formatDateTime`，Element Plus 表格列使用 `formatDateTimeColumn`，不要直接输出原始时间字符串。

## 相关文档

- [README.md](../README.md) — 项目总览
- [CONTRIBUTING.md](../CONTRIBUTING.md) — 贡献指南
