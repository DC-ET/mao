# 信号哨兵入口收敛（移除内置工具 + CLI 补位）技术方案

- 日期：2026-12-01
- 状态：已实施（2026-12-09 按代码核实）；原状态：已定稿（2026-12-01）。§8 的 7 项决策已确认；按 §9 实施（单 commit 推送，不部署）
- 关联需求：杨佳毅 2026-12-01 提出的 6 项改造（移除 2 个内置工具 / 注入会话 ID / CLI 规避脚本路径坑 / trigger-mode 缺省值 / 定时任务描述引导 / 定时任务列表附带哨兵列表）
- 关联上报：`agent_report` id 4（tool_defect，「信号哨兵 script_path 解析基准是 `<userId>/projects/` 而非会话工作区，错误提示无实际路径，导致多轮误试」）
- 关联代码：
  - `backend-ts/src/harness/tool/impl/signal-watcher-tools.ts`（删除）
  - `backend-ts/src/harness/tool/tool-registry.ts`
  - `backend-ts/src/harness/tool/impl/scheduled-task-tools.ts`
  - `backend-ts/src/harness/tool/impl/shell-session-tool.ts`
  - `backend-ts/src/signal/watcher.service.ts`
  - `backend-ts/src/session/util/tool-result-summarizer.ts`
  - `backend-ts/src/harness/core/no-progress-notice.ts`
  - `desktop/src/utils/toolDisplay.ts`
  - `skills/mao-cli/lib/commands/signal-watcher.js`
  - `skills/mao-cli/lib/commands/file.js`
  - `skills/mao-cli/reference/signal-watcher.md`、`skills/mao-cli/reference/file.md`

## 0. 结论

信号哨兵今天有三套入口：Agent 内置工具（`create_signal_watcher` / `list_signal_watchers`）、`mao-cli`、桌面/管理端表单。内置工具与 CLI 重叠，且内置工具描述与后端的脚本路径基准不一致，已经造成实际故障（agent_report id 4：飞书会话里按工具描述把脚本写进会话工作区，连续 6 次以上创建失败）。

本方案把 Agent 侧入口收敛到 CLI 一条路，并补齐 CLI 的短板：

1. 删除 2 个内置工具；
2. 向 Agent shell、脚本探针与 MCP stdio 子进程注入 `MAO_SESSION_ID`，CLI 支持 `--session-id current`；
3. 后端脚本路径校验补上「解析绝对路径 / 项目根」的报错，并接受本人 projects 根内的绝对路径（落库仍归一化为相对路径）；CLI 同步放行并补项目发现能力；
4. CLI `create` 的 trigger-mode 缺省改为「有当前会话则默认 SPECIFIED_SESSION」；
5. `create_scheduled_task` 描述中引导「高频、检测变化类需求优先用信号哨兵」；
6. `list_scheduled_tasks` 结果附带本人信号哨兵概要（≤20 条、名称/目标截断并指路 mao-cli）。

存储模型、既有哨兵、历史文档与历史会话均不变，无数据库迁移。7 项决策已于 2026-12-01 确认（见 §8）：D4 按体积上限截断、D6 注入探针与 MCP、D7 单 commit 推送不部署，其余按推荐执行。

## 1. 背景与问题

### 1.1 上报 id 4 复盘（触发本次改造）

- **现象**：飞书通道会话（工作区 `{workspaceRoot}/feishu-chat/{accountId}/{leaf}`）里按 `create_signal_watcher` 工具描述「把脚本写进当前会话的项目工作区」写文件后，创建脚本哨兵一律报「脚本文件不存在」，换相对路径、写根目录、带会话目录前缀、传绝对路径（被格式校验拒绝）均失败。
- **真实基准**：脚本存储根硬编码为 `{workspaceRoot}/{userId}/projects/`（`app-openapi-services.ts:160`），`script_path` 必须是相对该根的 `<项目slug>/<子路径>`（`watcher.service.ts:953-982`）；会话工作区与它没有父子关系（设计决策见 `docs/plan/2026-11/2026-11-10-shell-script-signal-watcher-technical-design.md` 决策 4）。
- **缺陷面**：
  1. 内置工具描述/使用指南写「当前会话的项目工作区」（`signal-watcher-tools.ts:69/76/106`），CLI help 写的是正确基准（`signal-watcher.js:56`）——模型优先信工具描述，必然踩坑；
  2. 失败文案只回相对路径，不回 `projects` 根与解析后的绝对路径（`watcher.service.ts:914/967/972`），无法自纠；
  3. 「项目根不存在」「项目不存在」「脚本不存在」共用一句文案；
  4. 内置工具、CLI、后端三处都拒绝绝对路径（`watcher.service.ts:1481-1487`、`signal-watcher.js:387-394`）。

