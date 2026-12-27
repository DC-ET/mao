### 后端

- **部署脚本改为暂存构建 + 原子化发布**：`deploy-admin.sh` / `deploy-desktop.sh` 先把产物构建进暂存目录（`MAO_BUILD_OUT_DIR=dist.build`），校验通过后复制到 `dist.new`，再以目录重命名切换上线。构建或复制中途被打断不再清空线上目录（此前 vite 构建直接清线上 `dist`，中断会造成线上资源全量 404/500 数分钟），部署窗口也不再出现资源 404/500。配套 `desktop`/`admin` 的 `vite.config`、构建后校验脚本（`check-main-chunk` / `check-dynamic-imports`）与 `sync-embed-sdk` 统一支持 `MAO_BUILD_OUT_DIR`；本地 `npm run build` 与 electron 打包行为不变。
