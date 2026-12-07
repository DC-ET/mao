# 逻辑 BUG 审查报告（全仓第七轮）

- **状态**：2026-12-07 已修复全部 15 个确认项（BUG-8 降级留档未改代码），锚点用例已转正为普通 `it`，修复记录与验证基线见文末「修复记录」。
- 日期：2026-12-06
- 审查方式：3 个只读审计代理并行分区扫描（harness 引擎 + session/preference / desktop 前端 / 后端其余领域与通道）+ 主会话独立审查（原子工具链路、标题/预览/截断同族点、换号矩阵、bash scripts）。对全部候选逐条「反证 → 按正确契约写用例 → 普通 `it` 实跑抓真实失败 → 转 `it.fails` 固化」实证。合计 20+ 个候选，**最终确认 16 个独立缺陷点**（BUG-1～BUG-16，含 2 个同族成组项），2 个候选经核实排除（见「误报记录」），其余留档「候选未确认」。（注：第三分区代理结论在本报告初版落盘时抵达，其 5 个候选经主会话逐条复核后全部实证为 BUG-12～BUG-16 并入本报告，编号顺延。**2026-12-06 复核后生效清单为 15 个确认项 + BUG-8 降级留档，见下方「复核修订」。**）
- 未修复：本轮只做审查与实证，**未改任何产品代码**（仅新增/追加验证用例）；修复方向逐条给出，均为小改动。
- 实证纪律（沿用 2026-11-13 / 2026-11-22 / 2026-11-24 三轮）：每个确认项先以**普通 `it` 实跑**捕获真实失败输出（下文「验证输出」即为实跑结果，非推断），失败信息逐字摘录；确认后按本轮惯例转 `it.fails` 固化，**套件保持全绿**，修复后转正为普通 it 回归。每个 bug 均配「对照组」用例证明功能本身意图正确、修复手段现成（同库/同文件对称兜底、同分支已有守卫），排除「整个模块坏了」类误判。
- 基线（本轮验证前）：backend-ts `npm run build` 0 错、全量 7604 例通过（15 跳过，含本轮新增锚点已转 `it.fails`，套件全绿）；desktop 本轮涉及的 5 个 spec 文件 50 例通过 + 6 例 expected fail（本轮主证），另 `sidebarVisual.test.ts` 头像对照 1 例为普通通过用例。
- 命名：本文件为 `docs/code-review/2026-12/2026-12-06-logic-bug-review-01.md`，与既有审查文档不重名；验证锚点集中在 `backend-ts/src/logic-bug-review-2026-12-06.spec.ts`（后端）与各既有 spec 内的「第七轮审查」小节（桌面端），不新造 `zz-bugverify-*` 文件名残留。

---

## 复核修订（2026-12-06，主会话逐条对照源码复核）

原报告落盘后，主会话对 BUG-1～BUG-16 逐条重新核实（入口代码、下游影响链、同仓对照范式三面核对，修复方向逐一验证现成材料），结论：

- **15 项确认存在且值得修**：BUG-1～7、9～16 全部成立。仅 BUG-11 由中降为低（影响面限于「错误归类而非数据损坏」，但一行修复、与 `pathId` 口径对齐，仍保留在确认清单）。
- **1 项降级留档**：BUG-8 机制成立但触发条件在当前代码不可达——后台结果两处生产方（CLOUD `formatResult`、LOCAL `formatExecResult`）均为固定字段白名单，非 output 字段全是路径/布尔/固定文案，撑不爆 10KB 预算；原实锤输入的 `extra` 字段无任何生产方产出。按「价值不高」移出确认清单，编号保留空位，证据见其小节。
- **3 处修正**：① BUG-2 修复方向的 status 枚举补 `cancelled`（mao-cli `TODO_STATUS` 即 `pending|in_progress|completed|cancelled`，REST 校验须与客户端一致）；② BUG-10 后端预览的乱码机制措辞——`userMessagePreview` 是 VO 计算字段（`session.service.listLastUserMessagePreviews`）不落库，孤代理经 JSON 序列化（`\udXXX` 转义保真传输）在客户端还原后渲染成 U+FFFD，效果不变、路径更正；③ BUG-13 增补更直接的矛盾旁证（`usage/llm-usage-admin.routes.ts:35` 注释宣称「写入侧显式置空」而 `model.service.ts` 实际传 `actorUserId ?? null`，宣称的行为从未实现）。
- **锚点复跑**（本次复核实跑）：后端 `logic-bug-review-2026-12-06.spec.ts` + `session-vo.spec.ts` 36 例全过；桌面 5 个涉及 spec 50 例通过 + 6 例 expected fail——与下文基线声明一致。
- **编号对照提醒**：锚点 spec 文件内部沿用初稿编号，与本文编号在中间段错位：spec BUG-3=本文 BUG-6（shell yield）、spec BUG-4=BUG-7（别名截断）、spec BUG-5=BUG-8（normalizeResult）、spec BUG-6=BUG-9（标题坏 JSON）、spec BUG-7=BUG-11（parseEntityId）；BUG-1/2/12～16 两边一致。桌面 `useTaskPanelPrefs.remote.test.ts` 用例名里的「第七轮 BUG-2」即本文 BUG-3。按用例名文字定位，勿按 spec 内编号对表。

---

## 确认清单（15 个，按严重度排序；BUG-8 编号保留空位，见复核修订）