### 1.2 现有入口

| 入口 | 能力 | 问题 |
|---|---|---|
| 内置工具 `create_signal_watcher` / `list_signal_watchers` | Agent 在会话内建/查哨兵；自动绑定当前会话；带「禁止擅自创建」护栏 | 描述与实际基准不一致；与 CLI 重复维护；本次故障源头 |
| `mao signal-watcher ...` | 全量 CRUD + 试跑 + 轮询记录；参数显式 | 需要 `--agent-id`、`--session-id`；Agent 拿不到当前会话 id；缺省 NEW_SESSION 与「回到当前会话」预期相反；`script_path` 不可用绝对路径 |
| 桌面「设置 → 信号哨兵」/ 管理端只读清单 | 人工配置与查看 | 不受本次改造影响 |

### 1.3 为什么收敛

- 一条入口只维护一套参数语义与文档，避免「工具说 A、CLI 说 B」再次漂移；
- CLI 能力已覆盖内置工具的全部能力（create/update/status/test/checks/list），缺的只是「会话身份」与「好的默认值」；
- 内置工具的护栏文案可以迁移到 CLI help 与技能文档，不丢失约束。

## 2. 目标与非目标

### 2.1 要做的

| # | 内容 | 对应需求 |
|---|---|---|
| P1 | 删除 `create_signal_watcher` 与 `list_signal_watchers` 两个内置工具及其所有代码引用 | 1 |
| P2 | Agent shell、脚本探针与 MCP stdio 子进程注入 `MAO_SESSION_ID`；CLI `--session-id current` 从环境变量解析 | 2 |
| P3 | 后端脚本路径报错带「项目根 + 解析绝对路径」并区分三类失败；允许本人 projects 根内绝对路径，落库归一化为相对；CLI 同步放行并新增项目发现命令 | 3 |
| P4 | CLI `signal-watcher create` 缺省 trigger-mode：有当前会话 → SPECIFIED_SESSION，否则 NEW_SESSION | 4 |
| P5 | `create_scheduled_task` 描述与使用指南补「高频/检测变化类优先信号哨兵」 | 5 |
| P6 | `list_scheduled_tasks` 结果附带本人信号哨兵概要（≤20 条、字段截断、附 mao-cli 指路） | 6 |

### 2.2 明确不做

- 不新增后端业务接口（除必要的 env 注入）；不改变脚本存储根与会话工作区的隔离模型；
- 不做「自动创建项目目录」（会掩盖拼写错误、产出垃圾目录）；
- 不迁移/清洗既有哨兵数据；
- 不修改历史文档（`changelog/`、`docs/plan/2026-11/*`、`docs/proposals/`、`docs/code-review/`）；
- 不改桌面/管理端的哨兵表单与列表。

## 3. 关键现状锚点

