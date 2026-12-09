# 管理后台静态构建：产出 admin/dist（Vite base=/admin/）。
# 作为一次性 init 容器运行：启动时把 dist 拷进挂载卷后退出，
# nginx 挂同一卷对外服务（docker-compose.yml）。
FROM node:22-bookworm-slim AS build

# admin 经 tsconfig paths / vite alias 引用 ../shared/contracts（跨端契约包），
# 镜像里必须把 shared/ 放在 WORKDIR 的上一级（/src/../shared）才能解析。
COPY shared/ /shared/

WORKDIR /src
# 宽容安装：锁同步时与 npm ci 一致，锁漂移时不阻塞容器构建（理由见 desktop.Dockerfile）
COPY admin/package.json admin/package-lock.json ./
RUN npm install --no-audit --no-fund
COPY admin/ ./
RUN npm run build

FROM alpine:3.20
COPY --from=build /src/dist /out
COPY docker/cp-dist.sh /usr/local/bin/cp-dist.sh
RUN chmod +x /usr/local/bin/cp-dist.sh
ENTRYPOINT ["/usr/local/bin/cp-dist.sh"]
