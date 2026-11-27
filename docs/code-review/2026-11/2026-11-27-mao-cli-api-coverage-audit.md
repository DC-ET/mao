# mao-cli 技能包 × 后端 REST API 覆盖度审计报告

- 日期：2026-11-27
- 性质：**仅审计文档，未修改任何代码 / 文档 / CLI**（等确认后再另行修复）
- **修复状态（2026-11-27 当日）**：P0 / P1 / P2 已按本文清单全部订正完毕（máo-cli 文档 + CLI），修复记录见文末附录 C；本文保留审计时点原貌，仅更正两处实测口径（role.md 权限码 43 个/缺 15 个，含 `http_tool:*`）。
- 审计对象：`backend-ts/src/**`（57 个 `*.routes.ts` + `digest/routes.ts` + `agent/agent-avatar.ts` + `skill-deps/skill-deps.routes.ts`）× `skills/mao-cli/`（SKILL.md、60 篇 reference、business_process.md、34 个 CLI 命令模块，v2.0.0）

## 一、审计范围与方法

- 后端功能端点共 **460 个**（HTTP REST；`/ws/*` 3 条 WebSocket 按设计排除在外）。提取时发现两处易漏点，已补齐：`digest/routes.ts` 与 `agent/agent-avatar.ts` 不是 `*.routes.ts` 命名；`skill-deps.routes.ts` 用 `api.get/api.post`（带泛型）注册而非 `app.get`，正则提取会漏。
- 判定三轴：后端实现（路由 + service 行为核验）× reference 文档 × CLI 实现（`lib/commands/*.js`，`path:'/x'` 按 `http.js:21-27` 折算为 `/api/v1/x`）。
- 分类口径：
  - **[错误]** 文档/CLI 的路径、方法、参数名、响应字段、取值枚举与后端实际不符；
  - **[过时]** 引用已不存在/已变更的东西（改名、字段形态变化、权限口径变化、枚举扩容）；
  - **[缺失-文档]** / **[缺失-CLI]** 端点存在但文档/命令没覆盖；**[反向]** CLI 或文档调用了后端不存在的端点/字段；
  - **有意不覆盖**：SKILL.md「尚未覆盖的 REST 能力」节（60-70 行）及各文档就地声明（如 `session.md:313`、`memory.md:85`）——不算缺失，但**声明本身过时/口径跟不上要报**。
- 「从未覆盖 vs 过时删除」用 `git log -S <关键词> -- skills/mao-cli/` 区分；关键发现均经二次抽查核实（13 项抽查全部属实）。

## 二、总体结论

| 口径 | 数量（约） | 说明 |
|---|---|---|
| 后端功能端点 | 460 | 含条件注册端点（Docker 容器、embed 等按部署形态在线） |
| CLI + 文档双覆盖 | ~225（49%） | 集中在核心 CRUD 域；已覆盖部分质量高，行为声明抽核大量为真 |
| 仅文档覆盖（无 CLI） | ~105 | 多数有就地声明（memory/inbox/feedback/飞书/钉钉/share/经验库等） |
| 文档+CLI 双缺且**无声明** | ~105 | 最大洼地：file 31、session 23、新功能 18、readiness/analytics 等 |
| 有意不覆盖（声明在案且准确） | ~40 | WS、消息发送、统计总览、Git 写、飞书/钉钉管理端 CRUD 等 |
| 确认级 [错误] | 13 | 见第三节，多数会直接误导调用方 |
| 确认级 [过时] | 9 | 见第三节 |
| [反向]（幽灵调用） | 1 | `agent --tags`：CLI 会发送后端不存在的字段 |

**总评**：mao-cli 对「老核心域」（auth/user/role/skill/env/tool/mcp/model 主体/weixin/todo/audit/feishu/dingtalk/http-tool）覆盖质量很高——路径、参数、响应字段、行为声明抽核大量完全一致，文档可信度好。问题集中在四类：
1. **确认级错误**（枚举/字段名/命令名与后端漂移），直接误导 Agent 调用；
2. **近期新功能整块缺席**（agent-report、browser-replay、approval-rule、container、system-git-credential、admin-session-files、terminal、online-devices 等），违反 AGENTS.md「功能变更同步更新 mao-cli」的要求，其中 6364f428（agent-report，2026-11-27 当天）完全没碰 skills/mao-cli；
3. **大域半覆盖**（file 61 端点只覆盖 10；session 32 端点近半读端点未覆盖未声明）；
4. **SKILL.md「尚未覆盖」清单跟不上**（新端点没进声明，声明分散在正文各处）。

## 三、确认级问题清单（错误 + 过时，建议最优先处理）

