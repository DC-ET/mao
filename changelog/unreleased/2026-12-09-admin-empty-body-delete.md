### 管理后台

- **修复所有无 body 的 DELETE / POST 请求静默 500**：axios 实例默认 `Content-Type: application/json`，无 body 的请求（删除 Agent / 删除发布文件 / 取消暂存等）到达 Fastify 时触发 `FST_ERR_CTP_EMPTY_JSON_BODY`（「Body cannot be empty」）被兜成 500，前端只见「部分文件删除失败」或毫无反应。请求拦截器现对无 body 请求移除该默认头，空体不再进 JSON 解析器。
