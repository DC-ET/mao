# 左侧任务栏列表内搜索过滤与会话搜索阈值设置技术方案

> 状态：已实现（2026-12-20，分支 `feat/session-list-search`）。实现与本文的出入汇总在附录 A，未列入的条目按本文落地
> 日期：2026-12-20
> 范围：桌面端（Web / Electron / 安卓共用前端）+ 后端 + 管理后台 + 文档同步。行号均为 2026-12-20 在 `main@ba482a2b` 实测
> 关联方案：[会话列表与长会话导航](../2026-10/2026-10-26-session-list-navigation-technical-design.md)（标题过滤 0.0.351 上线、0.0.358 移除）、[管理后台会话活跃时间窗](../2026-11/2026-11-06-admin-session-activity-window-technical-design.md)、[左侧任务栏「折叠区」](./2026-12-04-sidebar-folded-workspaces-technical-design.md)

> **落地说明**
>
> 1. **关键词保留规则按修订后的口径实现**：原定「切到聚焦模式时保留、返回总览或刷新后清空」，核对代码后改为「离开当前范围即清空」，原因见 §0 决策 9。
> 2. **§2.3 列出的实现口径**是设计时按常规补的，需求方未逐条确认；实现与本文一致，使用中有异议可单独调整。
> 3. **2026-12-28 变更**：工作区总览 / 折叠区的第一层也放开搜索框（第一层搜全部工作区，结果平铺并带所属工作区标签）；决策 2、§2.1 入口、§5.7 显隐口径中的「总览层与折叠页第一层不放」按此变更，其余不变。

## 0. 决策记录（2026-12-20 与需求方逐条确认）

| # | 决策点 | 定稿 | 说明 |
|---|--------|------|------|
| 1 | 匹配口径（列表过滤） | 标题**或**用户消息正文，任一命中 | 需求方原话是「搜索逻辑和顶部栏搜索一样」，而顶部栏只匹配用户消息正文；任务标题由 AI 从首条消息提炼（`session-title.service.ts:29`），用词常与原话不同，经确认放宽 |
| 2 | 搜索范围 | 工作区二级页 → 仅该工作区；聚焦模式、工作区总览层与折叠页第一层 → 所有工作区（2026-12-28 放开第一层） | 概括为「搜的范围 = 当前列表正在展示的范围」 |
| 3 | 入口形态 | 列表上方常驻小输入框，点进去直接打字 | 不复用 0.0.351 的「点放大镜再展开」 |
| 4 | 时间范围 | 标题命中不限时间；正文命中：工作区内不限时间，聚焦模式下最近 N 天（与搜索面板同一上限） | 正文扫描是数据库成本的大头 |
| 5 | 已归档任务 | 匹配到的照常进结果，打「已归档」标签 | 要找的任务可能早已归档 |
| 6 | 数量上限 | 搜索面板与列表过滤统一：正文扫描覆盖最近活跃的 S 个会话（默认 500）；取消面板「最多显示 20 个」；分批、由近到远，在时间预算内扫多少算多少，没扫完要明示 | 需求方：「两边尽量统一 500 个」 |
| 7 | 阈值系统设置 | 管理后台新增「会话搜索」卡片，五项：时间范围上限、扫描会话数上限、查询超时、每人并发上限、全局并发上限 | 需求方：「也做成设置」；搜索时现读，改完即生效 |
| 8 | 交互细节 | 边打边搜（约 300ms 防抖）；结果原地替换当前列表、沿用任务行样式、关键词高亮；仅正文命中的在标题下显示一行命中摘要；快捷键不加 | — |
| 9 | 关键词保留 ⚠ | **离开当前范围即清空**（修订，已按此实现） | 原定「切到聚焦模式时保留、返回总览或刷新后清空」。核对代码：侧栏两层是滑动轨道、同一时刻只显示一层（`task-index-panel.css:81–93`），聚焦入口铃铛在第一层头部（`TaskIndexPanel.vue:18–32`），工作区二级页 → 聚焦必经总览，原口径下「保留」永远走不到 |

## 1. 需求背景

用户记得某些任务里的关键词，希望直接在左侧任务列表里搜。现有入口只有顶栏搜索面板（Ctrl/Cmd+K）：弹窗 + 日期 + Agent + 类型筛选，按消息正文搜、按命中片段分组展示，对「找任务」来说偏重。

这件事有过一次前例：0.0.351 在任务面板头部上线过「标题过滤」（`changelog/2026/10.md:434`），0.0.358 因使用率低移除（`changelog/2026/10.md:364`），当时的理由是列表按分组 + 最近活跃排序、滚动扫视更快，且想不起标题时过滤无从下手。这次的差别在于：

- 匹配正文而不只是标题，记得「当时聊过的词」也能找到；
- 入口常驻，范围跟随当前列表（在一个工作区里就只搜这个工作区）。

另一条线是阈值。搜索的时间范围、扫描会话数、超时、并发目前全是代码常量，而这些值取决于数据库性能，需求方要求做成管理员可调的系统设置。

## 2. 需求描述（已拍板）

### 2.1 列表内搜索过滤

1. **入口**：工作区二级页（该工作区的任务列表）、聚焦模式的列表上方常驻一个小输入框（2026-12-28 起，工作区总览层与折叠页第一层也放开；第一层搜全部工作区）。
2. **范围**：在工作区二级页输入 → 只搜该工作区；在聚焦模式或第一层（工作区总览 / 折叠区，2026-12-28 放开）输入 → 搜所有工作区。
3. **匹配**：标题或用户消息正文，任一命中即进结果。
4. **时间**：标题命中不限时间。正文命中：工作区内不限时间；聚焦模式下只搜最近 N 天内活跃的任务。
5. **已归档**：匹配到的已归档任务进入结果，打「已归档」标签，点开照常能看。
6. **数量**：正文扫描覆盖该范围内最近活跃的 S 个任务；超出、或时间预算内没扫完，列表顶部明确提示结果可能不全。匹配结果全部显示，列表可滚动。
7. **交互**：边打边搜（停顿约 300ms 出结果）；清空即恢复列表；结果原地替换当前列表、沿用任务行样式；标题里的关键词高亮；只在正文命中的任务，在标题下加一行命中摘要。
8. **关键词保留**：离开当前范围（返回总览、切到聚焦、进入别的工作区）即清空（决策 9）。
9. **不做**：快捷键。

### 2.2 阈值系统设置

管理后台「系统设置」新增「会话搜索」卡片，五个数字项，都带取值范围，改完即生效、不用重启。作用范围：

- 时间范围上限、每人 / 全局并发上限：搜索面板、列表过滤、管理后台会话关键词搜索都按它工作；
- 扫描会话数上限：搜索面板与列表过滤共用；
- 查询超时：搜索面板与列表过滤；管理后台关键词搜索有自己的 3 秒上限，不用这一项。

同时：

- 顶部搜索面板的正文扫描上限从 100 提到与列表过滤相同的值（默认 500）；
- 顶部搜索面板取消「最多显示 20 个会话」；
- 搜索面板和列表过滤在正文没扫完时，不再直接报「搜索繁忙」，而是返回已扫到的结果并提示「结果可能不全」；

### 2.3 实现口径（需求方未逐条确认，按常规处理）

