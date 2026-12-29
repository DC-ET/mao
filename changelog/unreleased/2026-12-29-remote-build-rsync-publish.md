### 后端

- **支持异地构建 + rsync 发布**：新增 `scripts/publish-artifacts.sh`，构建机构建产物 rsync 到组件目录下 `dist.new/`（含 `manifest.json`，`git_sha` 必须与服务器 `/opt/mao` HEAD 一致，否则拒绝发布），再 ssh 触发发布脚本完成校验 → 原子切换（旧版留 `dist.old` 可 `--rollback`）→ 后端蓝绿重启 → 探测 → 失败自动回滚。前后端（admin / desktop / backend）统一走该链路，构建不再占用服务器资源；对接说明见 `docs/guides/remote-build-rsync-deploy.md`（可直接提供给构建机 AI Agent）。