### 3.1 [错误]

| # | 位置 | 问题 | 后端事实 | 影响 |
|---|---|---|---|---|
| E1 | `reference/agent.md:135,164,182,204` + `lib/commands/agent.js:21-22,35,50` | `--tags` 是幻影参数：文档与 CLI 都提供「标签」 | `agent.routes.ts:40-88` Create/Update 请求体、AgentVO、`shared/contracts/src/agent.ts` 均无 `tags` 字段（grep 零命中） | CLI 发送被静默丢弃；`agent get` 永远看不到 tags；兼为唯一 [反向] 问题 |
| E2 | `reference/session.md:229` | `session cloud-projects` 响应字段写 `git` | `session.routes.ts:292-297` 实际字段 `isGit` | 按文档取值得到 undefined |
| E3 | `reference/feedback.md:52-57` | 4 条示例全部用 `mao-cli http get/post/put …`，且本文档没有「CLI 未封装」声明 | `lib/cli.js` MODULES 无 `http` 模块（实测报「未知模块: http」） | feedback 域唯一给出的调用方式整体不可执行 |
| E4 | `reference/pref.md:86,108,130` + `lib/commands/pref.js:24` | 通知渠道枚举只写 `DINGTALK` / `FEISHU` | `notification/task/types.ts:22-25` 支持 `DINGTALK / FEISHU / EMAIL`（邮件渠道 2026-10 上线） | CLI 无法配置/测试邮件通知渠道；文档取值声明失真 |
| E5 | `lib/commands/open.js:46`（HELP :31 同） | 出站订阅事件枚举缺 `digest.daily` | `openapi/types.ts:62` `OUTBOUND_EVENTS` 四个事件 | `open subscription create --event digest.daily` 被 CLI 本地拒绝，但后端接受 |
| E6 | `reference/settings.md:32` | 命令选择行写 `settings test ldap\|feishu\|oss\|jev\|smtp` | CLI 实际支持 `cos`/`obs`（settings.js:101-119、settings.md:82-83 详表都有）却不支持 `smtp` | 一行内同时「漏了有的、多了没有的」 |
| E7 | `reference/runtime.md:65` | `runtime sessions` 列表结构写 `records/total/page/size` | `session.service.ts:637` 返回 `records/total/current/size`（+`matchSnippets`）；audit/llm-call 才是 `page` | 按 `page` 取页码的脚本拿不到值 |
| E8 | `reference/llm-call.md:59` | 自定义周期「起晚于止时回落 last30」 | `llm-call.routes.ts:71` 起止倒置是**交换**（`llm-usage-admin.routes.ts:40` 注释同口径） | 行为描述与实现相反 |
| E9 | `lib/commands/scheduled-task.js:25` | CLI 帮助写「list-all 需 session:read」 | `scheduled-task.routes.ts:19` 实际 `scheduled-task:read`（文档 md:52 是对的） | 用户按帮助申请了错误权限 |
| E10 | `reference/inbox.md:87,91,38` | 偏好开关写「五类 kind 开关 + 总开关」「保存六个布尔字段」 | `inbox.routes.ts:19,96-104` 实际**七**字段（新增 `openApiCallFailedEnabled`，默认 false）；kind 开关实为六类 | 字段集/枚举落后于后端 |
| E11 | `reference/inbox.md:14-25` | 事件表缺 3 种 kind | `inbox/types.ts:8-21` 共 13 种：缺 `SCHEDULED_TASK_PAUSED`、`TOKEN_DISABLED`、`OPEN_API_CALL_FAILED`（`:46`「管不到」清单也缺前两种） | 收件箱事件目录不全 |
| E12 | `reference/http-tool.md:50` | 试运行响应字段缺 `displayName` | `http-tool-admin.routes.ts:125-132` 成功分支返回 | 轻微，字段枚举不全 |
| E13 | `reference/budget.md:52` | list 返回字段表缺 `targetDeleted` | `budget.service.ts:201/205`（语义在 :18 有文字说明） | 轻微，字段枚举不全 |

### 3.2 [过时]