| # | 口径 | 依据 |
|---|------|------|
| a | 「标题」包含 `summary`：列表行主文本取的就是 `summary \|\| title`（`sidebarVisual.ts:48–51`） | 搜用户看到的字 |
| b | 顶部搜索面板的匹配口径**不变**（只搜用户消息正文）；只有列表过滤是「标题或正文」 | `/v1/sessions/search` 是对外 Open API（见 §5.3） |
| c | 从折叠页进入的二级页也是工作区任务列表，照常可搜（2026-12-28 起折叠页第一层也可搜，见文首落地说明 3） | 与「工作区二级页可搜」一致 |
| d | 列表过滤只针对主会话行：边路任务里的消息不计入正文命中 | 侧栏一行代表一个主会话；面板仍可搜到边路 |
| e | 过滤与多选批量归档互斥：进入多选先清空关键词，关键词非空时隐藏多选入口 | 避免对过滤结果做批量归档时混淆范围 |
| f | 定位 / 新建会话时，如果目标行不在当前结果里，自动清空关键词再定位 | 「定位即查看」（折叠区方案 §5.5） |
| g | Esc 与安卓返回手势：先清过滤，再走既有回退链 | 过滤是最上层状态 |
| h | 聚焦范围的结果首行显示灰字「正文搜索最近 N 天内活跃的任务」 | 解释为什么老任务搜不到正文 |
| i | 排序：工作区范围沿用组内排序；聚焦范围按最近活跃平铺 | 「原地替换当前列表」 |

## 3. 现状分析（代码事实）

### 3.1 后端

| 事实 | 位置 | 说明 |
|------|------|------|
| 阈值全是模块常量 | `backend-ts/src/session/message-search.ts:4–13` | `USER_SEARCH_DAYS=90`、`USER_SEARCH_SESSION_LIMIT=100`、`USER_SEARCH_RESULT_LIMIT=20`、`USER_SEARCH_SQL_TIMEOUT_MS=1500` |
| 用户搜索是两段式 | `session.repository.ts:792–867`（先取 101 个候选判截断，再 `EXISTS`，`LIMIT 21`）、`:1600–1628`（每会话最多 2 条示例，UNION ALL 逐支 LIMIT） | 任一段超时即整次失败，抛 `SEARCH_BUSY`（`session.service.ts:1112–1119`） |
| 只匹配 USER 消息 | `session.repository.ts:846`（`m.role = 'USER'`） | 标题不参与。覆盖索引 `(session_id, deleted, role, created_at)`（V241）把扫描收敛到窗口内的 USER 消息；该迁移注释记载 USER 消息约占全部消息 2.2% |
| 并发闸门 | `search-concurrency-limiter.ts`；`session.service.ts:129` 默认构造 | 全局 5 / 每 key 3 写在构造参数里，外部不可配 |
| `SessionService` 拿不到系统设置 | `session.service.ts:100–130`、`create-app.ts:663–720` | 无 SettingsService 引用。既有做法是装配时传零参 thunk（如 `app-openapi-services.ts:194–197`） |
| 分组可在 SQL 里过滤 | `util/session-group-key.ts:184–258` `applyFilter` | 返回 `{ clauses, params }`；`listSessionsByGroup` 已这么用（`session.service.ts:464–472`） |
| 存量标题参数没有 ESCAPE | `session.service.ts:533–536` | `title LIKE '%kw%'`，`%` / `_` 当通配符（2026-10-26 方案 C15 已知问题）。本期新写的标题 SQL 用 `escapeLike` + `ESCAPE '\\'` |
| 管理端关键词搜索共用 90 天常量 | `session.service.ts:692–698`、`message-search.ts:219–231` | 执行链路独立：一次扫描 + 60s 缓存 + 2000 命中上限 + 3s 超时 |
| 系统设置读写 | `settings.service.ts:286–295`（`list`）、`:390–448`（`update` / `updateBatch`）、`:963–974`（`getOpt`，每次直读库、不缓存）、`:1127–1264`（`validateValue`） | 后缀规则 `*Days` / `*TimeoutMs` 只校验正整数（`:1238–1247`）；带区间的键各自写显式分支（如 `:1221–1234`） |
| `system_setting` 表 | `V048:21–30` + `V093:5–6` | 列：`setting_key`（唯一）、`value`、`category`、`description`、`editable`、`is_secret`；无排序列，`ORDER BY category ASC, id ASC`。当前最大迁移号 V244 |
| `/v1/sessions/*` 的权限与审计 | `session.routes.ts:441–450`；`audit.interceptor.ts:7–18` | `requireUserId` + `user_id` 隔离；GET 不在审计前缀内 |

### 3.2 桌面端

| 事实 | 位置 | 说明 |
|------|------|------|
| 侧栏是滑动轨道，同一时刻只显示一层 | `task-index-panel.css:81–93`（`.sidebar-track { width: 200% }`，`.is-detail` 平移 -50%） | 工作区二级页里看不到第一层头部；二级页 → 聚焦必经总览（决策 9 的依据） |
| 二级页数据与行 | `TaskIndexPanel.vue:1539` `visibleGroupSessions`、`:288–320` | 行组件 `TaskSidebarSessionRow`；`isDetail = listMode !== 'focus' && viewingGroup != null`（`:1518`） |
| 聚焦列表 | `TaskFocusList.vue`（四个分桶） | 行同样是 `TaskSidebarSessionRow`；分桶在 `TaskIndexPanel.vue:1592–1630` |
| 行的主文本与副标题 | `sidebarVisual.ts:48–51`、`:187–195` | 主文本 = `summary \|\| title \|\| '新任务'`；副标题 = `lastUserText`（最近一条用户消息），没有时取摘要 / 标题里不同的那条 |
| 列表实体与投影 | `stores/session/list.ts:48–116` | 实体表是唯一真相源，各投影只存 id。`fetchSessions`（`:160–207`，每组预览 5 条）与 `loadMoreInGroup`（`:209–272`）都没传 `keyword` |
| 详情快照不回写活跃时间 | `stores/session/list.ts:882–895` `snapshotKeepingListOrder` | 回写会让该行「插到同档最前」；本方案的实体入库策略沿用这个顾虑 |
| 顶部搜索面板 | `SessionSearchPopover.vue`；`api/index.ts:328–355`；`utils/sessionSearchRange.ts:33–57` | `SESSION_SEARCH_MAX_DAYS = 90` 与后端常量手工对齐；头部说明与报错文案各写了一份 90（`:30`、`:301–302`、`:328–329`） |
| 搜索的其它调用方 | `views/settings/SignalWatchersView.vue`（`:251`、`:454`、`:473`、`:484`）、`views/settings/OpenApiView.vue`（`:406`、`:440`、`:535`） | 文案与校验又各写了一份 90 |
| 回退链 | `TaskIndexPanel.vue:1068–1094` `stepBackWithinPanel` | 多选 → 右键菜单 → 行内编辑 → 分组详情 → 折叠区 → 聚焦；Esc 与安卓返回手势共用（`:1185`） |
| 头部与宽度 | `.pane-header`（`task-index-panel.css:109–115`）；`MIN_WIDTH = 120`（`TaskIndexPanel.vue:1127`）；`showHeaderTitle` / `showItemActions`（`:1133–1134`） | 头部是滚动区的 flex 兄弟节点，不随列表滚动；面板最窄 120px，窄于 148px 时隐藏标题 |
| 残留注释 | `list.ts:153`、`:218`、`TaskIndexPanel.vue:982` | 0.0.358 移除标题过滤后遗留的「改过滤词」「applyFilter」字样，已无对应实现 |
| 测试范式 | `desktop/vitest.config.ts`（node 环境，`src/**/*.test.ts`）；`task-index-panel-interaction.test.ts` | 没有 `@vue/test-utils`，用 `createApp` + `h` 真实挂载、mock 子组件与 store；纯逻辑抽到 `utils/*.ts` 直测。CI 跑 `npm run test:unit` |