| 位置 | 作用 |
|---|---|
| `app-openapi-services.ts:160` | `scriptProjectsRoot = {workspaceRoot}/{userId}/projects`（脚本基准） |
| `watcher.service.ts:953-982` | `resolveScriptPathWithinProjectsRoot`：格式校验 → resolve → realpath → `isUnder` |
| `watcher.service.ts:909-928` | `validateScriptFile`：保存前校验（存在/普通文件/≤256KB），返回值当前被丢弃 |
| `watcher.service.ts:1160-1170` | `normalizeInput` 中脚本路径格式校验入口 |
| `watcher.service.ts:1481-1487` | `assertScriptPathFormat`：拒绝绝对路径与 `..` 段 |
| `tool-registry.ts:51/79/225-228` | 两个工具的 import、依赖与条件注册 |
| `signal-watcher-tools.ts:61-223` | `CreateSignalWatcherTool`（描述 `:69`、指南 `:106`、自动会话判定 `:140-165`） |
| `scheduled-task-tools.ts:10-14/115-125` | `create_scheduled_task` 描述与 `list_scheduled_tasks` 实现 |
| `shell-session-tool.ts:218/370/501-552` | 命令前注入 `MAO_TOKEN` 等 env 的两个调用点与实现 |
| `container-script-probe.ts:14` | 容器脚本探针帧 env 白名单 `ENV_KEYS` |
| `script-probe-dispatch.ts:70-100` | 容器内脚本探针子进程 env 构建 `buildChildEnv` |
| `mcp-sync-service.ts:105-110` | host MCP 连接入口 `connectForCloud(sessionId, ...)` |
| `container-mcp-bridge.ts:150-170` | 容器 MCP 子进程 env `containerMcpEnv`（envelope → userCreds） |
| `terminal-manager.ts:450` | 交互终端已有 `MAO_SESSION_ID`（本次沿用同名） |
| `signal-watcher.js:250-261/312-317/387-394/490` | CLI 的 session/trigger 解析、脚本路径本地校验、create 缺省 `NEW_SESSION` |
| `create-app.ts:978-984` | `getSignalWatcherService` 的晚绑定 thunk（供工具执行期取服务） |

## 4. 方案设计

### 4.1 需求 1：移除 2 个内置工具

**改动**

| 文件 | 改动 |
|---|---|
| `backend-ts/src/harness/tool/impl/signal-watcher-tools.ts` | 删除 |
| `backend-ts/src/harness/tool/impl/signal-watcher-tools.spec.ts` | 删除 |
| `backend-ts/src/harness/tool/tool-registry.ts` | 删 import（`:51`）与条件注册（`:225-228`）；`SignalWatcherServiceRef` 类型迁到 `scheduled-task-tools.ts` 导出，registry 反向 import（避免循环依赖）；`getSignalWatcherService` 依赖保留，供需求 6 |
| `backend-ts/src/session/util/tool-result-summarizer.ts` | 删 `case 'list_signal_watchers'/'create_signal_watcher'`（`:187-190`）与两个 summarize 函数（`:633-661`）。该汇总只用于 live（agent-loop / WS 流 / 飞书进度卡），历史消息摘要已落库，删除不影响回放 |
| `backend-ts/src/harness/core/no-progress-notice.ts` | 删 `SIGNAL_WATCHER_SEMANTIC_KEYS`（`:92-97`）与映射项（`:116`） |
| `backend-ts/src/harness/core/zz-bugverify-noprogress-taskid.spec.ts` | 删 watcher 重复调用用例（`:85-93`）与 `WATCHER_ARGS`/`signalWatcherResult`（`:39-46`）；同文件 `create_scheduled_task` 用例保留等价覆盖 |
| `desktop/src/utils/toolDisplay.ts` | **保留**两个工具的中文标签与取名字段，仅加注释「工具已移除，仅供历史消息展示」（D5 已定） |
| `skills/mao-cli/reference/signal-watcher.md` | 删除「会话内通过 `create_signal_watcher` 创建时默认指定当前会话」段落，改为 CLI 建哨兵口径（含 `--session-id current`） |
| `CHANGELOG.md` | 顶部记一条：移除两个哨兵内置工具，Agent 改用 `mao signal-watcher` |

**验收**：`mao tool list` 不再出现两个工具名；`grep -rn "create_signal_watcher" backend-ts/src desktop/src` 仅剩历史展示映射（按 D5）与历史文档。

### 4.2 需求 2：注入会话 ID，支持 `current`

**后端：Agent shell 注入 `MAO_SESSION_ID`**

