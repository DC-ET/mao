# mao-cli 会话头像 CLI 参数

### 终端 CLI（mao-cli）

- **`mao session update` 新增 `--avatar-url` / `--clear-avatar`**：配合 `mao file upload` 可脚本化更换 / 恢复会话头像（显式 null 才清空，与桌面同口径）。工作区头像沿用既有 `mao pref task-panel set --group-avatars`。