| # | 位置 | 问题 | 后端事实 |
|---|---|---|---|
| O1 | `reference/role.md:122-131` | 权限码「当前目录」表列 28 个 | DB 在册 43 个（V001 种子 + 后续迁移；`hub:write` 已随 V017 移除，`user_tool:read` 已随 V166 改码为 `http_tool:read`）。缺 15 个：`agent-report:read/write`、`approval-rule:read`、`budget:read/write`、`container:manage`、`feedback:read/write`、`http_tool:read/write`、`memory:read/write`、`openapi:read/replay`、`signal:read` |
| O2 | `reference/llm-call.md:24` | scene 枚举列 8 个 | `llm-call-context.ts:12-26` 与契约一致共 13 个：缺 `feedback_experience_draft`、`proxy_approve`、`memory_extract`、`image_generation`、`unknown` |
| O3 | `reference/agent.md:11` | 头像返回示例 `/uploads/<uuid>.png` | `agent-avatar.ts:35-38,106-108`：2026-11-24 起新上传返回 `/uploads/{userId}/{uuid}.png`（存量两种形态均合法） |
| O4 | `reference/memory.md:72` | 项目排除写「微信 / 飞书渠道」 | `memory.service.ts:52-59` 排除还含**钉钉**（有专项回归 spec） |
| O5 | `reference/scheduled-task.md:202` | cron-preview「需 scheduled-task:read」 | `scheduled-task.routes.ts:54-61` 已改为**登录即可**（注释说明原 read 门会挡住默认角色用户） |
| O6 | `SKILL.md:63` | statistics 不覆盖声明只列 `overview\|agents\|models\|users` | 同文件未涵盖 2026-11-10 新增的 `GET /v1/statistics/online-devices`（管理后台「在线设备」页在用） |
| O7 | `reference/inbox.md` 整体口径 | （与 E10/E11 同源，邮件摘要 digest.daily 事件链路上线后未跟进） | 见 E10/E11 |
| O8 | `reference/pref.md` + `lib/commands/pref.js` | （与 E4 同源，邮件渠道未随 2026-10 上线跟进） | 见 E4 |
| O9 | `reference/file.md:245` | 「Git 命令只读诊断，不执行 commit/push 等写操作」 | 表述只点名一部分；后端 Git 写族还有 fetch/switch-branch/stash/discard/refresh（表述不全，非硬错误） |

## 四、缺失清单（按域）

> 图例：**双缺** = 文档+CLI 均无且无声明；**缺CLI** = 文档已覆盖（或已声明走 REST）但 CLI 无命令；**参数** = 端点已覆盖但参数/字段未暴露。各条均经代码核实，行号可直接复查。

### 4.1 认证 / 用户 / 权限 / Git（48 端点）

- **双缺（12）**：`PUT /v1/users/me/profile`、`PUT /v1/users/me/password`（自助改密，CLI 用户高频）、`POST /v1/users/:id/container/recycle`（Docker 模式条件注册）、system-git-credential 整块 6 端点（`GET/POST/PUT/DELETE /v1/admin/git-default-credentials`、`GET /v1/admin/git-domains`、`GET /v1/user/git-default-credentials`——git.md:11-12 只有概念无端点）、`POST/DELETE /v1/roles/:id/users`（角色侧批量成员管理）、`GET /v1/role-skill-grants`（全局技能授权列表）。
- **缺CLI（4）**：`POST /v1/auth/admin/login`（密码开关关闭后 `auth login` 必败，CLI 无 bypass 入口；config.md:74 有行为说明）、`POST /v1/auth/sso/exchange`（embed-sdk.md:103 有提及）、`GET/DELETE /v1/admin/users/:id/git-credentials`（git.md:23-24 已文档化）。
- **参数（2）**：`user list` 缺 `--auth-source`（user.routes.ts:56）；`user update` 缺 `--runtime-mode`（user.routes.ts:105）。
- 有意不覆盖：ECP 4 端点（config.md:92 声明「本期不提供浏览器飞书登录」，声明本身未过时，但**未列入 SKILL.md 清单**）。
- 覆盖质量：27/48 端到端一致、零错误；密码规则、角色守卫、凭证脱敏等行为声明抽核全部为真。

### 4.2 Agent / 模型 / 会话 / 管理端会话（~88 端点）

- **[错误/过时]**：见 E1（tags）、E2（isGit）、O3（头像 URL）。
- **双缺（23）**：
  - session 用户侧 15 个：`local-workspaces`、`unarchive`（**CLI 有 archive 无 unarchive，归档后无法恢复**）、`compaction`、`fork-preview`、`activities`、`trace` 及 `trace/records/{tool,call,message}` 共 4 个、`source`（embed 专用）、`queue`（读，声明只写了「写操作」）、`inbound-queue`；
  - terminals 3 个（`POST/GET/DELETE /v1/sessions/:sessionId/terminals`）；
  - 管理端 7 个：`GET /v1/admin/sessions/:id/messages/:messageId/attachments/:index`（compact 模式取图依赖它）、admin-session-files 整块 6 端点（directory/search/read/preview/download/download-zip——管理端排查会话工作区最常用的只读族）；
  - `GET /v1/models/ecp-availability`。
