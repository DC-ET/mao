### 后端

- **Git 管理器支持暂存区（staged / changes 分区）**：状态接口新增 `stagedFiles` / `unstagedFiles` / `stagingSupported`，`GET /v1/files/workspace-git-diff` 支持 `scope=staged|unstaged`；新增 `POST /v1/files/workspace-git-stage` / `workspace-git-unstage`，提交与生成提交信息支持 `scope=staged|all`（缺省 `all` 兼容旧客户端）；撤销改动按暂存区与工作区两区并集计算，覆盖只暂存后工作区改回 HEAD 的场景。
- **Git 暂存操作纳入活动记录**：`stage` / `unstage` 复用仓库写锁，记录 `GIT_STAGE` / `GIT_UNSTAGE`；合并 / 变基 / 冲突进行中拒绝，与撤销同口径。

### 前端（桌面 / Web / 安卓）

- **Git 变更页拆分为「暂存的更改」与「更改」**：暂存 / 取消暂存可对文件行、目录右键和分区头执行；两分区各自看 diff（暂存 diff 用独立页签，标题带「已暂存」），同文件可同时在两区；提交只提交暂存区，暂存为空时确认后全量提交；暂存区支持行数与折叠状态分区隔离。
- **侧边栏 Git 页签只读展示两分区**，一步提交按是否有暂存自动选择提交范围；旧后端 / 旧 Electron 自动降级为原单列表与全量提交，不显示暂存按钮。

### 桌面 Electron

- 本地 Git 实现同步三态状态、`scope` diff / 提交、`stage` / `unstage` 与重命名双路径取消暂存；IPC / preload / 类型声明同步新参数与方法；提交生成输入在暂存范围下按 index 取 diff。
