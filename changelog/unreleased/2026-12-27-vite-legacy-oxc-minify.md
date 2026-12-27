### 后端

- **升级 Vite 到 8.4.6，legacy chunk 改用 oxc 压缩**：此前 Vite 8.0.13 不支持 legacy chunk 的 oxc minifier，legacy 阶段回退到 terser（约占该阶段三成耗时）。升级后 desktop 前端 vite 构建 4m15s → 2m21s（部署整脚本约 5.5 分钟 → 3.2 分钟）、admin 2m25s → 1m14s（约 3.1 分钟 → 1.7 分钟）；legacy chunk、polyfill 与 `nomodule` 回退入口均保持不变，Chromium 61–63 旧内核兼容行为无变化。