- **缺CLI**：头像上传、prompt-versions×2、经验库 8、availability、share/export 7、search、用户侧 messages（均已声明，声明未过时）。
- **参数（6 组）**：
  - `model create/update` 缺 `--model-type/--api-protocol/----effort/--client-impersonation/--max-request-body-bytes`（model.routes.ts:19-41）——**后果最实质：CLI 根本建不出 image/audio 模型**，而 model.md 用大篇幅描述语音/图片模型；
  - `model list` 缺 `--model-type` 筛选；
  - `session create` 缺 `--source/--target-device-id/--target-device-name`；
  - `session update` 缺 `--memory-injection-disabled/--agent-id`；
  - `admin-session list` 缺 `--source`；
  - `agent create/update` 缺 `--mcp-server-ids/--http-tool-ids/--git-allowed-domains/--report-issue-enabled/--experience-library-enabled/--client-visible`，`agent list` 缺 `--missing-git-domains`。
- 覆盖质量：Agent CRUD+经验 12/12、admin-session 10/10、model 10/12 覆盖且行为声明核验为真；用户侧 session 是本组最大洼地。

### 4.3 技能 / 指令 / 环境变量 / 内置工具 / MCP（70 端点，含 skill-deps 补遗 2）

- **零错误、零过时、零反向**（本组文档行为性描述质量最高）。
- **双缺（4）**：`GET /v1/admin/system-commands/role-options`、`GET /v1/admin/user-skills/options/users`、`GET /v1/admin/users/:id/mcp-servers`、`GET/DELETE /v1/admin/user-skills/:userId/:name`（skill.md:5/admin.md:98 有「跨用户查看/删除」能力性提及但从未给出端点路径）。
- **缺CLI（9）**：skill-bundle 导出/导入 2（文档在 agent.md:76-77）、skill-deps status/install 2（文档在 deploy.md:85）、mcp load-mode 2（mcp.md:63 自声明 UI 使用）、`GET /v1/user-commands/system`（command.md:143 已提）、`GET /v1/admin/user-skills` 列表（skill-docs 只有 assign）、`system-command list-personal` 的 `--keyword/--user-id/--page-num/--page-size` 过滤参数（后端支持，CLI 不带 query）。
- env 15/15、tool 2/2 全覆盖；限额/掩码/保留键/缓存等声明抽核全部为真。

### 4.4 附件文件 / OSS / 偏好 / 待办 / 定时任务 / 微信（86 端点）

- **file 域严重缺失：61 端点只覆盖 10**（upload/list/delete/download + workspace-list/directory/read/git-status/git-diff + project-list，覆盖部分核验全对）。双缺 31（Git 写 10 个已声明不覆盖，不计）：
  - 工作区浏览/下载族 5（search/download/preview/download-zip/download-multi-zip）——file.md:5 自称「工作区…浏览」但搜索/预览/下载全未提；
  - 工作区写操作族 7（mkdir/write/rename/move/delete/copy/upload，**非 Git**，不在 Git 写声明内）；
  - 总览族 4（overview/references/refresh/delete）；
  - project 族 3（directory/read/search/preview 中除 list 外）；
  - owned 族 7（工作区总览文件管理，全零提及）；
  - 附件族 3（`GET /v1/files/:id/preview`、`POST upload-incoming`、`POST send-download-ticket`）；
  - **Git 只读族 10**（repos/log/commit/commit-file-diff/branches/stashes/remotes/branch-compare×2/activity）——SKILL.md:68「CLI 仅只读诊断」暗示只读已覆盖，实际只有 status/diff 两个。
  - 参数：git-status/diff 的 `repoPath` 未暴露（多仓库工作区功能不完整，疑似）。
- **pref 域**：端点 7/7 覆盖，但见 E4（EMAIL 渠道）；task-panel get 响应缺 `version` 字段、set 缺 `groupAliases/expectedVersion`（pref.md:64 甚至详细描述了 groupAliases 语义但 CLI 传不进去）。
- **scheduled-task 域**：见 E9/O5；`update` 缺 `--once`（一次性开关——**md:5 模块职责明确承诺**，参数表与 CLI 都没有，文档自相矛盾）。其余行为描述（错误码、runs clamp、渠道回推、cron-preview 边界）抽核全部为真。
- oss 2/2、todo 3/3、weixin 5/5 覆盖良好，零发现（weixin.md:61 `expired` 状态表述留有余地，不判错）。

### 4.5 开放接口 / 信号哨兵 / 预算 / HTTP 工具（50 端点）

