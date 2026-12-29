### 后端

- **修复共享工作区无法添加 / 搜索未设置状态的活跃用户**：`user.status=NULL` 按文档化三态属于活跃账号，与登录、权限和用户列表筛选口径一致；管理员添加成员不再被拒，候选人搜索也能找到这些用户。

### 前端（桌面 / Web / 安卓）

- **修复 Git 面板远端确认失败时清空本地状态**：首屏本地 Git 状态加载成功后，若 fetch 远端失败，不再整份替换成空状态（误报「不是 Git 仓库」并清空变更清单），改为保留本地状态，仅在远端徽标展示失败原因。
- **修复选区引用截断 emoji 产生乱码**：引用截断与摘要按码点边界截取，不再拆开 emoji 代理对，避免气泡、队列摘要及发送消息文本出现乱码。

### 桌面 Electron

- **修复大文件 PATCH diff 插入行上下文错位**：文件超过 512 KiB 走 PATCH 模式时，插入行场景正确输出变更后的 3 行尾部上下文，hunk 计数与正文一致，大文件 diff 视图不再缺行 / 错位。
- **修复本地搜索上下文行被误解析为命中**：调用 `grep_search` 传入 `context_lines` 时改用 `rg --json` 输出，上下文行不再在内容含冒号时产出指向不存在文件的伪命中，并与本地回退路径一致填充 `context_before` / `context_after`。

### 终端 CLI（mao-cli）

- **修复 `mao agent update` 无法用空字符串清空列表字段**：`--skill-names ''`、`--mcp-server-ids ''`、`--http-tool-ids ''` 下发空数组清空绑定；`--git-allowed-domains ''` 按后端四态下发 `null` 清空为未配置，不再静默忽略。
- **修复启停命令非法布尔值被静默当成 false**：`mao http-tool set-enabled` 与 `mao mcp preferences-set` 的 `--enabled` 改为严格校验，只接受 `true/false/1/0`，`TRUE`、`yes`、`2` 等输入明确报错，避免反向停用工具或偏好。
