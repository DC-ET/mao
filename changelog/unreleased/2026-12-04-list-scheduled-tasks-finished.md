### 后端

- **`list_scheduled_tasks` 默认只返回未完结任务**：已完结（一次性执行完 / 不再触发）的历史任务不再挤占上下文，结果附 `finished_hidden` 与被省略条数提示；需复查历史或清理旧任务时传新增入参 `include_finished=true` 取全量。工具卡摘要同步显示「另 N 个已完结」。

### 终端 CLI（mao-cli）

- 定时任务文档注明 `scheduled-task list` 仍含已完结任务，与 Agent 工具默认口径的差异及对齐方式。