- **[错误]**：见 E5（digest.daily）；`open trigger update` 无法表达 `sessionId:null` 解绑（REST 语义支持，CLI 不接受 null，疑似表达能力缺口）。
- **双缺（6）**：管理端 openapi 4 端点（`GET /v1/admin/openapi/calls{,/:id}`、`call-stats`、`POST calls/:id/replay`——open-api.md:196/201 只有行为级提及无路径/权限码 `openapi:read`/`openapi:replay`）；signal 管理端 2 端点（`GET /v1/admin/signal-watchers/:id{,/checks}`——文档端点表管理级只列了 list）。
- **缺CLI（2）**：`POST /v1/open/subscriptions/:id/test`（open-api.md:20 已完整文档）；`GET /v1/me/budgets`（budget.md:29-33、desktop.md:323 已覆盖）。
- **参数**：`open calls list` 缺 tokenId/agentId/outcome/source/httpStatus/startDate/endDate 筛选（CLI 只有 token-id/trigger-id）。
- http-tool 8/8 全覆盖（E12 轻微）；token 限额/自动停用/触发器停用/预算口径/信号枚举等声明抽核全部为真；「尚未覆盖」声明「open 已覆盖 mao_ Token 触发、预算作用于两类来源」核实**仍准确**。

### 4.6 运行监控 / 分析 / LLM 流水 / 审计 / 设置 / 就绪（32 端点）

- **[错误/过时]**：E7（current）、E8（倒置）、E6（smtp 行）、O2（scene）、O6（online-devices 声明）。
- **双缺（11）**：`GET /v1/statistics/online-devices`（2026-11-10 新增，管理后台「在线设备」页在用）；analytics 非 admin 4 端点（`trends/tokens/users/agents/:id`，**疑似遗留**：已注册但 desktop/admin/agent-cli 均无消费方）；`GET /v1/admin/users/:id/usage/{summary,trends}`（管理后台用户详情「用量」Tab 在用的活跃端点）；`GET /v1/system-settings/menu-visibility`；`GET /v1/system-settings/container-hosts/preview`；readiness 2 端点（`GET /v1/readiness`、`PUT /v1/readiness/onboarding`，首次引导向导，脚本化价值低）。
- **缺CLI（1）**：`mao settings test smtp`——settings.md:85/87/95/98/137 五处承诺，后端在册（settings.routes.ts:186-212，行为描述本身核对无误），CLI 实测报「未知 settings test 目标: smtp」。
- audit 2/2 覆盖良好零发现；runtime host 字段表与契约逐项一致；llm-call 时间窗/汇总/取消三态等大量声明抽核为真（除 E7/E8/O2 三处）。

### 4.7 纯文档域：记忆 / 收件箱 / 反馈 / 管理通用 / 飞书 / 钉钉 / Embed（69 端点）

- 端点级文档覆盖：memory 12/12、inbox 7/7、feedback 6/6、admin 通用 13/13、feishu 14/14、dingtalk 16/16、embed 1/1。CLI 覆盖仅 analytics×7 + runtime/sessions（admin 通用域）。
- **[错误/过时]**：E3（feedback http）、E10/E11（inbox）、O4（memory 钉钉）。
- **参数/页面级**：memory.md:40-47 用户端 list 缺 `keyword` 参数（管理端已记录）；feedback.md:30 缺 `agentIdNull=true`；admin.md 菜单巡览缺「记忆管理」页（admin/src/router/index.ts:149-152 在册）。
- 飞书/钉钉「有意不覆盖（管理端 CRUD 直接调 REST）」声明核实**未过时**（端点、文档 REST 表、CLI 无命令三方一致）。
- digest 3 端点文档覆盖**良好且逐字段一致**（inbox.md:93-107），CLI 未封装但 inbox.md:95 就地声明——声明位置不在 SKILL.md 清单。

### 4.8 近期新功能域（疑似整块缺席，git log 判定均为「从未覆盖」）

