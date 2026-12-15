### 后端

- **`.env.example` 预置飞书机器人通道配置**：新增 `FEISHU_BOT_ENABLED=true` 与 `APP_FEISHU_BOT_SECRET=change-me` 占位（代码默认值不变：关、无密钥）。新部署照模板只需把占位密钥改成随机值即可在管理后台添加飞书机器人，不再出现「后端未配置 APP_FEISHU_BOT_SECRET」报错；不使用飞书通道的部署改回 `false`。
- **Docker 部署自动自举 IM 机器人加密密钥**：`docker/entrypoint.sh` 首次启动即生成并持久化 `APP_FEISHU_BOT_SECRET` / `APP_DINGTALK_BOT_SECRET`（`mao-secrets` 卷，重建容器沿用）；compose 侧新增 `FEISHU_BOT_ENABLED` / `DINGTALK_BOT_ENABLED` 透传（默认 `false`，在 `.env` 里设 `true` 启用对应通道）。手工部署模板（deploy.md）的 `.env` 生成块同步加入这两个密钥与 `FEISHU_BOT_ENABLED=true`，上线检查清单补 IM 机器人专项条目。