- `shell-session-tool.ts` 的 `injectMaoToken(session, userId)` 改为 `injectMaoToken(session, userId, conversationId)`：
  - `conversationId != null` 且为正整数 → `export MAO_SESSION_ID=<id>`；
  - `conversationId == null` → `unset MAO_SESSION_ID`（同一 shell 被跨会话复用时避免残留错 id）。
- 两个调用点都传 `conversationId`：`exec`（`:218`）、交互输入/续跑（`:370`）。
- host / Docker 共用同一类，容器侧由 `container-tool-executor.ts:205` 以 `envelope.sessionId` 透传，无需额外改动。
- LOCAL 不走该类（`tool-dispatcher` 把 shell 整段委托桌面）：`desktop/electron/localShell.cjs` 的 `injectToken` 按 `session.conversationId` 经 `protocol.envSet/envUnset` 写入或清除 `MAO_SESSION_ID`（兼容 PowerShell）。
- 变量名沿用交互终端的 `MAO_SESSION_ID`（`terminal-manager.ts:450`）。
- 安全面：只暴露本人会话 id，不含凭据；`MAO_` 前缀属 `sensitive-env.ts` 的保留前缀，用户三级环境变量无法覆盖。

**脚本探针注入（D6）**

- 取值来源：哨兵的触发目标会话——`SPECIFIED_SESSION` → `specifiedSessionId`；`REUSE_SESSION` → `reuseSessionId`；`NEW_SESSION` 或尚未产生会话 → 不注入（脚本里取不到该变量）。
- host：`watcher.service.ts` 的 `buildScriptProbeEnv(watcher)` 写入 `env.MAO_SESSION_ID`；
- Docker：`runtime-channel-protocol.ts` 的 `ScriptProbeFrameEnv` 增加可选 `MAO_SESSION_ID`；`container-script-probe.ts` 的 `ENV_KEYS`（`:14`）增加该键；`script-probe-dispatch.ts` 的 `buildChildEnv` 校验纯数字后注入子进程 env，非法值丢弃、不阻断探针。
- 用途：探针脚本可用 `mao ... --session-id current` 把结果回帖/操作到该会话；`MAO_SESSION_ID` 与 `MAO_TOKEN`/`MAO_BASE_URL` 同属探针白名单。

**MCP 注入（D6）**

- host：`mcp-sync-service.ts` 的 `connectForCloud(sessionId, ...)` 在 `decryptEnv(server)` 基础上补 `MAO_SESSION_ID = String(sessionId)`，再交给 `connectAndListTools`；
- Docker：`container-mcp-bridge.ts` 的 `containerMcpEnv(serverEnv, envelope)` 从 `envelope.sessionId` 注入（`mcp_connect` 帧已携带 sessionId/envelope）；
- LOCAL：`desktop/electron/mcpClient.cjs` 的 `buildStdioEnv(sessionId, env)` 在管理员配置 env 之后注入（覆盖同名配置）；
- 仅对 stdio 型 MCP 子进程可见；HTTP/SSE 型不涉及 env；管理端「测试连接」无会话上下文，不注入。

**CLI：`--session-id current`**

- 新增共享解析器（`lib/args.js` 或新 util）：
  - 正整数 → 原样；
  - `current` → 读 `MAO_SESSION_ID`，缺失或非法时报：`--session-id current 需要 MAO_SESSION_ID 环境变量（在 Mao 会话 shell / 终端中自动注入），或显式传数字会话 id`。
- 应用到**所有单数 `--session-id`**（D2 已定）：`signal-watcher create/update`、`file workspace-*`、`env effective`、`approval-rule list`；`--session-ids`（复数）不适用。
- `signal-watcher.js`、`file.js`、`env.js`、`approval-rule.js` 的 help 同步说明 `current`。

**测试**