### 3.3 管理后台

| 事实 | 位置 | 说明 |
|------|------|------|
| 卡片目录是静态声明 | `SystemSettingsView.vue:348–433` `TOC_GROUPS` | 分 `integration`（集成面板）与 `category`（通用分类卡片）两种 section；未声明的分类落「其他」 |
| 带上下限的数值项只在集成面板里 | `integrationFieldCatalog.ts:7–19`（`min` / `max` / `hint`）；`IntegrationConfigPanel.vue:315–324`（保存前校验） | 通用卡片的数字输入只有 `min=1`、没有上限（`SystemSettingsView.vue:208–218`），靠 `NUMERIC_KEYS`（`:492–493`）识别 |
| 会话列表关键词窗口写死 90 | `admin/src/utils/sessionActivityRange.ts:25–41`；`SessionListView.vue:46`、`:58`、`:110`、`:429–441`、`:464–472` | `KEYWORD_ACTIVITY_MAX_DAYS = 90`，spec 断言该常量 |
| 后台目前不读任何搜索相关设置 | `admin/src/stores/menu.ts:20` | 除系统设置页本身外，后台只有这一处 system-settings 调用（菜单可见性） |

## 4. 技术选型

- **列表过滤走新端点，不扩展 `/v1/sessions/search`**：后者是对外 Open API，返回按命中片段分组的 `MessageSearchResult`，且有隔离库护栏用例（`tests/admin-session-search-bounds.spec.ts`）；列表过滤要的是完整会话行 + 匹配信息，数据形状不同。
- **标题通道与正文通道分开**：标题匹配是一条廉价的 `LIKE`，可以做到完整、不限时间；正文匹配昂贵，用「候选上限 + 分批 + 时间预算」兜住。合并后标题命中永远完整，提示只针对正文。
- **正文扫描抽成一个内部执行器**，搜索面板与列表过滤共用，保证「两边统一」不是靠两处各写一份常量。
- **阈值读取走既有「装配时传 thunk、用时现读」范式**，不引入缓存，管理员改完下一次搜索即生效。
- **卡片走集成面板**：现成的上下限 + 提示机制，避免在通用卡片里再造一套 per-key 上限。
- **过滤是叠加的显示层**：不改分组列表、聚焦列表、已归档区的数据与排序；清空关键词即回到原状。
- 不加 Playwright E2E 新用例（vitest + 手动验收；既有护栏用例同步修改）。

## 5. 功能设计

### 5.1 系统设置：五项阈值

迁移 `V245__session_search_settings.sql`（V244 是当前最大号，实施时按当时最大编号 +1 复核；照 V217 的多行 `INSERT IGNORE` 先例）：

```sql
INSERT IGNORE INTO `system_setting` (`setting_key`, `value`, `category`, `description`, `editable`) VALUES
('session.searchMaxDays', '90', '会话搜索', '时间范围上限（自然日）', 1),
('session.searchScanSessions', '500', '会话搜索', '正文扫描会话数上限', 1),
('session.searchTimeoutMs', '1500', '会话搜索', '查询超时（毫秒）', 1),
('session.searchConcurrencyPerUser', '3', '会话搜索', '每人并发上限', 1),
('session.searchConcurrencyGlobal', '5', '会话搜索', '全局并发上限', 1);
```

（`system_setting` 缺行时管理后台不渲染对应控件，必须随迁移插入——V187 迁移注释。）

| key | 默认 | 取值范围 | 作用 |
|-----|------|----------|------|
| `session.searchMaxDays` | 90 | 1–3650 | 搜索面板可选区间的上限；聚焦范围列表过滤的正文窗口；管理后台关键词搜索的窗口上限 |
| `session.searchScanSessions` | 500 | 1–5000 | 搜索面板与列表过滤的正文扫描覆盖数（最近活跃的会话数） |
| `session.searchTimeoutMs` | 1500 | 200–10000 | 单次搜索扫正文的总时限。管理后台关键词搜索不用（沿用 3s） |
| `session.searchConcurrencyPerUser` | 3 | 1–20 | 并发闸门的每用户上限；面板、列表过滤、管理后台共用 |
| `session.searchConcurrencyGlobal` | 5 | 1–50 | 并发闸门的全进程上限；读取时若小于每人上限，按每人上限生效 |

**后端**

- `message-search.ts` 新增类型 `SessionSearchLimits`、规则表 `SESSION_SEARCH_LIMIT_RULES`（key / 默认值 / 最小 / 最大）与 `resolveSessionSearchLimits(raw)`：缺行、空值、非整数或越界都回落默认值（保存时已按区间校验，越界值正常不会出现）。常量 `USER_SEARCH_DAYS` / `USER_SEARCH_SESSION_LIMIT` / `USER_SEARCH_SQL_TIMEOUT_MS` 由它取代，`USER_SEARCH_RESULT_LIMIT` 删除（`SessionService.SEARCH_RESULT_LIMIT` 静态属性一并清理，实施时 grep 调用方）。
- `normalizeUserSearchParams(input, maxDays)`、`validateKeywordSearchWindow(window, maxDays)` 增加上限参数，报错文案里的天数随之变化。
- `settings.service.ts`：新增五个 `*_KEY` 常量；`getSessionSearchLimits()` 用既有 `getOpt` 并行直读五行（`getOpt` 不缓存）再 `resolveSessionSearchLimits`，没有新增 repository 方法；`validateValue` 给五个键加显式区间分支（放在 `*Days` 后缀规则之前）。空值照旧放行，读取侧回落默认值。
- `SearchConcurrencyLimiter.run(key, fn, limits?)`：第三参可选 `{ globalLimit, perKeyLimit }`，缺省仍是 5 / 3（既有默认值用例不变）；`withSearchBudget` 透传当次读到的阈值。
- `SessionService` 末尾新增可选构造参数 `searchLimits?: () => Promise<SessionSearchLimits>`；`create-app.ts:663–720` 的生产装配追加 `() => settingService.getSessionSearchLimits()`（`settingService` 在 `create-app.ts:556` 已先于它构造）。单测不传则回落代码默认值，既有 spec 不必改。

**闸门上限的覆盖规则**：`withSearchBudget` 只在注入了 `searchLimits` 时才用阈值覆盖闸门的构造参数（`limiterOverride`）；没注入时（单测、自行 `new SearchConcurrencyLimiter(1, 1)` 的用例）沿用构造参数，既有并发用例不被系统设置改写。

### 5.2 用户搜索的正文扫描执行器（面板与列表过滤共用）

新增内部常量 `USER_SEARCH_BATCH_SIZE = 100`（每批候选数，不开放为设置）。不变：`SEARCH_KEYWORD_MAX_LENGTH = 100`、`USER_SEARCH_HITS_PER_SESSION = 2`、`USER_SEARCH_CONTENT_PREFIX_CHARS = 8192`，以及管理端自己的三个常量。

