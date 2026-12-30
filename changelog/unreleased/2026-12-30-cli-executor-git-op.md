### 终端 CLI（mao-agent）

- **LOCAL 会话远程 Git 管理在 mao-agent 执行端可用**：新版 `mao-agent`（交互 `local` 与常驻 `local --serve`）声明 `git_op` 能力并执行 22 个 `git_*` op（状态 / 变更 / 历史 / 分支 / Stash / 对比 / 提交 / 推拉 / 暂存 / 撤销），浏览器 / 安卓 / 非执行端桌面的 Git 面板与工作区 Git 摘要不再提示「暂不支持远程 Git 管理」。Git 操作沿用设备本机 `git` 与凭证配置（设备需可用 `git`，推拉需本机已配置 credential helper / SSH）；旧版 `mao-agent` 仍提示改用桌面客户端。
