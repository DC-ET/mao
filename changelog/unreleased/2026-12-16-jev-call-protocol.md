### 后端

- **Jev 前置决策调用流水补记协议**：Jev 直连 Decisions API 记账时 protocol 落 NULL，用量分析「协议分布」里这些调用显示为「未知」且与「Jev 前置决策」场景行对不上号。现归入专属协议码 `jev-decisions`；存量 NULL 历史行不回填，窗口滑过后自然消失。

### 管理后台

- **协议分布识别 Jev Decisions**：`llm_call.protocol` 为 `jev-decisions` 时显示「Jev Decisions」，不再回落显示原始协议码。

### 前端（桌面 / Web / 安卓）

- **调用轨迹协议识别 Jev Decisions**：与 admin 同口径，`jev-decisions` 显示「Jev Decisions」。