私有方法 `scanUserContentMatches({ userId, escapedKeyword, candidateIds, createdFrom, createdToExclusive, limits, withSnippet })`，整个包在 `searchLimiter.run('user:' + userId, …, limits)` 里：

1. **候选由调用方决定**，执行器只收 id 列表（已按 `last_activity_at DESC, id DESC` 排好、已截到 `scanSessions` 个）。
2. **分批**：每批 ≤ 100 个 id，一条 SQL 做 `EXISTS` 匹配，只看 `role = 'USER'`、`created_at` 落在 `[createdFrom, createdToExclusive)`（两个边界都可空 = 不限消息时间）。
3. **时间预算**：截止时刻 = 开始 + `timeoutMs`。每批发起前检查剩余预算，不足 50ms 即停；每条 SQL 的 `MAX_EXECUTION_TIME` 取剩余预算。某批超时（`isSearchTimeoutError`）→ 不重试、不换路径，就地停下。
4. **返回** `{ matchedIds, snippets, covered, complete }`：已完成批次的命中全部保留；`covered` 是正文实际覆盖的候选数，`complete = false` 表示没扫完。
5. 列表过滤传 `withSnippet = true`：这一批改用带摘要的查询，用窗口函数 `ROW_NUMBER() OVER (PARTITION BY m.session_id ORDER BY m.id DESC)` 给每个命中会话取最近一条命中消息的正文前缀（`LEFT(m.content, 8192)`），服务端用既有 `searchSnippet` 造片段；可见文本里找不到关键词的（多模态假命中）不计入正文命中。

仓库层拆成四个方法：`selectUserSearchCandidates`（原候选 SQL，上限参数化并返回是否触顶）、`selectContentMatchedSessions`（原 `EXISTS`，去掉 `LIMIT ?`、按批传入、超时参数化）、`selectContentMatchesWithSnippet`（带摘要变体），以及通用的 `selectSessionIds(whereSql, params, orderSql, limit?)`（标题通道、候选、最终排序共用）。

**搜索面板的流程**（`executeUserSearch`）：候选 → 执行器 → 全部命中会话（不再切前 20）→ `loadUserSearchHits` 按 100 个会话一批取示例（示例阶段有**自己的一份等长预算** `timeoutMs`，不与扫描阶段共用；没取完的会话本次不返回并置 `truncated`）→ 其余组装不变。

### 5.3 新端点 `GET /v1/sessions/filter`（列表过滤）

请求：`keyword`（必填，trim 后 1–100 字）、`groupKey`（可选，有值 = 工作区范围）。

`SessionService.filterSessions(userId, keyword, groupKey?)`：

1. 读阈值，`escapeLike(keyword)`。
2. **标题通道**（完整、不限时间、不进并发闸门）：该用户未删除的主会话（`session_type NOT IN ('SUBAGENT','SIDE_TASK')`，ACTIVE 与 ARCHIVED 都算），带分组子句；条件 `title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\'`（口径 a）。
3. **正文通道**：候选 = 同范围内最近活跃的 ≤ `scanSessions` 个主会话。工作区范围不限时间；没有 `groupKey` 时 `last_activity_at` 须在最近 `maxDays` 天内（上海日历日，口径同搜索面板），消息 `created_at` 同窗。调 `scanUserContentMatches`。被闸门拒绝或首批即超时不报错：`partial = true`、`scannedSessions = 0`。
4. **合并**：两个通道取并集，`matches[id] = { titleHit, snippet }`。
5. **排序与富化**：两路命中各自有序，合并后再按 `last_activity_at DESC, id DESC` 排一次（`selectSessionIds` + `id IN (...)`，只取当前用户的会话），路由层 `enrichSessions`（与 `/sessions/focus` 同一函数）富化后返回。
6. `groupKey` 非法 → `PARAM_INVALID`（沿用 `applyFilter` 的报错）。

响应：

```ts
{
  items: SessionVO[];                    // 命中的主会话（含已归档），已富化，最近活跃倒序
  matches: Record<string, { titleHit: boolean; snippet: string | null }>;  // key = 会话 id
  partial: boolean;                      // 正文没扫完：候选超扫描上限 / 超时 / 并发闸门拒绝
  scannedSessions: number;               // 正文实际覆盖的候选会话数（标题命中的请求也会扫正文，所以不是 0）
}
```

`snippet` 为 `null` 时（仅标题命中）JSON 里**省略该字段**：统一出口 `sendOk` 经 `toJacksonJson` 序列化，会丢掉值为 null 的属性。客户端按「缺省即 null」处理。
权限与审计：与其它 `/v1/sessions/*` 一致。

### 5.4 新端点 `GET /v1/sessions/search-limits`

返回 `{ maxDays, scanSessions }`——只暴露客户端做校验和写文案需要的两项，不暴露超时与并发。`requireUserId`，桌面端与管理后台共用。放在 `/v1/sessions/` 下而非 `/v1/system-settings/` 下：后者在审计前缀内，每次读都会留一条审计记录。

桌面端 `api/index.ts` 新增 `fetchSessionSearchLimits()`，读取封装在 `utils/sessionSearchLimits.ts`：照 `utils/storageMode.ts:10–28` 做 60 秒本地缓存，失败回落 `{ maxDays: 90, scanSessions: 500 }`（旧后端 / 断网时功能不中断）。

### 5.5 既有端点 `GET /v1/sessions/search` 的行为变化

请求与响应形状不变，匹配口径不变，只有：

- 天数上限、候选会话数、超时、并发改读系统设置（默认值与现状一致，除候选数 100 → 500）；
- 不再截断到 20 个会话，命中的全部返回；
- 超时不再整次失败：返回已完成批次的命中并置 `truncated = true`（闸门拒绝仍是 `SEARCH_BUSY`）；
- `truncated` 语义变为「正文没扫完或示例没取全」。`shared/contracts/src/session.ts:1–4`、`:34` 的注释同步修改。

### 5.6 桌面端：store 过滤域

新文件 `desktop/src/stores/session/listFilter.ts`，在 `stores/session.ts` 里与其它域一样组装并参与 `reset()`：

```ts
const keyword = ref('')                                   // 输入框原文
const status = ref<'idle' | 'loading' | 'results' | 'empty' | 'error'>('idle')
const ids = ref<string[]>([])                             // 命中会话 id（服务端顺序）
const matches = ref(new Map<string, { titleHit: boolean; snippet: string | null }>())
const partial = ref(false)
const scannedSessions = ref(0)
const active = computed(() => keyword.value.trim().length > 0)
// setKeyword(value, scope)  300ms 防抖后请求
// runNow(scope)             回车立即请求
// clear()                   清空关键词并作废在途请求
// reset()                   只清结果、不动关键词（退出登录时随 reset 调用）
```

- `scope = { groupKey: string | null }`，由面板按当前位置传入（`isDetail` 时取 `viewingGroupKey`，聚焦时为 `null`）。
- 请求带 `seq` 代次与 `AbortController`，迟到的响应整条丢弃（与 `list.ts` 其它 fetch 的护栏同款）；带 `skipErrorToast: true`，失败由列表自己提示。
- 实体入库走 **insert-if-absent**：`list.ts` 新增 `ensureSessionEntities(list)`，只写入本地没有的会话。搜索响应带 `treeLastActivityAt` / `updatedAt`，覆盖已有实体会让这些行在清空关键词后插到同档最前（`snapshotKeepingListOrder` 记录的问题），还会盖掉 WS 维护的实时状态。
- 渲染时按 id 取实体并跳过已不存在的（被删除的会话），与其它投影一致。

