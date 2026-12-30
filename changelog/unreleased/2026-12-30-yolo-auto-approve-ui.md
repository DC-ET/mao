### 后端

- **LOCAL 执行端以 `--yolo` 启动时，服务端不再登记人工审批**：连接级自述 `approvalPolicy='yolo'`，下发工具时在解析出本次实际执行连接后把 `needApproval` 降级为 false——不广播审批卡片、不进入 `WAITING_APPROVAL`、不产生待审批计数，工具结果带 `approvalMark { mode: 'yolo', approved: true }`；会话 VO 新增 `executorAutoApprove` 快照，`device_status` 广播新增可选 `autoApprove`（执行连接类型或自动放行态变化即发）。执行端硬门禁（默认拒绝清单 / 工作区信任 / `--strict-danger-check`）照旧生效。
- **审批标记模式契约收口**：`@mao/contracts` 新增 `ToolApprovalMarkMode` 与 `TOOL_APPROVAL_MARK_MODES`（新增 `yolo`），后端 / 桌面 / 管理后台共用同一白名单。

### 前端（桌面 / Web / 安卓）

- **输入框权限级别旁标注「自动放行」**：LOCAL 会话的执行端整体自动放行时，权限徽标旁追加小徽标「自动放行」（悬停说明 `--yolo` 与默认拒绝清单仍生效；`FULL` 与移动端 compact 不显示徽标），并随 `device_status` 实时切换。
- **工具行「自动放行」徽标**：工具结果 `approvalMark.mode='yolo'` 显示绿色「自动放行」徽标（悬停展示理由），与 AI 批准 / 低风险放行 / 规则放行同族。

### 管理后台

- 会话详情工具卡新增「自动放行」徽标（不再错标成「AI 已批准」）；`approvalMark` 解析白名单接受 `yolo`。

### 终端 CLI（mao-agent）

- **`--yolo` / `--force` 连接时上报「整体自动放行」**（未开 `--strict-danger-check` 时）：常驻 `local --serve` 与交互式 LOCAL 都上报，桌面 / Web 不再弹无用的审批卡片；只开 `--approve-rule`、按会话「总是允许」等局部策略（无 yolo）时不上报，仍按现行流程弹卡。