- `shell-session-tool.spec.ts`：有会话 → export 数字；无会话 → unset；命令顺序在业务命令之前。
- `watcher.service.spec.ts` / `script-probe-dispatch` 相关 spec：SPECIFIED/REUSE 注入、NEW_SESSION 不注入、容器帧非法值丢弃。
- MCP：`connectForCloud` 传入 env 含 `MAO_SESSION_ID`；`containerMcpEnv` 从 envelope 注入。
- 手工：会话 shell 内 `echo $MAO_SESSION_ID`。

### 4.3 需求 3：脚本路径治理（后端 + CLI）

**后端：可自纠的报错与绝对路径支持**

1. `resolveScriptPathWithinProjectsRoot`（`watcher.service.ts:953-982`）三类文案：
   - 根不存在：`项目工作区根目录不存在：{root}（脚本路径需相对该目录，形如 <项目名>/sentinels/check.sh）`
   - 项目目录缺失：`项目不存在：{root}/{首段}（请先创建项目再放置脚本）`
   - 文件缺失：`脚本文件不存在：{input}（解析路径：{full}；项目工作区根：{root}）`
2. 允许**本人 projects 根内的绝对路径**：
   - `assertScriptPathFormat` 放行绝对形式，仍拒 `..` 段与空路径；
   - 解析：`const full = isAbsolute(p) ? resolve(p) : resolve(root, p)`；realpath 后仍 `isUnder(realRoot)`；根外绝对路径报 `脚本路径越出项目工作区：{p}（解析路径：{full}）`。
   - 归一化：`validateScriptFile` 返回 absolute（已知），`create`（`:263`）与 `update`（`:337`）在落库前把它经 `relative(root, toConfiguredViewPath(...))` 转回 `<slug>/<子路径>` 写入 `normalized.scriptPath`；DB 契约不变，执行侧 `resolveScriptForExecution` 无需改动，无迁移。
3. 单测（`watcher.service.spec.ts`）：三类文案断言；绝对路径根内通过且落库为相对；根外拒绝；软链逃逸拒绝；`..` 拒绝。

**CLI：`signal-watcher.js`**

- `--script-path` 本地校验放行绝对路径（后端校验归属），保留「非空、无 `..`」；
- help 改写：相对必须是 `<项目slug>/<子路径>`；绝对必须位于本人 `{workspaceRoot}/{userId}/projects`；补「只写项目内路径 / 写进会话工作区都会报不存在」的反例；
- 失败时原样透出后端文案（已含根与解析路径），不二次包装；
- 新增 `mao file workspace-overview [--kind project]`（复用 `GET /v1/files/workspace-overview`，`workspace-overview.service.ts` 已返回 `kind:'project'` 条目），用于取项目 slug；`mao file project-list --project-key <slug> --filter <关键字>` 已可用于确认项目内文件；
- 文档同步：`reference/signal-watcher.md`、`reference/file.md`。

### 4.4 需求 4：调整 trigger-mode 缺省值

**CLI `create`（`signal-watcher.js:490`）**：由固定 `NEW_SESSION` 改为决策式：

```
未显式传 --trigger-mode：
  1) 显式传了 --session-id → SPECIFIED_SESSION + 该 id（现状，保留）
  2) 否则 MAO_SESSION_ID 合法 → SPECIFIED_SESSION + 该 id（新增）
  3) 否则 → NEW_SESSION（现状）
显式传 --trigger-mode：以显式值为准（NEW_SESSION 不被 env 覆盖）
```

- 仅改 `create`；`update` 维持「未传沿用库值」，避免编辑时静默改绑。
- 结果 JSON 已回显 `triggerMode`/`specifiedSessionId`，无需新增字段；help 明示「想每次新建会话请显式 `--trigger-mode NEW_SESSION`」。
- 后端 `assertSpecifiedSession` 对子会话（SUBAGENT/SIDE_TASK）/LOCAL/已归档会拒绝：CLI 捕获该错误追加一行「当前会话不可作为触发目标，请改用 `--trigger-mode NEW_SESSION`」，不做静默降级（与已删工具的「回退并写明」相比，CLI 选择显式失败，避免隐式行为）。
- 影响面：终端内 `MAO_SESSION_ID` 已存在，手工执行 `mao signal-watcher create` 将默认绑到当前终端会话——这是需求预期（D1 已确认）。

