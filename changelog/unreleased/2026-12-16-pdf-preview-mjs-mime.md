### 前端（桌面 / Web / 安卓）

- **修复 PDF 预览报错 `Setting up fake worker failed: Failed to fetch dynamically imported module`**：nginx 未登记 `.mjs` 类型时，pdf.js 的 worker 脚本以 `application/octet-stream` 返回，浏览器拒绝按 ES module 加载。已在 nginx 配置中为 `.mjs` 补充 `application/javascript` 映射；已有环境在站点 `server { }` 中加 `include /etc/nginx/mime.types; types { application/javascript mjs; }` 后 reload 即可生效。

### 管理后台

- **同步修复管理后台 PDF 预览的 `.mjs` MIME 问题**：管理后台资源经同一 nginx 类型表下发，配置修正后一并生效。