| 域 | 端点 | 后端进入 | mao-cli 现状 |
|---|---|---|---|
| Agent 问题上报 | 4（summary/list/:id/PUT status，`agent-report:read/write`） | 6364f428 2026-11-27 | **完全未覆盖**（文档+CLI+权限码表三重缺失；该提交未触碰 skills/mao-cli，属漏更） |
| 浏览器回放 | 7（用户 4 + 管理 3） | d142b021 2026-11-22、3c42c5e6 2026-11-27 | UI 层文档有（admin/desktop/config/deploy.md），**REST 端点零文档、CLI 无** |
| 审批规则 | 6（用户 5 含 promote + 管理 1，`approval-rule:read`） | 0c87173b 2026-10-08、3ea43569 2026-11-03 | UI 文档有（electron.md:120-126），**REST 零文档、CLI 无** |
| 容器管理 | 3（`GET /v1/admin/containers` `container:manage`、`POST /v1/users/:id/container/recycle`、`GET /v1/system-settings/container-hosts/preview`） | 40889bd3 2026-10-31（0.0.391） | UI 文档有（admin.md:213,266），**REST 零文档、CLI 无** |
| 企业登录 | sso/exchange 有文档；ECP start/channel-callback 有；**ecp callback/status 2 端点零文档**；`GET /v1/models/ecp-availability` 零文档 | 2026-09-07~09-14、e39043ee 2026-11-19 | 部分覆盖；CLI 无命令（登录流对 CLI 适配度低，可辩护），但 **ECP 与 Mao 飞书 OAuth 双链路在文档中未做区分**（auth.js:128-166 调的是 Mao OAuth，易混淆） |

> 补齐优先级建议（按管理价值）：agent-report（纯 REST、管理端只读+处置，最适合 CLI）> approval-rules（5 个可写端点无 CLI）> browser-replay 列表/时间轴（帧端点不适合 CLI）> admin/containers + recycle（运维刚需）> digest 三端点（文档已在，包一层即可）。

## 五、「有意不覆盖」声明核对（SKILL.md:60-70 及就地声明）

**声明在案且核实准确（不算缺失）**：对话消息发送/队列写/WS；statistics `overview|agents|models|users`（host 例外、host/trend 不封装及「只含 CPU/内存」表述均与后端一致）；Agent 头像上传、提示词版本/回滚；会话 search；工作区 Git 写操作；飞书/钉钉管理端 CRUD；`open run` 已覆盖 Token 触发、预算作用于 API+Webhook 两类来源（open-run.service.ts:63 / webhook-trigger.service.ts:249 核实）。

**声明过时/跟不上（需更新）**：
1. SKILL.md:63 未涵盖 `statistics/online-devices`（O6）；
2. SKILL.md:62 只声明「消息队列**写**操作」，`GET /v1/sessions/:id/queue` 读端点悬空；
3. SKILL.md:67「会话 search/messages（管理端 UI 可用）」口径含糊——用户侧 `GET /v1/sessions/:id/messages` 是轮次历史而非全文检索，是否在声明范围内不明确；
4. 管理端 openapi 4 端点、signal 管理端 :id/:checks 未列入清单（open.js:43 只有模块内一句话声明）。

**声明分散（组织问题）**：ECP 不覆盖声明在 config.md:92、digest 在 inbox.md:95、经验库在 agent.md:33、models/availability 在 model.md:42、share/export 在 session.md:313、cron-preview 在 scheduled-task.md:200、llm-calls/me/summary|trends 在 llm-call.md:63——均未汇总进 SKILL.md「尚未覆盖」节，Agent 只读路由页看不到全貌。

**索引层小问题**：SKILL.md:28-29 知识库路由表「信号哨兵」行重复出现两次（内容近似）；全部 reference 文档均已被 SKILL.md 索引（无孤儿文档）；仓库相对链接（docs/guides、docs/plan）全部有效。

## 六、修复建议优先级（供确认后执行）

**P0 — 确认级错误，直接影响可用性/误导调用方（对应第三节）**
1. E1 删 `agent --tags`（agent.js + agent.md 四处）或推动后端补 tags 字段（二选一，先删文档侧更稳）；
2. E3 feedback.md 改为真实可行的方式（直接 curl REST 示例 + 「CLI 未封装」声明）；
3. E4 pref 域三处同改（pref.js:24 渠道集合 + pref.md:86/108/130）补 EMAIL；
4. E5 open.js:46 EVENTS 补 `digest.daily`（顺带 HELP）；
5. E6/E(smtp) settings：补 CLI `test smtp` 或改文档停止承诺（建议补实现，后端已在）；settings.md:32 修正命令行；
6. E2 session.md `git`→`isGit`；E7 runtime.md `page`→`current`；
7. E8 llm-call.md 倒置语义改「交换」；E9 scheduled-task.js:25 权限文案；E10/E11 inbox 字段集/kind 表。

**P1 — 过时与高价值缺口**
1. O1 role.md 权限码表补 13 个（注意 `hub:write` 已移除不要加）；O2 scene 枚举补 5 个；O3 头像 URL；O4 memory 钉钉；O5 cron-preview 权限；O6 SKILL.md 声明补 online-devices；
2. 新功能补文档（最低限度）+ 评估 CLI：agent-report（建议直接做 CLI）、browser-replay、approval-rule、container 三端点、system-git-credential 6 端点；
3. model 域多模态参数（`--model-type` 等 5 项——否则 CLI 建不出 image/audio 模型）；session `unarchive`；admin-session-files 6 端点（或列入声明）；file 域至少把「Git 只读族 10 端点 + 工作区搜索/预览/下载」补进声明或补齐；
4. scheduled-task `--once` 参数。

