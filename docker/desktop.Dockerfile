# 桌面 / Web 工作台静态构建：产出 desktop/dist（含 version.json，OTA/刷新用）。
# 同源部署（单域名）无需任何构建期注入；split-domain 才需要 VITE_API_BASE_URL。
# 作为一次性 init 容器运行：把 dist 拷进挂载卷后退出。
FROM node:22-bookworm-slim AS build

# desktop 经 tsconfig paths / vite alias 引用 ../shared/contracts（跨端契约包），
# 镜像里必须把 shared/ 放在 WORKDIR 的上一级（/src/../shared）才能解析。
COPY shared/ /shared/
# DocsView 以 ?raw / import.meta.glob 引用仓库 skills/mao-cli 的文档（首次上线清单等），
# 相对路径回溯到仓库根的 skills/，构建镜像需在 /skills 提供同一内容。
COPY skills/ /skills/

WORKDIR /src
# 宽容安装：锁同步时与 npm ci 一致，锁漂移时不阻塞容器构建（理由见 desktop.Dockerfile）
COPY desktop/package.json desktop/package-lock.json ./
# --ignore-scripts：desktop 的 postinstall 会跑 electron-rebuild（为 Electron 壳
# 重编 node-pty，本地开发用）。容器里只产 Web 静态产物（vite 打包 externalize
# 原生模块、不需要 .node 二进制），跳过 Electron 专属生命周期脚本。
RUN npm install --ignore-scripts --no-audit --no-fund
COPY desktop/ ./
RUN npm run build

FROM alpine:3.20
COPY --from=build /src/dist /out
COPY docker/cp-dist.sh /usr/local/bin/cp-dist.sh
RUN chmod +x /usr/local/bin/cp-dist.sh
ENTRYPOINT ["/usr/local/bin/cp-dist.sh"]