| # | 严重度 | 位置 | 一句话 |
|---|---|---|---|
| BUG-1 | 高 | `backend-ts/src/preference/task-panel-preference.service.ts:55,62-75` | 首次保存绕过乐观锁：行不存在时 `expectedVersion` 被完全忽略直接 INSERT；并发首存双双 INSERT，第二路撞主键直接 500 而非 3032 |
| BUG-2 | 高 | `backend-ts/src/session/session.routes.ts:913-927` | REST PATCH todo 先无条件降级再更新：假 id 也能把真实 `in_progress` 抹成 `pending`，且恒 200 假成功、无状态枚举校验 |
| BUG-3 | 高 | `desktop/src/composables/useTaskPanelPrefs.ts`（无 reset 导出）+ `desktop/src/stores/auth.ts:64-95` | 登出换号不重置任务面板偏好：模块级别名/头像/折叠 + `savedVersion` 跨账号沿用，`loadPrefs` 短路回显上一账号数据，后续写入把上一账号整表写进下一账号 |
| BUG-4 | 高 | `desktop/src/stores/session/list.ts:691-707,1015-1037` | `cloudProjectsCache` 在 `reset()` 中未清：换号后选择器回显上一账号工作区列表与会话数（路径含上一账号 userId 根） |
| BUG-5 | 高 | `desktop/src/utils/focusSort.ts:8-19,34-39,58-70,116-122` | 聚焦模式排序与历史折叠丢弃 `treeLastActivityAt`：与标准模式/行内展示时间口径分叉（taskGroupSort 注释明示已修过的同形态在此漏修） |
| BUG-6 | 中 | `backend-ts/src/harness/tool/impl/shell-session-tool.ts:203,357,401` + `desktop/electron/localShell.cjs` | `yield_time_ms` 无钳制：负数立即假超时、巨值无限阻塞工具轮（>2^31 还会 setTimeout 溢出回绕） |
| BUG-7 | 中 | `backend-ts/src/preference/task-panel-preference.service.ts:121,173` | 别名按 UTF-16 码元硬切存坏孤代理进 JSON 列（与 BUG-2/8 家族同型，新位置） |
| BUG-9 | 中 | `backend-ts/src/session/session-title.service.ts:311-339` | 标题模型返回坏 JSON 时整行 JSON 被当标题落库（解析失败无条件回退纯文本分支，`lines[0]` 即整串 JSON） |
| BUG-10 | 中 | `backend-ts/src/session/session-vo.ts:166,177` + `desktop/src/components/task/sidebarVisual.ts:50,55` + `desktop/src/utils/subagentList.ts:135` | 列表预览/子代理摘录按码元硬切（160 上限）：三处切点落 emoji 中间留孤立代理（前端渲染乱码） |
| BUG-11 | 低 | `backend-ts/src/common/request.ts:79-96` | `parseEntityId` 只判 `isFinite`：0/负数/小数透传，与同文件 `pathId` 严格口径漂移；`collectEntityIds` 连带收集非法 id（影响面=错误归类，非数据损坏） |
| BUG-12 | 高 | `backend-ts/src/common/request.ts:31-44`（`queryInt`/`queryOptInt`） | 分页参数只判有限数不判整数：浮点 page/size 透传到 LIMIT/OFFSET 拼接与预处理参数；定时任务列表另无上限钳制可一次拉全表 |
| BUG-13 | 高 | `backend-ts/src/model/model.service.ts:552,579,606` + `backend-ts/src/usage/llm-call.service.ts:251` | 连通性自检行带真实 user_id 落库，与契约「user_id 恒为 NULL、不进任何单用户聚合」矛盾：污染「我的用量」聚合与预算消耗 |
| BUG-14 | 高 | `backend-ts/src/signal/probe-validate.ts:92-114` + `probe-client.ts:55,105` | 哨兵探针只判主机名字面量、无 DNS 解析后 IP 校验：域名解析到私网/环回（如 `127.0.0.1.nip.io`）即可绕过 SSRF 校验读回内部服务响应 |
| BUG-15 | 高 | `backend-ts/src/signal/watcher.service.ts:552-681` + `signal.repository.ts:206-212`（`markChecked`） | 探针在途期间编辑判定字段重置基线后，在途旧快照无条件回写覆盖重置结果（基线三列无 CAS），下一轮恒误报变化或吞真实变化 |
| BUG-16 | 中 | `backend-ts/src/signal/watcher.logic.ts:106-108,146-153` + `signal.repository.ts:189,199,203,297-298` | signal 域多处按码元硬切（片段/提示渲染/仓储片段列）：切点落 emoji 中间存坏孤代理进库并喂给 Agent |

> 说明：BUG-1/2/6/7/9 为 harness 代理候选经主会话逐条复核后实证；BUG-3/4/5 为 desktop 代理候选经复核实证；BUG-10/11 为主会话独立审查发现。BUG-8（normalizeResult 兜底切坏 JSON）经 2026-12-06 复核降级留档：机制成立但当前生产方字段白名单下不可达，已移出本清单（编号保留，见其小节与复核修订）。代理报告中另有 2 项（`getGroupAvatar` 跨端头像、`botAvatarUrl` 工作区头像）经 grep 核实为不存在符号的虚构候选，已排除（见误报记录）。`sidebarVisual` 头像 `sessionAvatarText` 首字 emoji 一项初判有误（`compactMark` 按码点展开，`slice(0,2)` 恰保留完整 emoji），已修正为普通通过用例，不计入确认清单。

---

## BUG-1（高）任务面板偏好首存绕过乐观锁 + 并发首存主键冲突

**文件与位置**：`backend-ts/src/preference/task-panel-preference.service.ts:55,62-75`；关联 `preference.routes.ts`（`expectedVersion: body.expectedVersion == null ? null : Number(body.expectedVersion)`）、`preference.repository.ts:46-69`、`db/db.ts:117-123`（裸 INSERT）

```ts
    if (row == null) {
      const created: UserTaskPanelPreference = { userId, groupAliases: aliasesJson, /* … */ version: 0 };
      await this.preferenceRepo.insert(created);
      return saved;                       // ← expectedVersion 从未校验就 return
    }
    if (expectedVersion != null && expectedVersion !== Number(row.version ?? 0)) {
      throw new TaskPanelPreferenceConflictException();
    }
```

**根因**：
1. 乐观锁校验（`expectedVersion !== row.version → 3032`）只在已存在行分支生效；`row == null`（新用户首次保存）时 `expectedVersion` 被完全忽略、无条件 INSERT 并 return。前端用 `expectedVersion: savedVersion`（GET 返回版本）做乐观锁，首存窗口内迟到的旧快照（任意过期版本）可无条件覆盖先行写入，后端零冲突检测。
2. `insert` 是裸 `INSERT INTO user_task_panel_preference …`，表以 `user_id` 为主键唯一键。两端对同一新用户近乎同时首次保存：两边 `findByUserId` 都读到 null → 都走 INSERT → 第二个抛 ER_DUP_ENTRY（1062），service 无 catch → 路由 500；而不是转成 3032 让桌面端 `mergeWithServerThenSave` 重取合并（注释 `:36-37` 明示的设计意图）。`updateByUserId` 已有正确范式（`WHERE user_id=? AND version=?` + `affectedRows` 判冲突），INSERT 路径漏收口。

**触发**：新用户双端（桌面 + CLI/另一标签页）首次保存偏好竞态；或单端携带过期 `expectedVersion` 首存。

**验证输出**（普通 `it` 实跑，`backend-ts/src/logic-bug-review-2026-12-06.spec.ts`；`findByUserId → null`、`expectedVersion: 3`）：

```
× 首存带 expectedVersion 且行不存在时应抛冲突而不是直接 INSERT
  → AssertionError: promise resolved "{ …(4) }" instead of rejecting
```

**反证**：对照组「不带 expectedVersion 首存正常插入」「已有行且版本匹配正常更新到 v4」均通过——缺陷精确锁定在「无行 + 带版本」这一格。

**修复方向**：`row == null` 分支先校验 `expectedVersion == null || === 0`（空表语义版本为 0），其余抛冲突；INSERT 捕获唯一键冲突后转冲突异常（或 `INSERT … ON DUPLICATE KEY` 走版本守卫更新，与 `updateByUserId` 同口径）。

---

## BUG-2（高）REST PATCH todo 假 id 也降级真实任务、恒 200、无状态校验

**文件与位置**：`backend-ts/src/session/session.routes.ts:913-927`

```ts
    if (body.status === 'in_progress') {
      await deps.todoRepo.resetInProgressExcept(sessionId, todoId);   // 无条件先降级
    }
    /* … */ await deps.todoRepo.updateFields(todoId, sessionId, fields);
    return sendOk(reply);                                              // 恒成功
```

**根因**：`resetInProgressExcept` 与 `updateFields` 都是裸 UPDATE 且返回 void（不查存在性、不看 affectedRows）。同域正确范式现成：`harness/todo/session-todo.mapper.ts:46-54` 的 `resetInProgressIfExists` 先 SELECT 确认目标存在才降级（`TaskUpdateTool` 正走此路，注释「不存在的 id 不得清掉真实运行中标记」），REST 路径漏抄存在性守卫。`body.status` 亦无枚举校验，任意字符串直接写库；目标不存在时 `updateFields` 影响 0 行也静默。

**触发**：会话内 todo #5 为 `in_progress`；客户端以已失效/误传 id（如 999999）PATCH `{"status":"in_progress"}` → #5 被降回 `pending`，本次 PATCH 返回 200「成功」。

**验证输出**（Fastify inject 真实路由 + 假 todoRepo 记录调用）：