**P2 — 低价值/待产品决策**
- analytics 非 admin 4 端点疑似遗留（建议先向后端确认是否下线再决定文档化）；readiness 2 端点；embed `source`；`user-commands/system`、`role-options`、`options/users` 等管理端辅助端点；SKILL.md 重复行与声明归并（把分散声明汇总进「尚未覆盖」节）。

## 附录 A：各域结论总表

| 域（路由文件） | 端点数 | 结论 |
|---|---|---|
| auth + company-sso + ecp | 14 | 覆盖良好（缺 admin-login/sso CLI；ECP 有意不覆盖） |
| user | 10 | 部分缺失（me/profile、me/password、recycle 双缺；2 参数） |
| git-credential | 6 | 部分缺失（admin 2 端点有文档无 CLI） |
| system-git-credential | 6 | **严重缺失**（整块双缺） |
| permission | 12 | 部分缺失 + role.md 过时 |
| agent（含 avatar、经验库） | 21 | **存在错误**（tags 幻影、头像 URL 过时）+ 6 组参数缺口 |
| model | 12 | 部分缺失（ecp-availability + 多模态参数缺口最实质） |
| session | 32 | **严重缺失**（15 个读端点未覆盖未声明）+ isGit 错误 |
| session-share | 7 | 文档覆盖良好（自声明 CLI 不包装，声明有效） |
| terminal | 3 | **严重缺失**（零覆盖） |
| admin-session | 10 | 覆盖良好（缺 --source 参数） |
| admin-session-files | 6 | **严重缺失**（零覆盖，管理端排查刚需） |
| skill（含 bundle、deps） | 18 | 部分缺失（CLI 缺 8 项） |
| command + admin-system-command | 17 | 部分缺失（system/role-options/过滤参数） |
| env-variable | 15 | 覆盖良好（15/15 零发现） |
| tool | 2 | 覆盖良好 |
| mcp-server | 18 | 部分缺失（load-mode 有声明、admin 查用户 MCP 双缺） |
| file | 61 | **严重缺失**（10/61；31 个未声明缺口） |
| upload-ticket + config/upload | 2 | 覆盖良好 |
| preference | 7 | **存在错误/过时**（EMAIL 渠道）+ 参数缺口 |
| todo（session 内） | 3 | 覆盖良好 |
| scheduled-task | 8 | 存在错误/过时（点状）+ once 参数 |
| weixin | 5 | 覆盖良好 |
| open + call-log | 26 | **存在错误**（digest.daily）+ 管理端 4 端点缺失 |
| signal（watcher + admin） | 11 | 部分缺失（管理端 2 端点双缺） |
| budget | 5 | 部分缺失（仅 me/budgets CLI） |
| http-tool-admin | 8 | 覆盖良好（1 轻微字段遗漏） |
| statistics | 7 | 部分缺失 + 声明过时（online-devices） |
| analytics（非 admin） | 4 | **严重缺失**（疑似遗留端点） |
| llm-call + llm-usage-admin | 6 | **存在错误 + 过时 + 缺失**（scene 枚举、倒置、admin 用户用量 2 端点） |
| audit | 2 | 覆盖良好（零发现） |
| settings + readiness | 13 | **存在错误**（smtp）+ 缺失（menu-visibility、container-hosts、readiness） |
| memory | 12 | 覆盖良好（1 参数 + 1 过时） |
| inbox | 7 | **存在错误 + 过时 + 部分缺失** |
| feedback | 6 | **存在错误**（示例命令不可执行）+ 1 参数 |
| admin 通用（analytics/runtime/memory 注册） | 13 | 覆盖良好（2 轻微） |
| feishu | 14 | 覆盖良好（声明有效） |
| dingtalk | 16 | 覆盖良好（声明有效） |
| embed | 1 | 覆盖良好 |
| agent-report | 4 | **完全未覆盖**（2026-11-27 漏更） |
| browser-replay | 7 | 部分缺失（UI 文档有、REST/CLI 无） |
| approval-rule | 6 | 部分缺失（UI 文档有、REST/CLI 无） |
| container（admin + recycle + hosts-preview） | 3 | 部分缺失（UI 文档有、REST/CLI 无） |
| digest | 3 | 部分缺失（文档良好、CLI 无就地声明） |

## 附录 B：审计方法学注记

