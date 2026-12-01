### 后端

- **移除信号哨兵两个内置工具**：删除 `create_signal_watcher` / `list_signal_watchers`，Agent 统一改用 `mao signal-watcher` 命令（历史会话的消息展示映射保留）。
- **Agent 环境注入会话 ID**：Shell、脚本探针（取 SPECIFIED/REUSE 的触发目标会话）、MCP stdio 子进程均注入 `MAO_SESSION_ID`，CLI 可据此使用 `--session-id current`。
- **脚本哨兵路径报错可自纠**：区分「项目工作区根目录不存在 / 项目不存在 / 脚本文件不存在」并回显解析绝对路径与项目根；接受本人 `projects` 根内的绝对路径（存储根为挂载软链时，`realpath` 得到的真实路径视角同样接受），保存时归一化为相对路径落库（相对路径原样保留，不解析软链）。
- **定时任务与哨兵联动**：`create_scheduled_task` 描述与使用指南引导「高频、检测变化类需求优先用信号哨兵」；`list_scheduled_tasks` 附带本人哨兵概要（最多 20 条、名称/目标截断、附 mao-cli 指路与总数/截断标记，读取失败降级为 `signal_watchers_error`）。

### 桌面 Electron

- **LOCAL 会话注入会话 ID**：桌面执行的 Agent Shell 与 MCP stdio 子进程同样注入 `MAO_SESSION_ID`，LOCAL 会话里 `--session-id current` 与 `signal-watcher create` 绑定当前会话可用。

### 前端（桌面 / Web / 安卓）

- **工具结果表格视图**：多个数组字段的结果仅对 `list_scheduled_tasks`（`tasks` + `signal_watchers`）取主列表 `tasks`，其它多数组结果仍保持原文，不再只显示其中一个数组。

### 终端 CLI（mao-cli）

- **`--session-id current`**：signal-watcher、file、env、approval-rule、todo、skill、open、llm-call 等单数 `--session-id` 支持读取平台注入的 `MAO_SESSION_ID`。
- **`signal-watcher create` 触发方式缺省值**：有 `--session-id` 或当前会话时默认 `SPECIFIED_SESSION`（回到当前会话），否则 `NEW_SESSION`；显式 `--trigger-mode` / `--session-id` 优先。
- **脚本哨兵路径**：`--script-path` 支持本人 projects 根内绝对路径；新增 `mao file workspace-overview [--kind project]` 用于获取项目 slug；help 与 `reference/` 文档补充路径基准、反例与哨兵创建护栏。
- **`signal-watcher create` 失败提示**：仅当后端返回「指定会话 / 指定的会话」类错误时才追加「当前会话不可作为触发目标」提示，脚本路径中含「会话」字样不再误判。