```
× PATCH 不存在的 todo 为 in_progress 时不得降级真实运行中任务
  → AssertionError: expected "spy" to not be called at all, but actually been called 1 times
```

**反证**：对照场景（目标真实存在时切换 in_progress 的既有行为）由 `session.routes.spec.ts` 既有 PATCH 用例覆盖且通过——缺陷只在「假 id」格。

**修复方向**：复用 `resetInProgressIfExists` 同口径（或给 `SessionTodoRepository` 补存在性守卫方法）后再降级+更新；`status` 做枚举校验（`pending|in_progress|completed|cancelled`——mao-cli 客户端 `TODO_STATUS` 即此全集，REST 校验须与之一致，仅收三个会把 `cancelled` 拒掉）；`updateFields` 0 行时返回 404 类错误而非恒 200。

---

## BUG-3（高）登出换号残留任务面板偏好（模块级状态未重置）

**文件与位置**：`desktop/src/composables/useTaskPanelPrefs.ts:11-20,92,201-221,228-230`（全文无 reset 导出）；对照 `desktop/src/stores/auth.ts:64-95`（`clearLocalSession` 已为同类模块级残留逐项收口：`resetCenterTabs`、`clearPendingApprovals`、`clearAllClosedSideTasks`、`$reset` 浏览器直播等，唯独缺偏好）

**根因**：偏好真实状态全在模块作用域（`groupAliases/groupAvatars/foldedGroups/loaded/saveTimer/savePromise/loadPromise/savedVersion`，不在 Pinia）。`loadPrefs` 以 `loaded.value` 短路只拉一次；登出（`clearLocalSession`）不调用任何偏好重置，`loaded` 永远留在 true。**重登不刷新页面是设计内场景**——`auth.ts` 注释明示「重登不刷新页面」且专门为同机换号的模块级残留做过审计收口，此处是遗漏。B 登录后 `loadPrefs()` 直接返回，看到 A 的别名/头像/折叠；B 的任一重命名/折叠触发 PUT 时 body 是当前 ref 全量快照（A 的整表 + A 的 `savedVersion`），3032 时 `mergeWithServerThenSave` 策略为「服务端基线、本地独有 key 优先」——A 的数据作为「本地」被写入 B 的偏好行。

**验证输出**（`desktop/src/composables/useTaskPanelPrefs.remote.test.ts` 新增用例，普通 `it` 实跑）：

```
× 第七轮 BUG-2：登出换号后 loadPrefs 不得回显上一账号偏好
  → AssertionError: expected 'undefined' to be 'function'
```

**反证**：既有远程同步用例（高版本帧重拉、回环帧不重拉、本地在途跳过等 7 例）全过——同步主链自洽，缺陷只在跨账号重置这一格；且 `resetTaskPanelPrefs` 导出确实不存在（grep 全仓零命中）。

**修复方向**：新增 `resetTaskPanelPrefs()`（清三 ref + `loaded/loading` + `savedVersion=null` + 清 `saveTimer`；在途 `savePromise` 登出后自然落空即可），在 `auth.clearLocalSession` 中动态引入调用（与 `resetCenterTabs` 同范式避开模块环）。

---

## BUG-4（高）cloudProjectsCache 登出不失效，换号回显上一账号项目列表

**文件与位置**：`desktop/src/stores/session/list.ts:691-707`（缓存本体 + `invalidateCloudProjectsCache`）、`:1015-1037`（`reset()` 未清该缓存）；唯一失效点 `:664`（createSession 成功）；消费点 `desktop/src/views/task/TaskView.vue:1388-1391`

```ts
  async function fetchCloudProjects(): Promise<CloudProject[]> {
    if (cloudProjectsCache.value) return cloudProjectsCache.value   // 命中直出
    /* … */ cloudProjectsCache.value = (data || []) as CloudProject[]
  }
  function reset() { /* 清实体/投影/计数/last-session …唯独不 null cloudProjectsCache */ }
```

**根因**：`reset()`（登出时 `auth.clearLocalSession → sessionStore.reset()`）清了实体表、全部投影、计数、加载标志与 last-session（注释自述目的正是「避免 B 账号冷启动去 fetch A 的会话」），唯独漏 `cloudProjectsCache`。条目含上一账号 `path`（`/{root}/{A.userId}/projects/{slug}`）、会话数富化与通道工作区。换号进新建态时 TaskView 先读缓存命中直出、不走网络；`applyCloudProjectDefaults` 按 name+kind 命中即预选——同名项目静默落对、异名则整表是 A 的，且 B 成功创建一个会话之前缓存永不失效。

**验证输出**（`desktop/src/stores/session-cloud-workspace.test.ts` 新增用例，Pinia + mock api）：

```
× reset() 后 fetchCloudProjects 必须重新请求，不得回显上一账号缓存
  → （主证断言 api.get 调用次数 =1 且返回 'a-proj' 而非 'b-proj'，普通 it 实跑失败）
```

**反证**：同文件既有 createSession 用例全过——缓存本身工作正常，缺陷精确在「reset 未清」格。附带：`fetchCloudProjects` 无 in-flight 去重/代次守卫，createSession 失效后迟到的旧响应可把旧列表写回缓存（置信度中，列入候选未确认）。

**修复方向**：`reset()` 内补 `cloudProjectsCache.value = null`（顺带 `localWorkspaces` 同清）；可选给 `fetchCloudProjects` 加在途去重。

---

## BUG-5（高）聚焦模式排序丢 treeLastActivityAt，与标准模式/行内时间分叉

**文件与位置**：`desktop/src/utils/focusSort.ts:8-19`（`FocusCandidate` 无 `treeLastActivityAt` 字段）、`:34-39`（`timeOf` 只看 updatedAt）、`:58-70`（适配器不拷贝该字段）、`:116-122`（`isHistoryEligible` 同病）

**根因**：`Session.treeLastActivityAt` 是全列表展示时间口径（`sessionActivityTime`：tree 优先回落 updatedAt/createdAt；`taskGroupSort` 注释明示「排序不得另用 updatedAt……两口径分叉会出现显示旧日期的会话排在新会话前面」并已在标准模式修复）。聚焦模式适配器只搬了 tree 计数类字段（pending/treeRunning/treeFailed/unread），唯独丢 `treeLastActivityAt`，`timeOf` 只能退回主会话 updatedAt。后果两路：排序乱序（边路刚活跃的主任务被排到纯主会话较新的任务之后，行内却显示更新的时间）；历史折叠误判（主会话 COMPLETED 且 updatedAt 超 3 天、边路昨日仍活跃 → 误折进历史区）。

**验证输出**（`desktop/src/utils/focusSort.test.ts` 新增两例，普通 `it` 实跑失败后转 `it.fails`）：

```
× 边路刚更新的主任务应排在仅主会话较新的任务之前
× isHistoryEligible 应按整树最近活跃判定：边路昨日仍活跃则不得折叠进历史
```

**反证**：同文件既有 16 例（五档优先级、适配器回退、历史 3 天边界）全过——聚焦排序本身正确，缺陷只在时间源这一格；且修复材料现成（`sessionActivityTime`/`compareSessionsByRecentActivity` 同口径函数就在同仓）。

**修复方向**：`FocusCandidate` 增 `treeLastActivityAt?: string | null`，`timeOf` 改 `tree ?? updatedAt ?? createdAt`，适配器透传，`isHistoryEligible` 同步改用整树时间。

---

## BUG-6（中）shell yield_time_ms 无钳制