### 4.5 需求 5：定时任务描述补引导

`create_scheduled_task`（`scheduled-task-tools.ts:10-14` 的 `getDescription` 与 `getToolPrompt` 的「适用边界」）各补一条：

> 若用户需求本质是**高频、检测变化**（分钟级盯接口 / 库存 / 价格 / 发布状态等），优先推荐信号哨兵（`mao signal-watcher create`，见 `mao-cli` 技能）：哨兵按间隔探测、只有变化才触发会话，成本低于高频定时任务；用户确认要定时执行再建定时任务。

不改变 `create_scheduled_task` 的入参 schema 与行为。

### 4.6 需求 6：`list_scheduled_tasks` 附带哨兵列表

- `ListScheduledTasksTool` 构造增加可选 `SignalWatcherServiceRef`（registry 传 `deps.getSignalWatcherService`）。
- 返回结构（D4：控制体积，超限截断 + 指路 mao-cli）：

```json
{
  "tasks": [ ... ],
  "total": 3,
  "signal_watchers": [
    {
      "watcher_id": 4, "name": "Agent 问题上报监控", "agent_id": 5,
      "probe_type": "HTTP", "target": "GET https://mao.acg.team/api/v1/...",
      "interval_minutes": 10, "status": "ACTIVE",
      "trigger_mode": "SPECIFIED_SESSION", "last_changed_at": "2026-12-01 08:31:00"
    }
  ],
  "signal_watchers_total": 5,
  "signal_watchers_truncated": true,
  "signal_watchers_hint": "以上为哨兵概要（按最近创建排序，名称/目标超长已截断）。完整信息请用 mao-cli：mao signal-watcher list / mao signal-watcher get --id <id>；新建或修改用 mao signal-watcher create/update。"
}
```

- **体积上限**（D4）：
  - 最多 20 条，按 `id DESC`（`signal.repository.ts:57-62` 的 `listByUser` 顺序）即最近创建的 20 个；
  - `name` 截断 40 字符、`target` 截断 120 字符，超出追加 `…`；
  - 超限置 `signal_watchers_truncated=true`，`signal_watchers_total` 始终为真实总数；
  - 无哨兵时 `signal_watchers=[]`、`signal_watchers_total=0`，不输出 hint。
- 字段口径：只透出上表 9 个结构性字段，不含 headers / prompt / body / diff 片段；`target` 沿用列表视图：SCRIPT 为脚本路径、HTTP 为 `METHOD URL`。
- 服务不可用（装配异常）时不让整个列表失败：省略 `signal_watchers`，附 `signal_watchers_error` 短原因。
- 单测（`scheduled-task-tools.spec.ts`）：有/无哨兵、字段映射、>20 条截断与 hint/truncated 口径、名称/目标截断、服务抛错降级。

### 4.7 改动文件清单

| 工作包 | 文件 | 类型 |
|---|---|---|
| A 移除工具 | `backend-ts/src/harness/tool/impl/signal-watcher-tools.ts`(+`.spec.ts`) | 删除 |
| | `backend-ts/src/harness/tool/tool-registry.ts` | 改 |
| | `backend-ts/src/session/util/tool-result-summarizer.ts` | 改 |
| | `backend-ts/src/harness/core/no-progress-notice.ts` | 改 |
| | `backend-ts/src/harness/core/zz-bugverify-noprogress-taskid.spec.ts` | 改 |
| | `desktop/src/utils/toolDisplay.ts` | 按 D5 |
| | `skills/mao-cli/reference/signal-watcher.md`、`CHANGELOG.md` | 改 |
| B 会话 ID | `backend-ts/src/harness/tool/impl/shell-session-tool.ts`(+`.spec.ts`) | 改 |
| | `backend-ts/src/harness/container/runtime-channel-protocol.ts`、`container-script-probe.ts`、`script-probe-dispatch.ts`（探针帧 env） | 改 |
| | `backend-ts/src/harness/mcp/local/mcp-sync-service.ts`、`harness/container/container-mcp-bridge.ts`（MCP env） | 改 |
| | `backend-ts/src/signal/watcher.service.ts`（探针 env 取值，与 C 同文件） | 改 |
| | `skills/mao-cli/lib/args.js`（或新 util）、`lib/commands/{signal-watcher,file,env,approval-rule}.js` | 改 |
| | `skills/mao-cli/reference/signal-watcher.md`、`reference/file.md` | 改 |
| C 脚本路径 | `backend-ts/src/signal/watcher.service.ts`(+`.spec.ts`) | 改 |
| | `skills/mao-cli/lib/commands/signal-watcher.js`、`lib/commands/file.js`、`reference/file.md` | 改 |
| D 定时任务联动 | `backend-ts/src/harness/tool/impl/scheduled-task-tools.ts`(+`.spec.ts`)、`tool-registry.ts` | 改 |
| | `desktop/src/utils/tool-result-table.test.ts`（数组形状用例复核） | 改/复核 |

