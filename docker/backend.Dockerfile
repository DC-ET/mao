# Mao 后端镜像：构建 TypeScript 后端并以内嵌方式运行（CLOUD host 运行时）。
# 内置技能根 /opt/mao/skills 不打进镜像：由 compose 把仓库 skills/ 只读挂载进来
# （内置技能白名单 skills/builtin.json 从 dist 模块位置向上回溯，见
# backend-ts/src/harness/skill/builtin-skill-catalog.ts）。
# 数据目录全部走挂载卷，见 docker-compose.yml。
FROM node:22-bookworm-slim

# bash/git：Agent 云端 shell 与 Git 工作区依赖；python3/make/g++：node-pty 本地编译
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash git ca-certificates curl \
    python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/mao

# @mao/contracts 是 file:../shared/contracts 真实依赖，npm install / tsc / 运行时
# 都按相对路径解析，必须先于依赖安装就位（/opt/mao/shared）。
COPY shared/ ./shared/

WORKDIR /opt/mao/backend-ts

# 先装依赖再拷源码，锁文件不变时命中缓存层。
# 用宽容安装（npm install）：锁同步时与 npm ci 结果一致，锁漂移时只补缺失项，
# 不至于让容器构建死于本地开发常见的 lock 漂移。
COPY backend-ts/package.json backend-ts/package-lock.json ./
RUN npm install --no-audit --no-fund

COPY backend-ts/ ./
RUN npm run build \
  && npm prune --omit=dev

COPY docker/entrypoint.sh /usr/local/bin/mao-entrypoint.sh
RUN chmod +x /usr/local/bin/mao-entrypoint.sh

EXPOSE 9080

# secrets 卷内自动生成并持久化 JWT_SECRET 等（见 entrypoint）
VOLUME ["/opt/mao-data"]

ENTRYPOINT ["/usr/local/bin/mao-entrypoint.sh"]
CMD ["node", "dist/main.js"]