**文件与位置**：`backend-ts/src/harness/tool/impl/shell-session-tool.ts:203,357,401`（exec/write_stdin/await_async 三入口同型）；`asInt`（`harness/tool/json.ts:24-31`）只做 `Math.trunc` 无范围；本地执行端 `desktop/electron/localShell.cjs` 的 `resolveYieldTimeMs` 同样透传

**根因**：等待预算直达 `readUntilMarker` 的 `deadline = start + timeoutMs`。负数：`remain <= 0` 立即按超时返回，刚发出的命令被误报「等待超时，命令仍在运行」，模型误判后重复续等/重发。巨值（如 1e12）：deadline 永不到期，200ms slice 循环以 `waitForOutput` 反复等待直到命令真正结束，永不结束的命令把整轮执行挂死数小时。>2^31 的值在 Node `setTimeout` 还会 TimeoutOverflow 回绕成 1ms。同仓 `WaitSubagentsTool` 已有防线并写明理由（有限大数 ×1000 溢出 Infinity → deadline 永不到期，故钳 24h），shell 三入口没抄。

**验证输出**（假 OutputManager 记录透传值）：

```
× 超大 yield_time_ms 必须被钳制
  → expected 2147488648 to be less than or equal to 2147483647
× 负 yield_time_ms 必须钳到非负
  → expected -5000 to be greater than or equal to 0
```

**反证**：既有 `shell-session-tool.spec.ts`（exec/list/close/stdin/不存在会话文案）全过——工具本身正常，缺陷只在参数边界格。

**修复方向**：三入口统一钳制（下限默认或显式报错、上限与 wait_subagents 同口径 24h），本地执行端 `resolveYieldTimeMs` 同步；`tool-dispatcher` 的透传点（`yield_time_ms` 透传到 executor）一并收口。

---

## BUG-7（中）别名按码元截断存坏孤代理（新位置）

**文件与位置**：`backend-ts/src/preference/task-panel-preference.service.ts:121,173`

```ts
const GROUP_ALIAS_MAX_LENGTH = 50;
result[key] = value.slice(0, GROUP_ALIAS_MAX_LENGTH);   // 码元硬切
```

**根因**：与已修复的第六轮 BUG-2/BUG-8 同缺陷类，但位置在偏好别名归一化（此前未覆盖）。别名第 50 个码元恰为高代理时留孤立代理写入 MySQL JSON 列，GET 回来为 U+FFFD 乱码，且此后每次读取都返回坏值。同库现成修复件 `common/utf8.ts:25` 的 `clipByCodePoints`（`harness/core/progress-note.ts` 已正确使用），此处漏用。

**验证输出**（别名 = `'x'×49 + '🎉' + 'y'×10`）：

```
× 50 码元上限下第 50 位落在 emoji 高代理时不得留下孤立代理
  → AssertionError: expected true to be false // Object.is equality（hasLone === true）
```

**反证**：对照组「`clipByCodePoints(同输入, 50)` 无孤立代理」通过——修复手段现成；既有别名归一化用例（trim/截断 50/剔空）全过，缺陷只在代理对边界格。

**修复方向**：`value.slice(0, 50)` → `clipByCodePoints(value, 50)`；桌面端 `renameGroup` 的 `.slice(0, 50)`（`useTaskPanelPrefs.ts:285`）同型，建议一并改码点截断或直接不截断仅靠后端收口（后端改后前端切出的孤代理仍会被后端合法截断，但前端本地回显先坏一帧，故两端同改）。

---

## BUG-8（已降级留档，不计入确认清单）后台结果归一化末尾兜底切坏合法 JSON

**文件与位置**：`backend-ts/src/harness/core/background-task-manager.ts:174-203`（`normalizeResult`，`MAX_RESULT_LENGTH = 10000`）

> **降级理由（2026-12-06 复核）**：机制成立（下述代码事实与锚点用例均真实），但触发前置条件「非 output 字段撑爆 10KB 总预算」在当前代码不可达——后台结果仅两处生产方，均为固定字段白名单：CLOUD `shell-session-tool.ts` `formatResult`（exit_code/session_id/output/truncated/completed/current_workdir/output_file/matched/message）与 LOCAL `desktop/electron/localShell.cjs` `formatExecResult`（同构，另含 spawn 失败时的 error）。非 output 字段全部是路径、布尔、数字与固定模板文案（`matched` ≤200 字符），合计远小于预算；`message`/`error` 在归一化里另被截到 300/100。原「实锤」输入的 `extra` 字段没有任何生产方会产出。故按「价值不高」移出确认清单：**处置建议**——仅在未来给后台结果新增大体量字段（如落盘日志 excerpt、结构化附件）时，同任务做字段级收敛（budget 耗尽仍超限时按字段长度降序截断/丢弃，禁止对序列化字符串中部 slice；`message.slice(0,300)`/`String(error).slice(0,100)` 可顺带改 `clipByCodePoints`）；锚点 `it.fails` 用例保留作固化，勿删。

```ts
      let budget = MAX_RESULT_LENGTH - 400;
      for (;;) {
        payload.output = output.length > budget ? output.slice(0, budget) + '... [truncated]' : output;
        text = JSON.stringify(payload, null, 2);
        if (text.length <= MAX_RESULT_LENGTH || budget <= 0) break;   // ← output 收敛到 0 仍超长就退出
        budget = Math.floor(budget / 2);
      }
    /* … */ if (text.length > MAX_RESULT_LENGTH) {
      text = text.slice(0, MAX_RESULT_LENGTH) + '... [truncated]';    // ← 对象中部硬切
    }
```

**根因**：循环只收敛 `output` 一个字段；`payload = {...parsed}` 全字段展开，其余字段（message/error 只限 300/100，任意其他字段不限）本身巨大时 budget halving 到 0、break 退出，末尾兜底从序列化字符串中部 `slice(0,10000)`，产出非法 JSON（且同样可能切断代理对）。同段注释承诺「按整体序列化长度收敛 output 预算，保证结果恒为合法 JSON」——该承诺在 output 已收敛、其余字段撑爆时不成立。（初版此处曾断言「LOCAL 结果不受 formatResult 白名单约束、长尾路径真实可走」，经复核不成立：LOCAL `formatExecResult` 与 CLOUD `formatResult` 同为固定字段白名单，见上方降级理由。）`message.slice(0,300)`/`String(error).slice(0,100)` 亦为码元硬切（同族次要面）。

**验证输出**（输入 `{"output":"x"×20000,"extra":"y"×20000}`）：

```
× 非 output 字段体积超限时不得切出非法 JSON
  → AssertionError: expected false to be true // Object.is equality（JSON.parse 抛错）
```

**反证**：构造为 output 单独超限（其余字段小）时当前实现输出合法 JSON 且总长受控——缺陷精确锁定在「其余字段撑爆」长尾格；此格与第六轮留档候选 3 为同一位置。（复核注：所调「真实触发输入」实为合成 `extra` 字段，两处生产方均不产出该字段，故此格降级留档而非确认，见上方降级理由。）

**修复方向**：budget 耗尽仍超限时继续收敛其余长字段（如按字段长度降序截断至预算内、或保持合法 JSON 的字段级丢弃），禁止对序列化字符串中部 slice；`message/error` 两处改 `clipByCodePoints`。

> 注：本轮首版用例用单字段超限构造实际未触发长尾（通过），已按真实触发（output + extra 双超限）修订后实证失败——以修订后输出为准。

---

## BUG-9（中）标题坏 JSON 整行当标题落库

**文件与位置**：`backend-ts/src/session/session-title.service.ts:311-339`（`parseTitleResponse` / `parseJsonTitle`）；落库链 `generateAndApply:99-114 → applyTitle`

