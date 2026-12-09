### 后端

- **修复 Docker 运行模式 browser-use 直播/截图中文显示为豆腐块**：`mao-runtime` 镜像基于 slim 基础镜像、不含任何 CJK 字体，系统 Chrome 渲染中文时找不到字形；`Dockerfile.runtime` 增加独立字体层（`fonts-noto-cjk` + `fonts-noto-color-emoji`），字体变更不失效 chrome/npm 层构建缓存。docker 模式用户需重建镜像（`bash scripts/build-runtime-image.sh`）生效。
