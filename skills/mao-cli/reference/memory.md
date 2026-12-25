# 记忆模块（memory）

## 模块职责

跨会话长期记忆（Memory 层）：用户手工维护或任务完成后自动沉淀「值得记住的长期事实」（用户偏好、项目事实）。记忆条目分「用户级」（USER，跨 Agent、跨项目生效）与「项目级」（PROJECT，绑定 `session.projectKey`，仅该项目会话中注入）。后续会话系统提示词自动注入（用户级 8 条 + 项目级 12 条，`updated_at` 倒序）。

本期 CLI 未封装记忆命令，需要时直接调 REST（登录态 JWT）。

## 使用问答

**Agent 会记住什么？**
只沉淀明确的长期事实或偏好（如「输出报告用中文」「该仓库测试用 Vitest」）。猜测、闲聊、一次性任务细节不抽取；任务失败 / 取消不抽取。
以下四类内容明确不抽取：例行执行流水（定时任务/同步/巡检某次运行的结果，如「XX每小时同步：数据版本V454，新增2条」）、需求与发布标识（分支名、需求编号、工单号、发布单号、镜像 tag）、临时环境与凭据（测试账号、token、密钥、内外网地址、临时目录）、一次性取值（当前状态/进度/计数/耗时）。敏感信息（手机号、身份证号、邮箱地址与口令、access token/API key、数据库连接串与密码）禁止进入任何记忆内容，即使对话中明确要求记住也不抽取（落库前另有正则兜底）。

**采集规则是什么？**
设置页「长期记忆」展开「采集规则」可新增一句话自然语言规则（如「别记分支名」「只记业务规则，别记代码实现细节」），支持编辑/启停/删除。规则跨项目生效、只影响以后的自动收集，且只能让 Agent 记得更少——与系统硬禁止项冲突时以系统为准（规则要求记录敏感信息或例行流水会被忽略）。规则本身不设条数上限，单条最多 500 字。

**在哪里管理？**
桌面 / Web / 安卓设置页 →「长期记忆」。可新增、编辑、删除、忽略、恢复，以及一键关闭「任务完成后自动收集记忆」。

**忽略（DISMISSED）和删除有什么区别？**
忽略是软拒：条目保留、不再注入。已忽略条目分两种来源：你自己忽略的（`dismiss_reason=USER`）是明确的「不要再记」，自动抽取再次遇到相同内容时直接丢弃且永不复活；系统溢出淘汰的（`EVICTED`，见下一条）不代表你的态度，同一事实后续复现时会自动恢复生效。删除是物理删除，后续任务再次抽到相同事实时允许重新插入为新记忆。

**同一事实换了说法会重复记吗？**
不会正常重复。抽取时模型会同时看到已知的生效中自动记忆（用户级全部 + 当前项目级），对同一事实输出「再确认」（仅刷新排序）或「内容更新」（新表述更完整时改写原文），只有判定为全新事实才插入；模型引用错误记忆 id 时该条直接丢弃。精确哈希仍作为廉价前置。用户手写的记忆不参与这一匹配，永不被自动改写。

**生效中记忆满了 200 条会怎样？**
不会再「永不更新」。自动抽取到新事实时，优先把受影响分组（用户级 / 当前项目）内最旧的「自动抽取」记忆软降级为已忽略（保留、可在设置页恢复）腾出名额；该分组没有可淘汰的自动记忆时才放弃该条。被淘汰的记忆与「你自己忽略的」不同：不进入「不要再抽」的负面约束，同一事实（完全相同内容）再次被抽到时按名额规则自动恢复生效，换了说法的新表述也允许重新插入——淘汰只代表「最近不相关」，不是「不要了」。手动新增仍受 200 上限约束并提示清理。

**记忆的归属？**
记忆永远个人归属（`user_id` 隔离）；项目级只是「绑定到某项目的个人记忆」，不跨用户共享。

**注入顺序与冲突？**
系统提示词在「最佳实践经验」之后注入「长期记忆」段落，并声明「与用户当前消息或工作区规则冲突时，以用户当前消息为准」。

**为什么改了记忆、会话里没立刻生效？**
长期记忆按「会话级快照」注入：每个会话首次装载时把当时的「长期记忆」段落冻结下来（落库 `session_memory_snapshot`），同一会话内自动抽取、手动新增/编辑/停用/删除记忆都不会改写该段落——否则记忆块一变，system 提示词之后的前缀缓存全部作废。想立刻用上新记忆：**新开一个会话**，或让当前会话触发一次压缩（压缩提交成功后自动解冻并重新装载）。群聊里换人发言会按发言者重新冻结，不会串记忆。排障与强制刷新见仓库 `docs/guides/memory-snapshot.md`。