### 5.7 桌面端：面板 UI（`TaskIndexPanel.vue`）

**输入框**

- 位置：紧贴列表上方、头部的最后一行。二级页：`.l2-nav` → `.cta-wrap--l2` → 搜索行；聚焦：`.l1-top` → `.cta-wrap` → 搜索行。样式加在 `task-index-panel.css`（左右内边距对齐 `.cta-wrap` 的 12px）。
- 显隐：第一层（工作区总览 / 折叠区 / 聚焦 / 收藏）与工作区第二层（`isDetail`）都渲染（2026-12-28 放开第一层；此前仅 `listMode === 'focus' || isDetail`）。
- 抽成独立组件 `TaskListSearchBox.vue`（两层头部各放一个）：原生 `<input>`，高 30px，左侧搜索图标（加载中换成旋转图标）、右侧清除按钮、`maxlength = 100`。**输入法合成期间不上报**（`compositionstart` 之后忽略 `input`，`compositionend` 才当成一次输入；合成中的回车是上屏候选词，不触发搜索），否则拼音字母会被当成关键词发请求。
- 占位文案兼 `aria-label`：工作区范围「搜索本工作区的任务」，聚焦范围「搜索所有工作区的任务」。

**结果**

- 新组件 `TaskFilterResultList.vue`：结果状态 + 与 `TaskFocusList` 同款的行回调 props，内部渲染 `TaskSidebarSessionRow`；二级页与聚焦第一层共用。过滤态下它替换 `visibleGroupSessions` 的行与空态（`:280–321`）或 `TaskFocusList`（`:111–146`）。
- 首行：`匹配 N 个`；聚焦范围追加灰字「标题不限时间，消息正文限最近 N 天」（口径 h）。无结果时同样的灰字换成「消息正文只搜最近 N 天；更早的任务请进入工作区搜索」，说明为什么老任务搜不到正文。
- 提示条（有结果与无结果时都显示）：`partial && scannedSessions > 0` → 「消息正文只检查了最近活跃的 {n} 个任务，结果可能不全」；`partial && scannedSessions === 0` → 「消息正文没有检查完，结果可能不全」。无结果时也显示，否则「没有匹配」会被读成「确实不存在」。
- 状态：加载中「搜索中…」；无结果「没有匹配的任务」；失败「搜索失败，请稍后重试」+ 重试按钮。
- 计数：`l2Meta` 与聚焦的 `l1Count` **不改**（它们描述的是分组 / 聚焦本身），匹配数显示在结果首行「匹配 N 个」。
- 过滤态下不渲染 `TaskArchivedSection`（已归档命中项已带标签进入结果），`fillVisibleDone`（`:1657–1668`）直接返回。

**行组件**（`TaskSidebarSessionRow.vue`）新增三个可选 props：`filterKeyword`（关键词）、`filter`（匹配信息 `{ titleHit, snippet }`）、`showArchivedTag`（混排列表里给已归档行打标签；已归档区自身不传）。

- 主文本：纯函数 `filterPrimaryText(session, keyword)`（放 `sidebarVisual.ts`）——关键词为空走原逻辑；否则在 `summary`、`title` 里取第一个包含关键词的（忽略大小写），都没有则回落原主文本。渲染改为分段高亮，切分用 `utils/taskListFilter.ts` 的 `listFilterParts`：**整串字面量**匹配、忽略大小写（与服务端单串 `LIKE` 同口径；没复用搜索面板的 `highlightParts`，它会按空白拆词、剥 `+` / `-` / 引号前缀，那是面板多词语法的口径）。副标题同样分段高亮。
- 副标题：`filterSnippet` 非空时经 `lastUserPreviewText(snippet)`（`sidebarVisual.ts:176–181`，已接 `stripPromptSectionsForDisplay` 剥离 IM 段落包装并压成一行）后分段高亮，优先级高于草稿预览。这是新增的用户消息展示位，按 AGENTS.md 必须过这一层。
- 「已归档」标签：`showArchivedTag && session.status === 'ARCHIVED'` 时在 `.row-bottom` 里显示，样式沿用 `.focus-workspace-tag`（`task-index-panel.css:972`）的口径。这类行的 `zone` 传 `'archived'`（快捷操作与右键菜单走「恢复 / 删除」分支），`status` 传 `'idle'`，与 `TaskArchivedSection` 一致。
- 排序（口径 i）：工作区范围用 `sortSessionsInGroup`，聚焦范围用 `compareSessionsByRecentActivity`。显隐判定、提示文案、排序选择抽到 `utils/taskListFilter.ts`，便于 vitest。

**交互规则**

| 场景 | 行为 |
|------|------|
| 输入 | 300ms 防抖后请求；回车立即请求 |
| 清空（清除按钮 / 删光） | `clear()`，恢复原列表 |
| 输入框内 Esc | 关键词非空 → 只清空关键词并阻止冒泡；为空 → 冒泡给面板回退链 |
| 面板回退链（Esc / 安卓返回） | 在最前加一层「过滤态 → 清空」，其余顺序不变 |
| 离开当前范围 | `watch([listMode, viewingGroupKey])`，范围变了且关键词非空 → `clear()`（决策 9） |
| 定位 / 新建会话 | `revealActiveSession`（`:1349–1406`）滚动前分两支：过滤态且**目标行就在结果里**（含已归档命中项）→ 留在当前范围只滚动到该行（否则点一条已归档结果会被带回总览去展开已归档区）；目标行不在结果里 → 先 `clear()` 再走原定位流程。后者覆盖手动定位、深链、顶部搜索面板跳转、通知打开、过滤态下点「新会话」 |
| 多选 | 互斥（口径 e）：`enterSelectMode` 先 `clear()`；关键词非空时隐藏多选入口（`:216–227` 的 `v-if` 追加条件） |
| 刷新按钮 | `refreshSessions`（`:1884–1895`）结束后若仍是过滤态，重跑一次 |
| 点结果行 | `selectSession` 不变（窄屏照常收起抽屉） |
| 实时变化 | 结果是请求时刻的快照；行状态照常随 WS 刷新。新建的任务要重新输入才会出现（「定位 / 新建会话」那条规则会先清空关键词，行直接可见） |

### 5.8 桌面端：搜索面板与其它调用方跟随阈值

