### 桌面 Electron

- **修复 Windows 上本地搜索的路径分隔符**：`glob_search` / `grep_search` 结果里的相对路径统一为正斜杠（此前 Windows 上返回反斜杠）；未安装 ripgrep、走 Node 回退时，`deep/*.txt` 这类带目录限定的模式此前在 Windows 上永远不命中，现已修复