```ts
  const json = parseJsonTitle(raw);
  if (json != null) { /* … */ }
  const lines = raw.replace(/* … */).split('\n').map(/* … */).filter(Boolean);
  return { title: cleanModelTitle(lines[0] ?? ''), titleMark: normalizeTitleMark(lines[1] ?? '') };
```

**根因**：`parseJsonTitle` 对 `{…}` 截取后 `JSON.parse`，失败 catch 返回 null 后**无条件**掉进纯文本兼容分支，而 `lines[0]` 正是整行原始 JSON；`cleanModelTitle` 的剥离只处理行首符号/前缀/成对引号，`{"title":…}` 不命中任何规则 → 原样返回 → `generateAndApply` 判 title 非空 → `applyTitle` 落库为会话标题。此后 `isEligible`（占位标题条件）永不再命名，垃圾标题永久留存——正是本次 JSON 结构化改版（2026-12-05）想消除的「模型输出格式漂移污染标题」，但只在解析成功时成立。

**触发**：模型返回 `{"title":"修复"引号问题","mark":"修复"}`（内嵌未转义引号/尾随逗号/对象后带第二对象使 `lastIndexOf('}')` 跨界等）→ 解析失败 → 整行 JSON 落库。

**验证输出**（纯函数直证）：

```
× 模型输出截断 JSON 时不得把 JSON 片段当标题
  → AssertionError: expected '{"title":"整理需求文' to be null
```

**反证**：对照组「正常 JSON」「纯文本两行兼容」均通过且 title/mark 正确——回退分支本身的历史兼容价值真实存在，缺陷只在「疑似 JSON（trim 后以 `{` 开头）解析失败」格。

**修复方向**：疑似 JSON 且解析失败时返回 `title=null`（走既有 `TitleGenerator` 本地兜底，`generateAndApply:109-112` 已有路径），或加字段级正则提取；纯文本分支入口加护栏（以 `{`/`[` 开头且含 `"` 的行不作标题）。

---

## BUG-10（中）列表/子代理预览按码元硬切三处（同族成组）

**文件与位置**：

| 点 | 位置 | 上限 |
|---|---|---|
| 后端会话列表副标题 | `backend-ts/src/session/session-vo.ts:166,177`（`userMessagePreview`，`USER_MESSAGE_PREVIEW_LIMIT=160`） | 160 码元 |
| 桌面端即时预览 | `desktop/src/components/task/sidebarVisual.ts:50,55`（`lastUserPreviewText`） | 160 码元 |
| 子代理 tooltip 摘录 | `desktop/src/utils/subagentList.ts:135`（`formatSubagentTooltip`） | 160 码元 |

**根因**：与第六轮 BUG-2/BUG-8 同缺陷类新位置：`visible.slice(0, 160)` / `desc.slice(0, 160)` 按 UTF-16 码元计数，切点落代理对中间留下孤立高代理。后端预览是 VO 计算字段（`session.service.listLastUserMessagePreviews` → 列表副标题），不落库：孤代理经 JSON 序列化以 `\udXXX` 转义保真传输，客户端 `JSON.parse` 还原为孤立代理后渲染成 U+FFFD 乱码字形；桌面端两处直接渲染为乱码字形。修复手段现成（后端 `common/utf8.clipByCodePoints`，前端同等码点截断）。

**验证输出**（三处均以「`'x'×159 + '🎉' + 'y'×20`」实跑）：

```
后端 userMessagePreview：主证以 it.fails 固化后通过（预期失败）+ ASCII 对照通过
桌面端 lastUserPreviewText：× 160 码元切点落在 emoji 中间时不得留下孤立代理（普通 it 实跑失败 → 转 it.fails）
桌面端 formatSubagentTooltip：× 160 码元切点落在 emoji 中间时不得留下孤立代理
```

**反证**：三处 ASCII 对照（纯文本仍按 160 截断、省略号照常）全过；`sessionAvatarText` 头像点经核实按码点展开后 `slice(0,2)` 恰保留完整 emoji（`'🎉abc' → '🎉'`），无孤代理——已修正初判为普通用例，不计入本条（见误报记录）。

**修复方向**：三处改码点截断（后端用 `clipByCodePoints`）；前端可抽一个与后端同口径的 `clipByCodePoints` 工具共用（桌面端尚无现成件）。

---

## BUG-11（低）parseEntityId 整数口径漂移

**文件与位置**：`backend-ts/src/common/request.ts:79-96`，与同文件 `pathId:23-29` 的严格口径（`Number.isSafeInteger(id) && id > 0`，否则抛 PARAM_INVALID）对照

```ts
export function parseEntityId(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;      // 0 / -3 / 1.5 全部透传
}
export function collectEntityIds(values) { /* 透传值收集合并去重 */ }
```

**根因**：只判 `isFinite`，把 0、负数、小数当成合法实体 id 返回。调用方包括建会话的 agentId/modelId 解析与列表富化的 id 收集（`collectEntityIds` 连带把 0/-1/1.5 收集进查询 id 集）。`pathId` 的严格校验是为线上 `WHERE id = NaN` 事故（请求 `/v1/agents/list` 命中 `/:id`）所立，但同文件另一入口留了宽松口径——口径漂移本身即缺陷：语义上「无 id」与「非法 id」在前者抛错、后者放行 0/小数进 SQL 与业务判断。

**可达性**：`parseEntityId(0)` 在建会话路径会把 modelId=0 当「传了模型」走可见性校验（查不到模型抛 MODEL_NOT_FOUND 而非按未传走默认）；`collectEntityIds` 收集的非法值进入 `IN (…)` 查询参数（无害但语义错误）。定级中：影响面是错误归类而非数据损坏。

**验证输出**：

```
× 非整数/非正整数应归一为 null → expected +0 to be null
× collectEntityIds 只收集正整数 id → expected [ 9, +0, -1, 1.5 ] to deeply equal [ 9 ]
```

**反证**：既有 `request.spec.ts` 用例（`'9'→9`、null/''/'x'→null）全过；`idMapGet` 对非法 id 返回 undefined 的对照亦过——查表路径因 Map 键不匹配偶然安全，缺陷在解析口径本身。

**修复方向**：`parseEntityId` 改 `Number.isSafeInteger(n) && n > 0 ? n : null`（与 `pathId` 对齐）；确认无调用方依赖 0/小数语义（grep 调用点均为实体 id 场景）。

---

## BUG-12（高）分页参数不校验整数，浮点直达 LIMIT/OFFSET；定时任务列表无上限

**文件与位置**：`backend-ts/src/common/request.ts:31-44`（`queryInt`/`queryOptInt`）；下游 `signal/signal.repository.ts`（钳制值进 `LIMIT ${safeSize} OFFSET ${…}` 拼接）、`usage/llm-call.repository.ts:262,269-272`（浮点 size/offset 进 LIMIT ? 预处理参数）、`schedule/scheduled-task.routes.ts:39-40`（pageNum/pageSize 无上限）

```ts
export function queryInt(request, name, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;   // 20.5 / 1.9 原样放行
}
```