## 端点说明（REST，登录态）

统一响应 `{ code, message, data }`，`code === 0` 成功。越权与不存在一律按不存在处理（code 3033）。

### GET /api/v1/memory

分页列出当前用户记忆，`updated_at` 倒序。

| 参数 | 必填 | 说明 |
|------|------|------|
| `page` | 否 | 默认 1 |
| `pageSize` | 否 | 默认 20，最大 100 |
| `scope` | 否 | `USER` / `PROJECT` |
| `projectKey` | 否 | 项目标识过滤 |
| `status` | 否 | `ACTIVE` / `DISMISSED` |
| `keyword` | 否 | 对内容 / 项目标识做包含匹配 |

返回 `{ records, total, current, size }`，条目含 `id`、`scope`、`projectKey`、`content`、`source`（AUTO=自动抽取 / MANUAL=手写）、`status`、`originSessionId`、`createdAt`、`updatedAt`。

### POST /api/v1/memory

手工新增：`{ scope, content, projectKey? }`。约束：PROJECT 级必填 `projectKey`（≤128 字符，机器人渠道键无效）；`content` 必填且 ≤500 字；每用户 ACTIVE 状态记忆总量上限 200 条（超限报 code 3036）；同一用户内相同规范化内容唯一（重复报 code 3035）。

### PATCH /api/v1/memory/{id}

编辑 `content`（重算去重哈希，与新哈希冲突报 code 3035；编辑不改变 status）；或切换 `status`（`ACTIVE` ↔ `DISMISSED` 双向，恢复须显式传 `ACTIVE`）。

### DELETE /api/v1/memory/{id}

物理删除。

### GET /api/v1/memory/settings

返回 `{ autoCaptureEnabled }`（无偏好行视为 false，即默认关闭）。

### PATCH /api/v1/memory/settings

更新自动收集开关：`{ autoCaptureEnabled: boolean }`。默认关闭，需用户显式开启后任务收尾才会自动抽取；关闭状态下仅停止抽取，注入与手工管理不受影响。

### GET /api/v1/memory/projects

项目级记忆新增弹窗的项目下拉数据源：当前用户历史会话出现过的 `projectKey` 去重集合，已排除机器人渠道特殊值（微信 / 飞书 / 钉钉渠道）。

### GET /api/v1/memory/rules

当前用户的采集规则列表（含停用项，按 id 升序），返回 `{ rules }`，条目含 `id`、`content`、`enabled`、`createdAt`、`updatedAt`。

### POST /api/v1/memory/rules

新增规则：`{ content }`（必填，空白折叠 + trim 后非空，单条 ≤500 字）。不设条数上限，不判重。

### PATCH /api/v1/memory/rules/{id}

编辑 `content` 或切换 `enabled`（至少提供其一）；越权与不存在一律报 `MEMORY_RULE_NOT_FOUND`（code 3065）。

### DELETE /api/v1/memory/rules/{id}

硬删规则。

### GET /api/v1/admin/memory（管理后台）

记忆管理列表：`?userId=&keyword=&scope=&status=&source=&projectKey=&updatedFrom=&updatedTo=&page=&pageSize=`，需 `memory:read` 权限码。`userId` 可省略（跨用户列表，此时 keyword/scope/status/source/projectKey 至少一个非空）；keyword 对内容/项目标识包含匹配；updatedFrom/updatedTo 为 `YYYY-MM-DD` 闭区间。

写接口（需 `memory:write` 权限码，操作全量记入审计日志）：

- `PATCH /api/v1/admin/memory/:id`：编辑内容 / 切换 ACTIVE↔DISMISSED（语义同用户域），目标用户由 id 反查。
- `DELETE /api/v1/admin/memory/:id`：物理删除。
- `POST /api/v1/admin/memory`：代建 `{ userId, scope, content, projectKey? }`，source 固定 MANUAL，与用户手写同受 500 字、去重、200 条生效上限约束；目标用户不存在报 USER_NOT_FOUND。
- `GET /api/v1/admin/memory/users?keyword=&pageSize=`：记忆页用户选择器数据源（只回 id/username/displayName）。

管理后台记忆管理页面为 admin Web 端功能，mao-cli 不封装上述管理端点。
