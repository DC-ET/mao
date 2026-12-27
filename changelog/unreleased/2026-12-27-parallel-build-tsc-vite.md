### 后端

- **前端构建并行执行类型检查与打包**：`desktop` / `admin` 的 `npm run build` 改为通过 `scripts/run-parallel.cjs` 并行跑 `vue-tsc -b` 与 `vite build`（任一失败立即中止其余命令并退出非 0，两者都通过才继续产物校验与发布）。4 核机器实测部署整脚本 desktop 192s → 166s、admin 100s → 86s（各约 −14%）；与 vite 打包抢 CPU 使打包本身略慢（desktop 2m21s → 2m44s），核数更多时收益更接近类型检查耗时全额。