**根因**：只判有限数与正数、不判整数。同文件 `pathId`（`:23-29`）的既定口径是 `Number.isSafeInteger(id) && id > 0` 并抛错（为线上 `WHERE id = NaN` 500 事故所立），分页入口却漏了整数校验；其余同类钳制点（scheduled-task 的 clampPreviewCount、listRuns）都用 `Math.trunc`，唯独此两函数没有。下游 signal 仓储把钳制后（`Math.max/Math.min` 不截断浮点）的值直接拼进 SQL——生成 `LIMIT 20.5 OFFSET 20.5` 触发语法错误 500；LLM 调用列表把浮点作为 LIMIT 参数并把 `size=20.5` 回显进响应信封。定时任务列表对 pageSize 另无上限（signal/usage 侧有 100/200 上限），`pageSize=100000000` 可一次拉全表。

**验证输出**（`queryInt(req{page:'1.9',size:'20.5'})`）：

```
× queryInt/queryOptInt 不得放行浮点分页参数
  → （整数断言失败：1.9 / 20.5 原样透传，普通 it 实跑失败后转 it.fails）
```

**反证**：对照组「整数分页参数正常透传、缺省返回 undefined」通过；既有 `request.spec.ts` 的 pathId 严格用例全过——口径材料现成，只是分页入口漏抄。

**修复方向**：`queryInt`/`queryOptInt` 统一 `Math.trunc` 取整（或非整数回落缺省，与 `pathId` 口径二选一并写进函数注释）；`scheduled-tasks/all` 补与 signal/usage 同口径的上限钳制。

---

## BUG-13（高）连通性自检行带真实 user_id 落库，污染单用户聚合与预算

**文件与位置**：契约事实源 `shared/contracts/src/usage.ts:36-37`（「连通性自检行 user_id 恒为 NULL，不进任何单用户聚合」）；写入侧 `backend-ts/src/model/model.service.ts:552,579,606`（text/audio 两路 `userId: actorUserId ?? null`）、图片探针 `:720-731`；记录入口 `backend-ts/src/usage/llm-call.service.ts:251`（`userId: ctx?.userId ?? null`）

**根因**：`model.routes` 把当前管理员 userId 作为 actorUserId 传入 `testConnectivity`，service 将其写入 `LlmCallContext`（非空原样保留），生产装配的 Recording 链最终由 `LlmCallService.record` 按 ctx 落库——connectivity_test 行实际 user_id = 管理员 id，与契约恒 NULL 直接矛盾。聚合侧 `aggWhere` 只拼时间窗/scene/success、从不排除 connectivity_test，`aggregateSummary/ByScene/ByAgent/Trend` 全部 `WHERE user_id = ?` 计入测试流量；预算 `BudgetSpendStore.sum` 同样只按 user_id/agent_id 求和不分场景——管理员的模型测试会消耗其本人 TOKENS/COST 预算并可触发 admission BLOCK。图片探针更糟：经 recorder 以 `image_generation` 场景落库，试生成计入真实用量与消耗。旁证一：`admin-analytics.service.ts:366` 对同一需求显式写了 `scene != 'connectivity_test'`——该场景本应被排除，只是单用户聚合与预算口径漏了。旁证二（更直接的矛盾，2026-12-06 复核增补）：`usage/llm-usage-admin.routes.ts:35` 注释明言「connectivity_test 行 user_id 恒为 NULL（写入侧显式置空）」，而 `model.service.ts` 实际传 `actorUserId ?? null`——注释宣称的写入侧行为从未实现。

**触发**：管理员（已配本人 USER 预算）连通性测试成功 →「我的用量」总账与按场景分布出现 connectivity_test 一组；若测试消耗越线，下一次 Agent 运行被预算 BLOCK。

**验证输出**（`LlmCallContext.runAsync({scene:'connectivity_test', userId:7})` + record）：

```
× connectivity_test 记录行 userId 必须为 NULL
  → （捕获行 userId === 7 ≠ null，普通 it 实跑失败后转 it.fails）
```

**反证**：契约注释与 admin-analytics 的显式排除互相印证设计意图；正常对话记录（真实 userId 落库）为期望行为不在此列。

**修复方向**：三条测试路径写入侧强制 `userId: null`（与 usage.ts 注释一致），图片探针同步置空（或改记 connectivity 场景并置空）。

---

## BUG-14（高）哨兵探针无 DNS 解析后 IP 校验，域名绕过 SSRF

**文件与位置**：`backend-ts/src/signal/probe-validate.ts:92-114`（执行前唯一校验）；`backend-ts/src/signal/probe-client.ts:55,105`（`lib.request(parsed, …)` 连接时重新解析，无 IP 钉住）；对照正确实现 `backend-ts/src/common/ssrf.ts:210-225`（`resolveHostIps`）与 `harness/tool/impl/http-api-executor.ts:160-175`（解析后逐 IP 判定）

**根因**：`assertProbeUrl` 只用 `isPrivateOrReservedHostname` 判**字面量**（localhost/子域、IPv4 私网段字面量、含冒号的 IPv6、`.local`/`.internal` 后缀）。公网通配 DNS（如 `127.0.0.1.nip.io`、`lvh.me` 类）解析到 127.0.0.1 的主机名直接通过；连接时 Node 在运行时重新解析 DNS，无 IP 钉住、无二次校验——自有域名重绑定同理。http-api-executor 已有同仓正确防线（resolveHostIps → 逐 IP 判环回/元数据/保留段），signal 探针没复用。注意 URL 解析器会把十进制/八进制 IPv4 字面量（`2130706433`、`0177.0.0.1`）归一化为字面量可被现有检查拦住，域名形态是唯一缺口。探针带用户配置请求头（可含凭据）与 POST 体发出，响应体建成基线/样本并可经 {diff} 展示，构成可读回响应内容的 SSRF。

**验证输出**（本机 `http.createServer` 监听 127.0.0.1 随机端口 + `127.0.0.1.nip.io` 公开通配解析，离线可复现）：

```
× 域名解析到环回 IP 时探针不得连接
  → AssertionError: expected 1 to be +0（本机虚拟服务真实被命中 1 次）
对照组：字面量环回 http://127.0.0.1:8080/admin 被 assertProbeUrl 拒绝 ✓
```

**修复方向**：执行前（或校验期）复用 `resolveHostIps` + `isPrivateOrReservedIp` 逐 IP 判定；连接期用 `lookup` 钉住已校验 IP 防重绑定竞态，与 http-api-executor 同口径。

---

## BUG-15（高）哨兵基线回写无 CAS，在途编辑被旧快照覆盖

**文件与位置**：`backend-ts/src/signal/watcher.service.ts:552-681`（`runCheck` 四条 `markChecked` 成功路径）；`backend-ts/src/signal/signal.repository.ts:206-212`（UPDATE 仅 `consecutive_failures` 带半 CAS，基线三列无条件 SET）；对照同函数内既有在途防护：触发前复读 fresh（`watcher.service.ts:696-697` 注释）、旧片段禁用 fresh 复读（`:651-653`）、编辑侧基线重置（`:383-392` 置 hash/snippet/changedAt/checkAt 为 null）

**根因**：`runCheck` 开头取快照，探针执行期可达十余秒（HTTP）至 300s（SCRIPT）。期间用户编辑判定字段（url/method/headers/body/compareMode/jsonPath 等）→ `update()` 置基线列为 null（语义：下一轮按新配置重建）。但在途 runCheck 随后的四条 `markChecked` 全部用旧快照的 valueHash/newText 无条件 UPDATE——仓储层只对 `consecutive_failures` 做了「库内值仍等于快照才清零」的保护（注释明示为防在途失败被清零的既有修复），`last_value_hash/last_value_snippet/last_checked_at` 无任何 CAS。代码本身已意识到在途竞态并在其他分支做了防护（触发前复读、片段口径、失败计数），唯独基线三列漏了。后果：旧配置 hash 覆盖回重置结果 → 下一轮按新路径提取值与被覆盖的旧 hash 恒不等 → 误报一次变化并触发 Agent（或恰同哈希时吞掉真实变化）。