- `utils/sessionSearchRange.ts`：`SESSION_SEARCH_MAX_DAYS` 改名 `DEFAULT_SESSION_SEARCH_MAX_DAYS`，只作回落值；`presetSessionSearchRange`、`isValidSessionSearchRange` 增加可选参数 `maxDays`（默认 90，既有调用与测试不变）；快捷档改由 `sessionSearchPresetRanges(maxDays)` 生成：今日 / 昨日 + 梯度档（近 3 / 7 / 30 / 90 / 180 / 365 天）里不超过 `maxDays` 的保留，末尾补一档「近 N 天」（N 已是梯度档时不重复；上限为 1 天时不补，因为与「今日」是同一个窗口）。`SESSION_SEARCH_PRESET_RANGES` 保留为缺省上限下的清单。
- `SessionSearchPopover.vue`：`onOpened`（`:233–237`）取阈值；头部说明（`:30`，顺带去掉已过期的「最多 100 个会话」）、报错文案（`:301–302`、`:328–329`）、快捷档都跟着 `maxDays` 走（日期面板本身不做禁用，超出上限在提交时提示）；汇总行（`:95`）去掉「显示 N 个」分支，`truncated` 时的标签改为「结果可能不全」，悬停说明正文实际检查了多少个会话。
- `SignalWatchersView.vue` 与 `OpenApiView.vue` 的 90 天文案与校验改为读阈值。

### 5.9 管理后台

- **「会话搜索」卡片走集成面板**：
  - `INTEGRATION_GROUP_CATALOG` 新增组 `session-search`（title「会话搜索」；五个 `type: 'number'` 字段，`min` / `max` 同 §5.1，hint 写默认值与作用）；
  - `INTEGRATION_KEYS`（`SystemSettingsView.vue:301–323`）、`INTEGRATION_LABELS`（`:326–345`）补上；
  - `TOC_GROUPS`「模型任务」组在 `{ kind: 'category', name: '会话' }` 之后挂 `{ kind: 'integration', name: 'session-search' }`；
  - `integrationGroupWiring.spec.ts` 会自动校验目录 key 与挂载，不需要新用例。
- **会话列表关键词搜索跟随**：`sessionActivityRange.ts` 的 `KEYWORD_ACTIVITY_MAX_DAYS` 改为函数参数（`isCustomRangeAllowedForKeyword(range, maxDays = 90)`、提示文案改成 `keywordActivityRangeHint(maxDays)`）；`SessionListView.vue` 挂载时读 `/sessions/search-limits`，`:46`、`:58`、`:62`、`:110`、`:429–441`、`:464–472` 改用它。该工具另有三个引用方（`LlmCallView.vue` 等），默认参数保证它们不受影响。

### 5.10 明确不变的行为

| 项 | 行为 |
|----|------|
| 顶部搜索面板的匹配口径 | 只搜用户消息正文，不含标题（对外 Open API 语义不变，口径 b） |
| `/v1/sessions/search` 的请求 / 响应形状 | 不变 |
| 管理后台关键词搜索的执行链路 | 一次扫描 + 60s 缓存 + 2000 命中上限 + 3s 超时不变，只有天数上限与并发闸门跟随设置 |
| `/v1/sessions`、`/sessions/groups` 的 `keyword` 参数 | 不变（mao-cli `session list/groups --keyword`、agent-cli `listSessions` 在用） |
| 分组列表、聚焦列表、已归档区的数据与排序 | 不变 |
| 命令面板的「搜索会话内容…」、Ctrl/Cmd+K | 不变 |

## 6. 实现步骤

### 阶段一：后端设置与执行器

1. 迁移 `V245__session_search_settings.sql`。
2. `message-search.ts`：`SessionSearchLimits`、规则表、`resolveSessionSearchLimits`；`normalizeUserSearchParams` / `validateKeywordSearchWindow` 加上限参数；删 `USER_SEARCH_RESULT_LIMIT`。
3. `settings.repository.ts` 加 `listByKeys`；`settings.service.ts` 加常量、`getSessionSearchLimits`、`validateValue` 区间分支。
4. `search-concurrency-limiter.ts` 加 `limits` 参数。
5. `session.repository.ts`：拆出三个方法（§5.2）；`session.service.ts`：`scanUserContentMatches`、`executeUserSearch` 改造、`filterSessions`、`searchLimits` 构造参数；`listSessionsForAdmin` 读 `maxDays`。
6. `session.routes.ts`：两个新端点；`create-app.ts` 接线。

### 阶段二：管理后台

7. 卡片三处接线（§5.9）；`sessionActivityRange.ts` 参数化；`SessionListView.vue` 读阈值。

### 阶段三：桌面端

8. `api/index.ts` 两个新函数；`utils/sessionSearchLimits.ts`。
9. `stores/session/listFilter.ts` + `list.ts` 的 `ensureSessionEntities` + `stores/session.ts` 组装。
10. `TaskFilterResultList.vue`；`TaskSidebarSessionRow.vue` 三个 props 与高亮 / 摘要 / 标签；`sidebarVisual.ts` 的 `filterPrimaryText`；`utils/taskListFilter.ts`。
11. `TaskIndexPanel.vue`：搜索行、结果替换、交互规则表里的全部场景；顺手清理三处残留注释。
12. `sessionSearchRange.ts`、`SessionSearchPopover.vue`、`SignalWatchersView.vue`、`OpenApiView.vue` 跟随阈值。

### 阶段四：测试与文档

13. 第 7 节的自动化测试。
14. `changelog/unreleased/2026-12-20-session-list-search.md`：小节「后端」「前端（桌面 / Web / 安卓）」「管理后台」。同一版本里的 `2026-12-18-session-search-90d.md` 写了「100 候选会话上限保持不变」，与新口径冲突，在该碎片末尾补一句指向新碎片（不改月份归档）。
15. 文档同步：
    - `DEPLOY.md:22`「会话搜索安全边界」行：改为「阈值在管理后台「系统设置 → 模型任务 → 会话搜索」调整」，并修正仍写 7 天的过期口径；
    - `skills/mao-cli/reference/deploy.md:517`、`:531`：同上（`:531` 的切流抽查步骤还是按 7 天写的）；
    - `skills/mao-cli/reference/desktop.md:45`：顶栏搜索段落改为动态阈值，补「列表内搜索过滤」的说明；
    - `skills/mao-cli/reference/admin-session.md:42`、`:46`：1～N 天；
    - `skills/mao-cli/reference/settings.md`：新增「会话搜索配置（`session.search*`）」小节（照 `:164–176` 云端终端的表格范式）；`admin.md:285`「模型任务」条目提一句；
    - `skills/mao-cli/reference/session.md:335–355`「未 CLI 封装的会话接口」表补两个新端点；
    - `shared/contracts/src/session.ts:1–4` 注释。文档站构建期打包 `skills/mao-cli/reference/*.md`，不用另改。

## 7. 测试与验收

### 自动化