无新增依赖、无 DB 迁移。

## 5. 兼容与迁移

- **既有哨兵**：不受影响（存储模型与执行链路不变）；watcher 4/5 探针照常。
- **DB**：无迁移。`script_path` 列继续存相对路径；绝对路径入参在保存阶段归一化。
- **历史会话**：已持久化的工具调用/摘要不重算；`toolDisplay` 映射按 D5 保留，避免历史消息显示英文原名。
- **历史文档**：`changelog/2026/11.md`、`docs/plan/2026-11/*`、`docs/proposals/*`、`docs/code-review/*` 保持原样（记录当时事实）。
- **版本耦合**：绝对路径放行必须后端与 CLI 同批上线（`deploy-mao.sh` 同时构建后端并 rsync `skills/mao-cli`）。
- **探针 / MCP 的会话语义**：脚本探针仅在触发目标为 SPECIFIED/REUSE 时带 `MAO_SESSION_ID`，NEW_SESSION 下脚本应自行判断变量是否存在；MCP 的 `MAO_SESSION_ID` 为当前连接会话 id，HTTP/SSE 型 MCP 不涉及 env。
- **行为变化**：Agent 建哨兵必须走 CLI（需要 shell 能力，默认具备）；CLI 默认触发方式随环境变化（§4.4）。

## 6. 测试与验证

1. **后端**：`cd mao/backend-ts && npm run build && npm test`
   - `watcher.service.spec.ts`：三类路径文案、绝对路径归一化与越界拒绝、软链、基线重置不受影响；
   - `scheduled-task-tools.spec.ts`：哨兵附带、截断、降级；
   - `shell-session-tool.spec.ts`：`MAO_SESSION_ID` export/unset；
   - 脚本探针 / MCP env：SPECIFIED/REUSE 注入、NEW_SESSION 不注入、容器帧非法值丢弃；`connectForCloud` 与 `containerMcpEnv` 携带 `MAO_SESSION_ID`；
   - `tool-registry.spec.ts`、`no-progress-notice` 相关：注册表与无进展判定不因删工具报错。
2. **桌面**：`cd mao/desktop && npm run build && npm test`（toolDisplay、tool-result-table）。
3. **CLI 冒烟（部署后）**
   - `mao tool list | grep -i signal` 为空；
   - `echo $MAO_SESSION_ID` = 3442；
   - `mao signal-watcher create --name 冒烟 --agent-id 5 --probe-type HTTP --url ... --prompt-template ...` → `triggerMode=SPECIFIED_SESSION`、`specifiedSessionId=3442`；
   - SCRIPT：绝对路径 `/opt/mao-data/workspace/2/projects/<项目>/sentinels/x.sh` 创建成功，落库显示 `<项目>/sentinels/x.sh`；
   - 传根外绝对路径 → 明确「越出项目工作区」；传不存在文件 → 文案含项目根与解析路径；
   - `mao file workspace-overview --kind project` 能列出项目；
   - `mao signal-watcher test --id <新 id>` 返回 200 / parseOk 后 `delete`。