- 端点提取：`grep app.(get|post|...)` 于 `*.routes.ts`，另手工补 `digest/routes.ts`、`agent/agent-avatar.ts`、`skill-deps.routes.ts`（`api.` 风格 + 泛型导致正则漏匹配）。`/v1/health`、swagger 为基础设施路由不计入。
- 同名路由文件按路径前缀归属域（`src/{feishu,dingtalk}/admin.routes.ts` 与 `src/admin/admin.routes.ts`；`binding.routes.ts` 同理），避免双计。
- 分域并行审计 + 主审抽查（13 项关键发现全部复核属实）；agent 中断（API 配额）后均恢复完成。
- 各发现行号以 2026-11-27 main（c5459199）为准。

## 附录 C：修复记录（2026-11-27，随本次订正提交）

**P0（错误/过时）**
- E1 `agent --tags` 幻影参数：CLI 与 agent.md 四处全部移除；同时补齐 `--mcp-server-ids` / `--http-tool-ids` / `--git-allowed-domains` / `--report-issue-enabled` / `--experience-library-enabled` / `--client-visible` 与 `agent list --missing-git-domains`。
- E3 feedback.md：示例改为 curl +「CLI 未封装」声明。
- E4 pref：CLI 渠道集合与 pref.md 三处补 `EMAIL`。
- E5 open：`EVENTS` 与 HELP 补 `digest.daily`；同时新增 `subscription test`、`calls list` 完整筛选、`open admin calls|call|stats|replay`。
- E6/smtp：settings CLI 新增 `test smtp`（6 个参数）；settings.md:32 命令行改为 `ldap|feishu|oss|cos|obs|jev|smtp`；文档同步 `menu-visibility` 命令。
- E2 session.md `git`→`isGit`；E7 runtime.md `page`→`current`（并补 `matchSnippets`）；E8 llm-call 起止倒置改「交换」；E9 scheduled-task.js 权限文案改 `scheduled-task:read`；E10/E11 inbox 偏好七字段 / 六类 kind / 13 种事件全集。
- E12 http-tool test 响应补 `displayName`；E13 budget 列表补 `targetDeleted`。

**P1（过时与高价值缺口）**
- O1 role.md 权限表补 15 个权限码；O2 llm-call scene 枚举补 5 个；O3 头像 URL 两种形态；O4 memory 排除补钉钉；O5 cron-preview 权限；O6 SKILL.md 声明补 online-devices（并新增 `runtime online-devices` 命令）。
- 新功能：新增 CLI 模块 `agent-report`（4 端点）、`approval-rule`（6 端点）、`digest`（3 端点）与对应 reference；browser-replay / container / readiness 新增 reference（REST 文档 + 不封装声明）。
- model：CLI 与文档补 `--model-type/--api-protocol/--effort/--client-impersonation/--max-request-body-bytes`、`list --model-type`、`ecp-availability` 命令。
- session：新增 `unarchive`；`create` 补 `--source/--target-device-id/--target-device-name`；`update` 补 `--agent-id/--memory-injection-disabled`；session.md 增加「未 CLI 封装的会话接口」清单。
- admin-session：`list --source`；admin-session.md 增加文件浏览 / 消息附件 6+1 端点声明。
- file：file.md 重写模块职责并新增「未 CLI 封装的文件能力」全量清单。
- git：CLI 新增 `my-defaults` / `admin-user-list` / `admin-user-delete` / `domains` / `default-*` 共 8 条命令；git.md 补端点与权限。
- 其他 CLI 补齐：`auth admin-login|update-profile|change-password`、`user list --auth-source|update --runtime-mode`、`role add-users|remove-users|grants`、`budget me`、`signal-watcher admin-get|admin-checks`、`mcp load-mode|load-mode-set|user-servers`、`skill bundle-get|bundle-import`、`skill-docs list-user|user-options|get-user|delete-user|deps-status|deps-install`、`command system`、`system-command role-options|list-personal 筛选`、`llm-call me-summary|me-trends|user-summary|user-trends`、`runtime online-devices`、`pref task-panel --group-aliases/--expected-version`、`scheduled-task update --once`。
- analytics.md 增加历史端点说明与 `excludeConnectivity` 参数；admin.md 增加「记忆管理」「容器管理（REST）」；auth.md 增加 admin-login / 自助资料改密 / ECP 双链路说明；skill-docs / command / user 文档同步新参数。

**P2**
- analytics 非 admin 4 端点：文档标注「历史接口 / CLI 不封装」；readiness 2 端点成文；SKILL.md 重复行删除、声明合并为统一「尚未覆盖」清单。