| 层级 | 关键验收 |
|------|----------|
| `message-search.spec.ts` | `resolveSessionSearchLimits` 缺行 / 空值 / 越界回落与夹取；全局并发小于每人并发时按每人生效；`normalizeUserSearchParams` 与 `validateKeywordSearchWindow` 在自定义 `maxDays` 下的边界（N 天通过、N+1 天拒绝、报错文案含 N） |
| `settings.service.spec.ts` | 五个键的区间校验（越界拒绝、空值放行）；`getSessionSearchLimits` 缺行回落默认值 |
| `search-concurrency-limiter.spec.ts` | 默认值用例不变；传入 `limits` 后按新上限拒绝 |
| `session.service.spec.ts` | 面板搜索：读注入的阈值；命中超过 20 个全部返回；候选触 `scanSessions` 上限置 `truncated`；后续批次超时 → 返回已完成批次 + `truncated`，不抛错；首批超时 → 空结果 + `truncated`；闸门拒绝仍抛 `SEARCH_BUSY`；未注入阈值时行为同默认值。`filterSessions`：仅标题 / 仅正文 / 两者都中；工作区范围不带时间窗、含已归档；聚焦范围窗口 = N 天；`groupKey` 非法报 `PARAM_INVALID`；闸门拒绝与首批超时的 `partial` 标记；`scannedSessions` 正确。管理端关键词搜索在自定义 `maxDays` 下的接受与拒绝 |
| `session.routes.spec.ts` | 既有 `:286` 用例不变；两个新端点的参数透传与响应形状 |
| 桌面 vitest | `sessionSearchRange` 带自定义 `maxDays` 的快捷档与校验；`utils/taskListFilter` 的显隐判定 / 提示文案 / 整串高亮切分；`sessionSearchLimits` 的缓存、并发合并、回落；`sidebarVisual` 的 `filterPrimaryText` / `filterSnippetText`；store 过滤域（`listFilter.test.ts`）的防抖、范围透传、代次丢弃、清空作废在途请求、失败与取消的区分、insert-only 入库；`task-index-panel-interaction.test.ts` 补 12 例：搜索框出现位置、防抖与回车、输入法合成、结果替换与高亮 / 摘要 / 已归档标签、Esc 先清过滤、离开范围清空、清空按钮、聚焦范围说明与不全提示、空结果与失败重试、定位清空、点结果行保持过滤、刷新重跑 |
| 管理后台 vitest | `sessionActivityRange.spec.ts` 默认 90 的既有断言不变，加自定义上限用例 |
| 隔离库护栏（已同步修改） | `tests/admin-session-search-bounds.spec.ts`：`hot_kw` 121 个会话全部返回且 `truncated = false`；`result_kw` 21 个；`candidate_kw`（第 121 个，已在 500 以内）返回 1 个；91 天区间仍被拒绝。新增：`/sessions/search-limits` 缺省值；`/sessions/filter` 的标题通道（3 个、`titleHit`）与正文通道（21 个、带摘要）；把「正文扫描会话数上限」调到 100 后面板只剩 100 个且 `truncated = true`、第 121 个不可见，越界保存被拒绝；顺手修正了原用例里对 `role_kw` 的断言（写成了 `toEqual([])`，实际响应恒为对象） |
| 构建 | `cd backend-ts && npm run build && npm test`；`cd desktop && npm run build && npm run test:unit`；`cd admin && npm test && npm run build` |

### 手动验收清单

| # | 操作 | 预期 |
|---|------|------|
| 1 | 工作区总览、折叠页第一层 | 头部有搜索框（2026-12-28 放开） |
| 2 | 进入某工作区二级页 | 「返回 / 新会话」行下方出现搜索框，占位「搜索本工作区的任务」 |
| 3 | 输入某任务标题里的词 | 约 300ms 后列表只剩匹配任务，标题里高亮；头部计数变成「匹配 N 个」 |
| 4 | 输入只在消息正文里出现过的词 | 对应任务出现，标题下显示高亮的命中摘要；摘要里没有「【用户消息】」等包装段落 |
| 5 | 中文输入法打字 | 拼音过程中不发请求、列表不闪 |
| 6 | 搜已归档的任务 | 结果里出现，带「已归档」标签；行内操作是恢复 / 删除；点开能看 |
| 7 | 清空关键词 | 恢复原列表，滚动位置不跳，原列表行顺序不变 |
| 8 | 输入框内按 Esc | 只清空关键词，不退出二级页；再按一次才返回 |
| 9 | 过滤态下点「返回」再进另一个工作区；或退回总览后切聚焦 | 关键词已清空 |
| 10 | 聚焦模式输入关键词 | 搜所有工作区，结果按最近活跃平铺，首行有「正文搜索最近 N 天…」灰字 |
| 11 | 把「扫描会话数上限」临时调到很小（如 5）再搜 | 列表顶部提示「正文只搜到最近 n 个任务，结果可能不全」；标题匹配仍然完整 |
| 12 | 把「查询超时」临时调到最小再搜 | 不报错，显示已扫到的结果与不全提示 |
| 13 | 过滤态下点「新会话」、点顶栏「定位」、从顶部搜索面板跳转 | 列表自动清空关键词，目标行可见 |
| 14 | 过滤态下看头部 | 没有「多选归档」入口；进入多选后关键词被清空 |
| 15 | 过滤态下点刷新 | 列表刷新后仍保持过滤结果 |
| 16 | ≤768px 抽屉里重复 2–8 | 可用；点结果行后抽屉照常收起；返回手势先清过滤 |
| 17 | 安卓壳重复 16 | 同上，无需发原生包 |
| 18 | 管理后台「系统设置 → 模型任务 → 会话搜索」 | 五个数字项，带范围；越界被拦截；保存后回桌面立即生效 |
| 19 | 顶部搜索面板（Ctrl/Cmd+K） | 头部说明显示当前上限；快捷档末项是「近 N 天」；结果不再截到 20 个；超时显示「结果可能不全」而非「搜索繁忙」 |
| 20 | 信号哨兵 / OpenAPI 设置页里的会话搜索 | 文案与校验跟随上限 |
| 21 | 管理后台会话列表关键词搜索 | 提示与日期禁用跟随上限；越界被后端拒绝 |

## 8. 兼容、回退与风险

**兼容与回退**

- 五行设置带默认值插入，旧版后端忽略；回退时保留无害。
- 默认值下唯一的行为变化是面板候选数 100 → 500、结果不再截到 20、超时改为部分结果。`/v1/sessions/search` 的外部调用方会拿到更多 `items`（数组变长，形状不变）。
- 桌面端读不到 `/sessions/search-limits` 时回落默认值，功能不中断。
- 并发上限按实例独立计数（多实例部署下每实例各算），与现状一致。

**风险与已知限制**

- **扫描量上升**：候选从 100 提到 500。V241 覆盖索引把每会话扫描收敛到窗口内的 USER 消息（约占全部消息 2.2%，见该迁移注释），正常账号远用不满预算；重账号可能扫不完，此时返回部分结果并明示，管理员可调大超时或扫描数。实施时在接近生产的数据量上 EXPLAIN 确认每批 SQL 走 `idx_message_session_deleted_role_created`。
- **面板渲染量**：最多 500 个会话 × 2 条示例。实测如卡顿再做增量渲染。
- **标题通道没有条数上限**：极端宽泛的关键词（单字）可能命中成百上千个标题，富化与渲染成本随之上升。实测如需要再加硬上限并提示。
- **列表过滤的片段子查询**：每个命中会话多一次索引扫描（取最近一条命中），只在命中行上求值。
- **结果是一次快照**：过滤期间新建的任务不会自动进结果（定位 / 新建会触发清空，行仍可见）。
- **同版本碎片口径**：见 §6 第 14 条。
- **移动端软键盘**：抽屉内输入时键盘可能遮住部分结果，属既有抽屉输入的通病，本方案不处理。

## 9. 落地清单

### 要做

- [x] 后端：V245 迁移 + 阈值解析与校验 + 限流器参数化 + 扫描执行器 + 面板流程改造 + `filterSessions` + 两个新端点 + 装配
- [x] 管理后台：「会话搜索」卡片 + 会话列表关键词搜索跟随
- [x] 桌面端：store 过滤域 + `TaskFilterResultList` + 行组件适配 + 面板搜索行与交互规则 + 面板 / 两处设置页跟随阈值
- [x] 测试：第 7 节（含隔离库护栏用例同步）
- [x] CHANGELOG 碎片 + 文档同步（§6 第 14–15 条）
- [ ] 手动验收（第 7 节清单，重点 4 / 7 / 9 / 11 / 13 / 18 / 19）