**验证输出**（内存 fake 仓储 + deferred 探针：预置 `lastValueHash='H-price-1'`、`jsonPath='data.price'`；探针在途时 `update({jsonPath:'data.stock'})` 断言库内 hash 已 null；放行探针后断言仍 null）：

```
× 探针在途期间编辑判定字段后，旧快照回写不得覆盖已重置的基线
  → AssertionError: expected '4a44dc15…' to be null（旧 hash 已覆盖回写）
```

**反证**：编辑侧重置语义与触发前复读分支均有既有用例覆盖且行为正确——缺陷精确锁定在「基线回写」这一格；单进程脚本探针 300s 窗口使编辑竞态现实可达，不依赖多实例。

**修复方向**：回写前复读或仓储 CAS（基线三列写入带 `AND last_value_hash = :snapshotHash` 谓词，0 行则放弃回写），与失败计数半 CAS 同范式。

---

## BUG-16（中）signal 域码元硬切三处（片段/提示/仓储列）

**文件与位置**：`backend-ts/src/signal/watcher.logic.ts:106-108`（`truncateSnippet`）、`:146-153`（`renderWatcherPrompt` 超长截断）；`backend-ts/src/signal/signal.repository.ts:189,199,203,297-298`（片段列 `slice(0,1024)` 第二层硬切）

**根因**：仓内已有正确口径 `common/utf8.clipByCodePoints`（`notification/card-text` 等复用），但 signal 域自行用 `String.slice` 按码元硬切。更关键的是 `markChecked` 入参 `lastValueSnippet` 在四条成功路径传入未截断的 newText 全文（HASH 模式可达 1MB 响应体），仓储 1024 硬切成为实际决定切点的一层。孤立高代理经 mysql2 UTF-8 编码落库变 U+FFFD，check 行片段、watcher 行新旧片段与下一轮喂给 Agent 的 {diff} 旧值侧都带乱码。

**验证输出**（`'a'×499 + '😀' + 'b'×50`；提示渲染以 `'y'×31999 + '😀' + …`）：

```
× truncateSnippet/renderWatcherPrompt 切点落在 emoji 中间时不得留孤立代理
  → AssertionError: expected true to be false（LONE 命中）
对照组：纯 ASCII 截断行为不变（500+6=506、省略文案照常）✓
```

**修复方向**：三处改 `clipByCodePoints`（仓储层对已截断片段再切时同样走码点口径，幂等安全）。


---

## 候选未确认（机制成立，缺离线实锤条件，留档不下结论）

1. **并发首存的 500 形态**（BUG-1 附带）：第二路 INSERT 撞主键抛 1062 未转 3032——service 层逻辑绕过已实证（BUG-1 主证），但 500 的确切形态需真实 MySQL 并发窗口（本仓 E2E 库）才能实锤；修复方向已定（捕获唯一键转冲突或 ON DUPLICATE KEY 守卫更新）。
2. **cloudProjectsCache 失效被迟到响应复活**（BUG-4 附带）：`fetchCloudProjects` 无代次守卫，createSession 失效后旧响应落地会把旧列表写回缓存。需 Pinia + 可控 deferred GET 的 store 级 harness 实锤；修复低成本（请求代次或在途去重）。
3. **desktop phase watcher 自动挂的等待回调缺会话守卫**（上轮留档延续）：`useChat.ts` 的 `.then()` 直接改全局 `sending/startedAt`，同文件 `runRestoreSession` 对相同形态写了会话守卫；仍缺组件级 harness，代码事实高置信，按上轮口径不重复上报、仅登记现状。
4. **定时任务列表 pageSize 无上限**（BUG-12 附带）：`scheduled-tasks/all` 的 pageNum/pageSize 无钳制可一次拉全表——代码事实确定（路由 `queryInt` 后直达 `store.listAll` 的 `LIMIT ?`），但真实全表拉取形态需接口集成验证；建议随 BUG-12 同 PR 补上限钳制并补路由用例。
5. **飞书/钉钉入站去重表重认领 FAILED 行时 `updated_at` 不刷新**（上轮留档延续）：ON DUPLICATE KEY 赋值顺序 + 自赋值抑制 `ON UPDATE` 的 MySQL 文档化行为，需 MySQL 集成测试转确认；修复（对调赋值顺序）方向已定。

---

## 误报记录（审计候选经核实排除，防重复排查）

- **跨端头像 `getGroupAvatar` / `botAvatarUrl` 工作区头像候选**（desktop 代理报告点名）：全仓 grep 零命中，不存在该符号/链路，属审计幻觉，排除。真实链路是 `useTaskPanelPrefs` + `SessionGroupKey.formatLabel`（BUG-3 已覆盖）。
- **`cleanModelTitle` 标题截断候选**（主会话初筛）：通读全函数确认无任何长度截断（仅行首剥离与尾部标点清理），超长标题原样返回，不构成截断点，排除；已写为普通通过对照用例（`logic-bug-review-2026-12-06.spec.ts` 内「cleanModelTitle 委托链」describe）防重复排查。
- **`sessionAvatarText` 头像首字 emoji 切断代理对**（本轮初判）：`compactMark` 先 `Array.from` 按码点展开再去空白，`slice(0,2)` 对 `'🎉abc'` 得到完整 `'🎉'`（恰占 2 码元），无孤代理；仅当标题为「单码元字符+emoji」组合等边角时可能少拼一字，属预期内版式取舍，不计 BUG。已修正为普通通过用例（期望 `'🎉'`）。
- **文件名清洗三处 `slice(0,128)`**（主会话初筛）：清洗字符集 `[^\w.\u4e00-\u9fa5-]` 已把 emoji 等代理对字符替换为 `_`，切点不可能落代理对中间，排除。
- **focus 分页 offset 漂移**（harness 代理已排除项，复核同意）：客户端 `existing` Set 去重 + 总数修正已有兜底，属 offset 分页固有取舍，不计代码 BUG。
- **方法学注记**：`it.fails` 固化时若主证实际通过，Vitest 报 `Expect test to fail` 直接判文件失败——本轮头像一项即由此当场纠偏（先红后修正），确认锚点机制有效。
- **同族截断的检测面教训沿用上轮**：孤立代理检测须遍历序列化**前**的原始字符串；`JSON.stringify` 会把孤立代理转义为 `\udXXX`，序列化后检测会假通过（BUG-7/BUG-10 均按原始字符串检测）。

---

## 验证用例落点（2026-12-07 修复后已转正为普通 `it`；仅 BUG-8 留档锚点保持 `it.fails`）

