# 提案：MCP 服务健康监控——外部工具集成的可观测性

> 团队配置多个外部 MCP 服务器（GitHub、数据库、企业内网工具等）时，服务不可用只有等到 Agent 实际调用失败才能发现，定位过程依赖查运行轨迹。本提案为每个 MCP 服务器增加**后台健康探测**，在 admin 侧提供实时可用性状态、历史健康曲线和错误摘要；服务状态变化时向管理员推送收件箱通知，把「我不知道 MCP 断了」变成「我第一时间知道 MCP 断了」。

- 状态：已否决
- 日期：2026-12-23
- 提案总览见 [docs/proposals/README.md](../README.md)
- 规模：中（约 3 人日；1 次迁移；backend 新建探测调度器 + 健康记录表 + 状态变化告警；admin MCP 配置页健康列 + 健康历史弹窗；无 desktop 专项改动）
- 关联：`backend-ts/src/model/`（MCP 配置存储）、`backend-ts/src/harness/core/`（MCP 客户端连接）、`admin/src/views/settings/`（MCP 配置视图）

## 1. 背景与现状

| 现状 | 问题 |
|---|---|
| MCP 配置保存在数据库，Agent 执行时按需连接 | 服务器不可用只在 Agent 实际调用时暴露，错误被包在工具失败结果里 |
| 运行轨迹中可见 MCP 工具失败 | 需要用户主动打开轨迹才能看到，不自动浮现 |
| admin MCP 配置页只有配置编辑，无状态展示 | 管理员无法一眼判断哪些 MCP 服务正常 |
| 无健康探测机制 | 断线可能持续数小时才被发现 |

## 2. 目标 / 非目标

**目标**

1. 新建 `mcp_health_check` 表（mcp_config_id, checked_at, latency_ms, ok, error_summary）记录每次探测结果；历史保留 7 天，之后按 config 保留最近 500 条。
2. 后台调度器每 5 分钟（可配，admin 全局设置）对所有**启用**的 MCP 服务器发 `tools/list` 探测；探测超时默认 10 秒；新增/启用的 MCP 配置在保存后 30 秒内完成首次探测。
3. 状态模型（三档）：
   - `OK`：最近一次探测成功；
   - `DEGRADED`：最近 3 次内有成功也有失败；
   - `DOWN`：最近连续 3 次失败。
4. admin「MCP 服务器」列表新增「状态」列：绿点（OK）/ 黄点（DEGRADED）/ 红点（DOWN）+ 最近探测时间戳；悬停显示上次错误摘要。
5. 点击状态指示器展开「健康历史」弹窗：24h 探测折线图（成功/失败/延迟）+ 最近 20 条错误日志。
6. 状态变化告警：`OK→DOWN` 或 `DEGRADED→DOWN` 时向所有 admin 角色用户推送收件箱通知（`DOWN→OK` 恢复时同样通知一次）；不发 IM（避免骚扰，admin 可自行在通知偏好里开启 IM，见批次 35 配套提案）。
7. 探测失败不影响 Agent 正常调用路径（探测器与 Agent 执行完全独立，使用各自的连接实例）。

**非目标**

- 不做**自动重连或故障转移**（服务不可用时 Agent 调用失败依然由 Agent 处理，本提案只管可见性）。
- 不做**工具级健康**（只探测 `tools/list` 可达性，不逐一测试每个工具）。
- 不做**对外健康状态页**（仅限 admin 内部视图）。
- 不做**探测频率按服务器独立配置**（全局统一间隔，降低配置复杂度）。
- 不影响 desktop/普通用户视图（普通用户不可见 MCP 配置或健康状态）。
- Local 模式下（Electron 本地 MCP）的健康探测不在首版内（连接生命周期不同）；仅针对 CLOUD 模式配置的远端 MCP。

## 3. 方案设计

### 3.1 数据库迁移

```sql
CREATE TABLE mcp_health_check (
  id            BIGINT AUTO_INCREMENT PRIMARY KEY,
  mcp_config_id BIGINT NOT NULL,
  checked_at    DATETIME(3) NOT NULL,
  ok            TINYINT(1) NOT NULL,
  latency_ms    INT NULL,
  error_summary VARCHAR(500) NULL,
  INDEX idx_config_checked (mcp_config_id, checked_at)
);
```

历史清理：后台任务每日清除 7 天前的记录，每个 config 保留上限 500 条（超出按 checked_at 升序删旧）。

### 3.2 探测调度器

新建 `mcp-health-probe.service.ts`（注入 `SchedulerRegistry`）：