### 不做

- ✗ 顶部搜索面板改成「标题或正文」匹配（对外 Open API 语义，如需另行确认）
- ✗ 列表过滤计入边路任务里的消息、或搜边路任务本身
- ~~✗ 工作区总览层、折叠页第一层的搜索框~~（2026-12-28 已放开）
- ✗ 过滤态下的多选批量归档
- ✗ 快捷键（如列表内 Ctrl/Cmd+F）
- ✗ 搜索面板 / 列表过滤的分页与精确总数
- ✗ 管理后台关键词搜索改用新执行器（只跟随天数上限与并发）
- ✗ 修复存量 `title LIKE` 无 ESCAPE（2026-10-26 方案 C15，本期新 SQL 自带转义）
- ✗ 新增 mao-cli 命令（无 CLI 行为变化，只同步文档）
- ✗ 安卓原生改动（远程加载同一前端）
- ✗ Playwright E2E 新用例

## 附录 A：实现与设计的出入（落地后回填）

| # | 设计 | 实现 | 原因 |
|---|------|------|------|
| A1 | `settings.repository.ts` 新增 `listByKeys`，一次查出五行 | `getSessionSearchLimits()` 用既有 `getOpt` 五路并行直读 | 少一个仓储方法；`getOpt` 本就不缓存，五次主键查询开销可忽略 |
| A2 | 越界值「夹到区间」 | 越界 / 非整数一律回落默认值 | 保存入口已按区间校验，越界值只可能来自手工改库，回默认比夹取更可预期 |
| A3 | `withSearchBudget` 总是用阈值覆盖闸门上限 | 只在注入 `searchLimits` 时覆盖（`limiterOverride`） | 既有单测用 `new SearchConcurrencyLimiter(1, 1)` 验证并发，不注入时不能被系统设置改写 |
| A4 | 面板「示例」阶段受扫描的**剩余**预算约束 | 示例阶段有自己的一份等长预算 | 扫描阶段用满预算后示例一条都取不到，会让「命中了却列不出来」在超时边缘变成常态 |
| A5 | 片段用相关子查询 `ORDER BY m.id DESC LIMIT 1` | 窗口函数 `ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY id DESC)` | 同一批要带多个会话的片段，相关子查询每行执行一次；窗口函数一次扫描取齐 |
| A6 | 仓储方法 `selectContentMatchedSessionIds`、`listSessionsByIds` | `selectContentMatchedSessions` + 通用的 `selectSessionIds`；最终排序与富化分两步 | 命名如实反映返回的是会话行而非 id；`selectSessionIds` 被标题通道 / 候选 / 最终排序三处复用 |
| A7 | 搜索框用 `el-input` | 独立组件 `TaskListSearchBox.vue` + 原生 `<input>` | `el-input` 在合成期间同样会触发 `input`；要自己接 `compositionstart` / `compositionend`，不如用原生输入框，两层头部还能各放一个 |
| A8 | 结果提示文案「正文只搜到最近 {n} 个任务…」「正文搜索繁忙，本次只按标题匹配」 | 「消息正文只检查了最近活跃的 {n} 个任务，结果可能不全」「消息正文没有检查完，结果可能不全」 | `scannedSessions = 0` 的成因不止闸门拒绝（首批即超时也是），文案不指认具体原因 |
| A9 | 过滤态下 `l2Meta` / `l1Count` 显示匹配数 | 两个计数不改，匹配数放结果首行 | 这两个计数描述的是分组 / 聚焦本身，清空关键词后要原样回来；改动它们还会牵动既有用例 |
| A10 | 行组件 props `filterKeyword` / `filterTitleHit` / `filterSnippet` | `filterKeyword` / `filter` / `showArchivedTag` | 高亮对主、副文本都做，不需要 `titleHit`；已归档行在结果里要打标签、在已归档区里不打，需要一个独立开关 |
| A11 | 高亮复用 `highlightParts` | 新写 `listFilterParts`（整串字面量） | `highlightParts` 按空白拆词并剥 `+` / `-` / 引号，是搜索面板多词语法的口径；列表过滤是单串 `LIKE` |
| A12 | 搜索面板「日期禁用跟随 `maxDays`」 | 只改报错文案与快捷档 | 日期面板原本就没有禁用逻辑，超出上限一直是提交时提示 |
| A13 | 新增 `ensureSessionEntities`，搜索响应只入库、不动投影 | 一致；另在 `stores/session.ts` 以 `listFilterKeyword` 等带前缀的名字导出 | 避免与其它域的 `reset` / `status` 重名 |
| A14 | 隔离库护栏只改断言 | 断言之外补了阈值即时生效、列表过滤两路命中、90 天正文窗口、IM 包装摘要的段落，并修正 `role_kw` 的错误断言 | 「改完即生效」与列表过滤是本期需求的一部分；`toEqual([])` 在改动前就不成立（响应恒为对象） |
| A15 | 摘要在客户端经 `lastUserPreviewText(snippet)` 剥 IM 段落包装即可 | 改到服务端：`searchSnippet` 优先在剥掉包装的用户正文上建片段，客户端那层保留 | 视觉自检发现残片：片段窗口往前多取 80 字上下文，关键词靠近正文开头时正好切到「【用户消息】\n发送人：」的包装尾部，而剥离函数只认整条消息的开头，剥不掉这段。顶部搜索面板与 admin 会话列表用同一个 `searchSnippet`，一并修掉（存量问题）。关键词只在包装里时仍按原文建，命中语义不变；非用户消息不剥 |
| A16 | 首版实现即终态 | 评审后的修复补丁（随首版同分支落地）：①搜索框绑定改 `v-model`（指令 beforeUpdate 带 `el.composing` 守卫，请求在途 loading 翻转的重渲染不再打断输入法合成）；②过滤命中实体进独立旁路表 `filterEntities`，不进主实体表——否则 `updateSession` 的「深链注入」门槛（`!existing`）会被过滤结果永久击穿，托盘遍历也会混入；③`revealActiveSession` 的清词只对明确导航（会话切换 / 定位按钮）生效，`sidebarRevealKey` 的收合 / inGroup / 归档翻转不再误清关键词；④结果区 loading 时沿用旧结果渲染、首字符防抖期显示「搜索中」，消除空白与闪烁；⑤L2 `fillVisibleGroup` 加过滤态守卫（对齐 L1），防短结果触发整组翻页风暴；⑥行内重命名 Esc 阻断冒泡（不再连带清词）、清空按钮点击后焦点回输入框、输入法组合期 Esc 不清词；⑦默认日期区间随上限收窄（`defaultSessionSearchRange(maxDays)`）；⑧搜索浮窗 truncated 提示改通用文案（接口不带实际扫描数）；⑨注释口径修正（越界回落默认值非夹取）、settings.md「其余三项」、后端 5 字段阈值类型改名 `SessionSearchRuntimeLimits` 与契约 2 字段类型区分 | 子代理代码评审（2026-12-20）确认的 P1/P2 与可低成本一并处理的 P3；①在评审中被 jsdom 实测复现 |
