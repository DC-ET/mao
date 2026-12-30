### 前端（桌面 / Web / 安卓）

- **Git 面板与工作区 Git 摘要的后台请求失败不再弹全局错误 toast**：Git provider（CLOUD 与 LOCAL 代理）的所有 HTTP 请求统一带 `skipErrorToast`，错误改由视图内联状态（如「Git 状态不可用」、diff 的 `unavailableReason`、历史 / 分支 / Stash 视图错误态）与显式写操作的操作结果提示承接；执行端版本过旧 / 离线 / 超时等场景不再连弹 toast，只保留侧边栏「Git 状态不可用」。