4. **Agent 侧**：在本会话让 Agent 调 `list_scheduled_tasks`，确认 `signal_watchers` ≤20 条、名称/目标截断、`signal_watchers_total`/`signal_watchers_truncated`/`signal_watchers_hint` 正确；确认 `create_signal_watcher` 已不可调用（模型侧看不到该工具）。
5. **回归**：watcher 4（本会话上报监控）与 watcher 5（MRS YARN）轮询记录正常。

## 7. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| Agent 不知道可用 CLI 建哨兵 | 能力「看起来丢了」 | 需求 5 描述 + `reference/signal-watcher.md` + CLI help 三处指路；`list_scheduled_tasks` 顺带暴露既有哨兵 |
| trigger-mode 默认值变化 | 终端手工建哨兵默认绑当前会话；子会话会报错 | help 明示；错误给 `--trigger-mode NEW_SESSION` 建议；不做静默降级 |
| 绝对路径两侧不同步 | CLI 放行但后端仍拒 | 同一 `deploy-mao.sh` 交付；发布顺序无问题（后端先构建、CLI 后 rsync） |
| `list_scheduled_tasks` 输出变大 | 上下文成本 | 最多 20 条 + 名称 40 / 目标 120 截断 + `signal_watchers_hint` 指路 `mao signal-watcher list/get`（D4） |
| 历史消息展示退化 | 旧工具调用显示英文名 | D5 已定保留 `toolDisplay` 映射 |
| 无进展判定/摘要残留引用 | 运行时异常 | 同步删除映射与 case，spec 覆盖 |

## 8. 已决策（2026-12-01 确认）

| # | 决策项 | 结论 |
|---|---|---|
| D1 | CLI `create` 的 trigger-mode 缺省 | 按推荐：有 `--session-id` 或 `MAO_SESSION_ID` → SPECIFIED_SESSION，否则 NEW_SESSION；显式值优先 |
| D2 | `--session-id current` 的适用范围 | 按推荐：所有单数 `--session-id`（signal-watcher、`file workspace-*`、`env effective`、`approval-rule list`） |
| D3 | 脚本路径绝对路径支持 | 按推荐：支持本人 projects 根内绝对路径，落库归一化为相对；新增 `mao file workspace-overview` |
| D4 | `list_scheduled_tasks` 的哨兵列表体积 | 最多 20 条（`id DESC`）；`name` 截 40 字符、`target` 截 120 字符；`signal_watchers_total` 保真、`signal_watchers_truncated` 标记，并附 `signal_watchers_hint` 提示用 mao-cli 取完整信息 |
| D5 | `desktop/src/utils/toolDisplay.ts` 历史映射 | 按推荐：保留（仅历史消息展示，加注释） |
| D6 | `MAO_SESSION_ID` 命名与注入面 | 沿用终端同名；注入 Agent shell（host/Docker 经 ShellSessionTool，LOCAL 经桌面 localShell）、脚本探针（watcher 的触发目标会话）、MCP stdio 子进程（当前会话，CLOUD 与 LOCAL 桌面两侧） |
| D7 | 交付方式 | 合成 1 个 commit，推送 `origin/main`，**不部署** |

## 9. 实施顺序（已确认，按序执行）

1. **A**：删工具 + 引用清理 + 文档/CHANGELOG；`npm run build && npm test`（backend、desktop）。
2. **B**：`MAO_SESSION_ID` 注入（Agent shell + 脚本探针帧 + MCP env）+ CLI `current`（所有单数 `--session-id`）+ 单测。
3. **C**：后端路径文案/绝对路径归一化 + 单测；CLI 放行 + `workspace-overview` + 文档。
4. **D**：定时任务描述与列表附带哨兵（20 条上限 + 截断 + hint）+ 单测。
5. 全量 `build/test` → 合成 **1 个 commit** → push `origin/main`（按 D7，不部署）。
6. 部署不在本次范围；部署后执行 §6.3/§6.4 冒烟并回填结果。`agent_report` id 4 置 RESOLVED 需用户明确指示。