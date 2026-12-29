### 桌面 Electron

- **Windows 客户端后台调 Git / ripgrep 不再弹黑色命令框**：工作区 Git 状态与 Git 面板操作（commit / pull / push / fetch / stage 等）以及 Agent 的 `glob_search` / `grep_search` 调用 `git` / `rg` 时统一加 `windowsHide: true`，隐藏控制台子进程窗口，命令输出与功能不变。