- 启动时扫描所有 `enabled = true` 的 MCP 配置，注册定时探测 job（cron 间隔读全局配置，默认 `*/5 * * * *`）；
- 配置新增/删除/状态变更时动态更新 job 注册；
- 每次探测：创建临时 McpClient → `listTools()` → 记录延迟与结果 → 写 `mcp_health_check` → 判断状态变化 → 触发告警；
- 告警去重：记录 `last_notified_status`（内存），只在状态码变化时通知，防止 DOWN 期间重复推送。

`mcp-health.repository.ts`：
- `insertCheck(configId, ok, latencyMs, errorSummary)`
- `getRecentChecks(configId, limit)` → 计算状态（OK/DEGRADED/DOWN）
- `get24hStats(configId)` → 探测折线图数据（按小时桶聚合）

### 3.3 Admin 视图

**MCP 配置列表**（`admin/src/views/settings/McpSettings.vue` 或对应文件）：

在现有配置行末尾追加「状态」列（不改其他列）：
```
● OK · 2分钟前     （绿）
● DEGRADED · 1分钟前  （黄）
● DOWN · 3分钟前   （红）
```

点击状态圆点 → 弹出 `McpHealthDrawer.vue`：
- 折线图：24h 内每小时 success rate + p50 延迟（使用现有图表组件风格）；
- 表格：最近 20 条探测记录（时间 / 状态 / 延迟 / 错误摘要）。

**全局探测间隔配置**：系统设置页新增「MCP 健康探测间隔（分钟）」数字输入框（1–60，默认 5）。

## 4. 改动面（预估）

| 层 | 文件 | 量级 |
|---|---|---|
| backend DB | 新迁移 | ~20 行 SQL |
| backend probe | `mcp-health-probe.service.ts`（新建）| ~160 行 |
| backend repo | `mcp-health.repository.ts`（新建）| ~80 行 |
| backend routes | `mcp-health.routes.ts`（新建，admin 专用）| ~50 行 |
| backend 告警 | 复用 `inboxService.create`（注入）| ~20 行 |
| backend 测试 | 探测调度、状态计算、告警去重 | ~120 行 |
| admin 列表 | `McpSettings.vue` 状态列 | ~40 行 |
| admin 抽屉 | `McpHealthDrawer.vue`（新建）| ~100 行 |
| admin API | `api/admin.ts` 健康记录接口 | ~20 行 |

不涉及：desktop 普通用户端、android、IM 渠道、成本计算、contracts 变更（admin-only 类型不需下沉）。

## 5. 验收

| 场景 | 期望 |
|---|---|
| MCP 服务正常 | 状态列绿点，折线图探测全部成功，无告警 |
| MCP 服务不可达（连续 3 次） | 状态变 DOWN，管理员收件箱收到「MCP [名称] 不可用」通知 |
| MCP 恢复 | 状态变 OK，收件箱收到恢复通知；不重复通知 |
| DOWN 期间多次探测失败 | 只通知一次（首次变 DOWN），后续不重复 |
| Agent 调用 MCP 工具 | 探测状态不影响 Agent 执行路径；DOWN 状态下 Agent 仍尝试调用，失败由 Agent 自行处理 |
| 新增 MCP 配置 | 保存后 30 秒内完成首次探测，状态列出现 |
| 禁用 MCP 配置 | 停止探测 job，状态列不显示（或显示「已禁用」） |
| 7 天历史清理 | 旧记录从表中消失，折线图仅展示有效窗口 |

## 6. 风险与回退

| 风险 | 对策 |
|---|---|
| 探测并发数随 MCP 配置数量线性增长 | 设最大并发数（如 20），超出时排队；间隔可调；探测超时 10 秒防止连接堆积 |
| `tools/list` 对某些 MCP 实现有副作用 | 文档说明探测使用标准 MCP 初始化流程；如遇问题可对该 config 单独关闭探测（`probe_enabled` 列） |
| 告警收件箱轰炸（大规模 DOWN） | 按 config 去重 + 单次状态变化触发（非每次探测）；已在 §3.2 说明 |
| 回退 | 停用探测调度器（环境变量 `MCP_HEALTH_PROBE_ENABLED=false`）即可完全关闭；表和 UI 对 Agent 执行无影响 |

## 7. 待决策点

1. **探测是否复用 Agent 的 MCP 客户端连接池**？建议不复用（独立连接，避免探测影响 Agent 在途调用）；代价是多一个连接实例。
2. **DEGRADED 状态是否同样触发告警**？建议不触发（只记录，视觉提示黄色）；仅 DOWN 推通知，降低噪音。
3. **健康历史保留期**：7 天是否足够？也可考虑 30 天保留最近 100 条（更节省空间）。