| 文件 | 用例 | 状态 |
|---|---|---|
| `backend-ts/src/logic-bug-review-2026-12-06.spec.ts` | BUG-1 主证 1 + 对照 2；parseEntityId 主证 2 + 对照 1（BUG-11）；cleanModelTitle 对照 1；BUG-7 主证 1 + 对照 1（`clipByCodePoints`）；BUG-8 主证 1（**降级留档锚点，保留勿删**）；BUG-9 主证 1 + 对照 2；BUG-2 主证 1（真实路由 inject）；BUG-3 shell 主证 2；`isGroupRenameable` 对照 1 | 已修复项普通 `it`（回归）；BUG-8 保持 `it.fails` |
| `backend-ts/src/session/session-vo.spec.ts` | BUG-10 后端预览主证 1 + ASCII 对照 1（文末「第七轮审查」describe） | 普通 `it` |
| `backend-ts/src/logic-bug-review-2026-12-06.spec.ts`（增补） | BUG-12 主证 1 + 对照 1；BUG-13 主证 1（`LlmCallContext` + record）；BUG-14 主证 1（真实本机服务 + nip.io 解析）+ 对照 1；BUG-15 主证 1（deferred 探针 + 内存仓储竞态）；BUG-16 主证 1 + 对照 1 | 普通 `it` |
| `desktop/src/components/task/sidebarVisual.test.ts` | BUG-10 前端预览主证 1 + ASCII 对照 1 + 头像码点对照 1 | 普通 `it` |
| `desktop/src/utils/subagentList.test.ts` | BUG-10 子代理摘录主证 1 + 对照 1 | 普通 `it` |
| `desktop/src/utils/focusSort.test.ts` | BUG-5 主证 2 + 对照 1 | 普通 `it` |
| `desktop/src/composables/useTaskPanelPrefs.remote.test.ts` | BUG-3 换号主证 1（断言 `resetTaskPanelPrefs` 存在且重置后重拉） | 普通 `it` |
| `desktop/src/stores/session-cloud-workspace.test.ts` | BUG-4 缓存主证 1 | 普通 `it` |

复现方式（验证回归有效）：把任一已转正的用例临时改成违反契约的断言即可看真实失败信息（BUG 编号已写进用例名便于定位）。

**基线复核**：backend-ts `npm run build` 0 错；受影响 11 个 spec 文件 409 例全绿（2026-12-07 修复后）；desktop `npm run build`（vue-tsc + vite）通过、受影响 6 个 spec 65 例全绿。

---

## 修复记录（2026-12-07，15 个确认项全部修复）

| # | 修复落点 | 要点 |
|---|---|---|
| BUG-1 | `preference/task-panel-preference.service.ts` | 无行分支校验 `expectedVersion ∈ {null,0}`，插入撞唯一键（ER_DUP_ENTRY/1062）转 `PREFERENCE_CONFLICT`（3032） |
| BUG-2 | `session/session.routes.ts` + `session/activity.repository.ts` + `common/error-code.ts` | 新增 `existsById` 先确认目标；`updateFields` 返回受影响行数、0 行抛新增 `TODO_NOT_FOUND`（3063）；status 枚举 `pending\|in_progress\|completed\|cancelled` |
| BUG-3 | `desktop/src/composables/useTaskPanelPrefs.ts` + `stores/auth.ts` | 新增导出 `resetTaskPanelPrefs()`（清三 ref + loaded/loading/savedVersion/saveTimer/loadPromise），`clearLocalSession` 动态引入调用；在途 GET/PUT 用 epoch 代次作废 |
| BUG-4 | `desktop/src/stores/session/list.ts` | `reset()` 清 `cloudProjectsCache` 与 `localWorkspaces` 并自增代次；`fetchCloudProjects` 在途响应按代次作废 |
| BUG-5 | `desktop/src/utils/focusSort.ts` | `FocusCandidate` 增 `treeLastActivityAt`，`timeOf`/`isHistoryEligible` 改整树时间优先，适配器透传 |
| BUG-6 | `harness/tool/impl/shell-session-tool.ts` + `desktop/electron/localShell.cjs` | 三入口统一 `resolveYieldTimeMs`：负值钳 0、上限 24h（与 wait_subagents 同口径），本地端同改 |
| BUG-7 | `preference/task-panel-preference.service.ts` + `desktop/src/composables/useTaskPanelPrefs.ts` | 两端改码点截断（后端 `clipByCodePoints`，前端新增 `utils/clip.ts`） |
| BUG-9 | `session/session-title.service.ts` | 「疑似 JSON（去围栏后以 `{`/`[` 开头）解析失败」返回空标题，走既有 `TitleGenerator` 本地兜底 |
| BUG-10 | `session/session-vo.ts` + `desktop/src/components/task/sidebarVisual.ts` + `utils/subagentList.ts` + `utils/clip.ts` | 三处 160 码元硬切改码点口径；顺带收口 `parseToolArgumentsJson` 的参数预览截断 |
| BUG-11 | `common/request.ts` | `parseEntityId` 改 `Number.isSafeInteger(n) && n > 0`，与 `pathId` 对齐 |
| BUG-12 | `common/request.ts` + `schedule/scheduled-task.routes.ts` | `queryInt`/`queryOptInt` 先 `Math.trunc` 再判正整数；定时任务跨用户列表 `pageSize` 上限 100 |
| BUG-13 | `model/model.service.ts` + `usage/llm-call.service.ts` | 连通性 chat/audio 与图片试生成的用量行 `userId` 置 null；`LlmCallService.record` 对 `scene=connectivity_test` 写侧兜底强制 null |
| BUG-14 | `signal/probe-client.ts` | 执行层连接前解析域名、逐 IP 拒绝私网/环回/链路本地（`resolveHostIps` + `isPrivateOrReservedIp`），连接期 `lookup` 钉住已校验 IP 防重绑定；解析失败按拒绝处理 |
| BUG-15 | `signal/signal.repository.ts` + `signal/watcher.service.ts` | `markChecked` 增 `expectedLastValueHash` 基线 CAS（`last_value_hash <=> ?`），四处成功/失败回写均传快照值，0 行放弃回写 |
| BUG-16 | `signal/watcher.logic.ts` + `signal/signal.repository.ts` | `truncateSnippet`/`renderWatcherPrompt`/仓储片段三处 1024 硬切改 `clipByCodePoints` |

> BUG-8（normalizeResult）按降级留档处置，未改代码；锚点 `it.fails` 保留。

---

## 后续建议

- 15 个确认项已于 2026-12-07 全部修复（修复记录见上），锚点用例已转正为普通 `it`。建议后续在发布前跑一次后端全量 + 桌面受影响 spec 作为回归基线。

---

## 附录：审计覆盖与排除范围（供下一轮避重）

- harness 引擎：`agent-loop.ts` 主循环与 `findMergeTarget` 合并逻辑已通读（占位/真实 id 归并、index-only 网关、带 index 新调用判定均有既有用例覆盖，本轮复核排除）；`compaction-config/service`、`no-progress-*`、`context-manager` 已读。`maxTurns`/`stopReason` 在 harness 无此类符号（代理报告中相关描述与真实代码不符，已按真实符号复核）。
- session/preference：`session.service.ts` 创建/列表/分组/归档/模型可见性主链、`session.routes.ts` REST 面（含 todo PATCH）、`session-repository`、`focus-bucket`（口径复核排除）、`session-title.service` 全链（invoke→parse→落库→WS）。
- desktop：`stores/session/list.ts`（聚焦加载/归档/缓存）、`utils/focusSort.ts`、`utils/cloud-project.ts`（通道段判定、Git URL 工具已由既有 655 行测试覆盖，本轮复核排除）、`utils/subagentList.ts`、`components/task/sidebarVisual.ts`、`composables/useTaskPanelPrefs.ts` 全链 + `applyRemoteTaskPanelUpdate`、ProjectPicker 的 gitChoice/onChange 时序（复核排除）。
- 通道/工具：feishu/dingtalk 文件名清洗三处（字符集排除）、长连接退避（上轮复核移除结论不变）。
- 未覆盖（留待后续轮次）：android 原生（Kotlin）逻辑、sdk/embed 控制器深挖、admin 组件级（无组件测试基建）、scripts 部署脚本逻辑（本轮仅读 changelog-cut，未深挖 deploy*）。
