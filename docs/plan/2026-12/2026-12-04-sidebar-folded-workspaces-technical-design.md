# 左侧任务栏「折叠区」技术方案

> 状态：已实施（2026-12-09 按代码核实）；原状态：待评审（需求与关键决策已与需求方确认）
> 日期：2026-12-04
> 范围：桌面端（Web / Electron / 安卓共用前端）+ 后端（偏好存储）

## 0. 修订记录

| 版本 | 说明 |
|------|------|
| v1 | 初版：折叠区入口行 + 折叠工作区列表页 + 偏好持久化 + 待处理聚合徽标 |
| v2 | 评审修订：迁移改 `JSON NULL`（照 V221，NOT NULL 会迁移失败）；补 `loadPrefs` 判定条件与未登录 persistPrefs 写入；定位区分手动 Aim（toast）与程序化 reveal（切模式）；`l1Count` 三支口径；空折叠页自动回标准；`exitFocus` 已清二级页事实；sidebarVisual 路径修正 |
| v2.1 | 实测修正：入口行点击不关移动端抽屉（模式切换类入口不适用组行范式）；移除入口行上方虚线；折叠头像改归档箱图标（原托盘+下落箭头形似下载） |
| v2.2 | 存量清理（需求方拍板「彻底清理」）：双层列表后已死的 groupOrder 拖拽排序与 collapsedGroups 展开/收起整体移除——前端死代码 + 停发字段 + 契约删字段 + V224 DROP COLUMN；别名/头像/折叠偏好不受影响 |

## 1. 需求背景

左侧任务栏第一层是「工作区（分组）列表」，按最近活跃排序。当工作区特别多时列表显得杂乱，其中充斥大量机器人通道类工作区（飞书群 / 飞书私聊 / 钉钉群 / 钉钉私聊 / 嵌入等），用户并不想在主列表看到它们。

参考飞书「折叠的会话」的交互：用户可将某些工作区**折叠**，被折叠的工作区从主列表移出，集中收进一个固定的「折叠区」入口行；点击入口进入折叠工作区列表页，可查看并移出。

## 2. 需求描述（已拍板）

1. **折叠入口**：工作区（分组）行右键菜单新增「折叠工作区」；折叠后该组从标准列表第一层消失，集中收进「折叠区」入口行。
2. **入口行样式**：专用头像（收纳箱图标，不可自定义）、固定名称「折叠区」（不可重命名），副标题默认「n个工作区」；**存在待处理项时副标题切换为「m个待处理」，头像加红点**（防折叠区变黑洞，见 5.6）。
3. **入口位置**：不固定在头部也不固定在尾部，**固定插入在第 10 行**（1-based，前 9 个组之后）；未折叠组不足 10 个时放末尾。即 0-based 插入下标 `min(9, 未折叠组数)`。
4. **空折叠区不显示**：n=0 时不渲染入口行；首次折叠后出现，全部移出后消失。
5. **折叠页**：点击入口行进入折叠工作区列表页，样式参照现有工作区列表页：
   - **不显示「新会话」按钮**；头部保留「聚焦」「刷新」「定位」三个功能图标；
   - 头部增加「返回」pill 返回标准列表（同二级页返回样式）；
   - 列表按现有分组行样式渲染（可右键、可重命名/换头像），**不显示底部「已归档」区**；
   - 点击某折叠组进入其二级会话列表页（复用现有二级页机制，组内「新会话」保留，新建会话不改变该组折叠状态）。
6. **移出**：折叠页内分组行右键「移出折叠区」，移出后组回到标准列表原排序位置（最近活跃排序天然决定）。
7. **聚焦切换语义（已拍板不改）**：`exitFocus` 固定回标准列表，不做「返回来源页」记忆——从折叠页进聚焦、再退出会落在标准列表，接受该取舍。
8. **语义边界**：折叠 ≠ 归档 ≠ 免打扰。折叠**只影响标准模式第一层的显示行集合**，不影响：
   - 聚焦模式（全量活跃平铺，折叠组内的运行中 / 待审批任务照常露出——这是防漏的安全网，明确保留）；
   - 全局搜索、WS 未读推送、消息通知、归档语义、二级页数据。
9. **一期不做**（见 9 落地清单「不做」）：拖拽分组到折叠区行直接折叠、折叠区入口行自身的右键管理菜单、折叠页内组拖拽排序。

## 3. 现状分析（代码事实）

### 3.1 前端

| 事实 | 位置 | 说明 |
|------|------|------|
| 第一层分组列表 | `desktop/src/components/task/TaskIndexPanel.vue` `groupedSessions` computed | 按 `cloudGroupKey(s)` 从会话推导分组，`compareGroupsByRecentActivity` 排序（`desktop/src/components/task/sidebarVisual.ts:110`）；**纯显示层推导**，过滤显示不影响数据 |
| 分组 key 构成 | `desktop/src/utils/cloud-project.ts` `cloudGroupKey` | `LOCAL:{路径}` / `CLOUD:{项目}` / `FEISHU_GROUP:{ws}` / `FEISHU_PRIVATE:{agentId}` / `DINGTALK_*` / `EMBED:{agentId}` / `SIGNAL` / `CLOUD:临时工作区`；由路径 / projectKey / chatId 推导，**跨会话稳定**，适合做折叠键 |
| 模式状态 | `desktop/src/views/task/TaskView.vue:180` `listMode = ref<'standard' \| 'focus'>('standard')` | TaskView 单一事实源，不持久化；经 prop + `update:listMode` 传入 TaskIndexPanel |
| 二级页机制 | TaskIndexPanel `viewingGroupKey` / `viewingGroup` computed | `groupedSessions.find(key)` 查找；`isDetail = listMode !== 'focus' && viewingGroup != null`；`watch(groupedSessions)` 组消失时自动清空。**分组列表若用「过滤」而非「剔除」，二级页对折叠组天然可用** |
| 定位 / 深链 reveal | `desktop/src/utils/taskSidebarReveal.ts` `planGroupReveal` + TaskIndexPanel `revealActiveSession` / `sidebarRevealKey` | 标准分支基于 `groupedSessions`（全量）查找目标组并置 `viewingGroupKey` → **折叠组可被定位直接打开到二级页**，无需变更折叠集合 |
| 待处理口径 | TaskIndexPanel `statusOf` / `isActionableStatus`（`sidebarVisual.ts`）+ `standardActionableCount` 聚合范式 | 折叠徽标可完全复用该口径，纯前端可算，无需后端新字段 |
| 分组右键菜单 | `TaskContextMenu.vue` 分组菜单（重命名 / 重置名称 / 更换头像 / 恢复默认头像）+ TaskIndexPanel `openGroupContextMenu` | 守卫 `isGroupRenameable(key)` 现恒为 true（方案 A 全放开，`cloud-project.ts:216`），**全部分组均可弹出菜单**，新增菜单项无守卫障碍 |
| 分组行渲染 | `TaskSessionGroupList.vue` | 行结构 / 头像 / 别名 / 拖拽 props 齐全；折叠页与标准列表共用 |
| 头像组件 | `TaskSidebarAvatar.vue`，`GroupIconKind = 'feishu' \| 'dingtalk' \| 'weixin' \| 'cloud' \| 'embed' \| 'folder' \| 'signal'`（desktop 内部类型，非契约） | 新增 `'fold'` kind 加一段 svg 即可；`groupKindLabel`（components/task/sidebarVisual.ts）需同步 |
| 偏好持久化 | `desktop/src/composables/useTaskPanelPrefs.ts` | `PUT /user-preferences/task-panel`，300ms 防抖串行化 + 乐观锁 `expectedVersion` + 3032 冲突重取合并（`mergeWithServerThenSave`）；未登录走 localStorage 兜底（仅 order / aliases） |
| 拖拽排序 | `onDragEnd` → `saveOrder`（groupOrder） | **存量事实：`sortGroups` 无调用方，groupOrder 目前只存不用**，渲染纯按活跃排序。本期不处理该存量问题，折叠与拖拽无实际交互 |
| 移动端 | `usePanelLayout` ≤768px 左侧任务栏为抽屉；长按即 `contextmenu` | 同一组件复用，折叠功能天然可用，不触「不做移动端布局重构」红线 |

### 3.2 后端

| 事实 | 位置 | 说明 |
|------|------|------|
| 偏好接口 | `backend-ts/src/preference/preference.routes.ts` `GET/PUT /v1/user-preferences/task-panel` | 已存在 |
| 保存语义 | `task-panel-preference.service.ts` `save` | 读-改-整行写 + `expectedVersion` 乐观锁，冲突抛 `PREFERENCE_CONFLICT`(3032)；`groupAliases/groupAvatars` 已有「undefined = 旧客户端未传，保留已有值」语义 |
| 存储 | 表 `user_task_panel_preference`，JSON 列 `group_order / collapsed_groups / group_aliases / group_avatars` | 迁移先例 V122（aliases）/ V221（avatars）/ V222（session avatar，当前最新）；新列照 V221 模式加 |
| 契约 | `shared/contracts/src/preference.ts` `TaskPanelPreferenceState` | 四字段；新增 `foldedGroups` 需契约 + 后端 types 同步 |

## 4. 技术选型

- **折叠是纯显示层 + 用户偏好**：不改会话数据、不改聚焦 / 搜索 / WS / 归档链路；后端仅偏好表加一列 JSON。
- 折叠集合持久化走既有 `/user-preferences/task-panel` 管道（多端同步、乐观锁、冲突合并全部继承）。
- 标准列表组合逻辑抽**纯函数**（输入分组 + 折叠集合，输出可见组 + 折叠入口行位置/徽标），便于 vitest。
- 折叠页复用 `TaskSessionGroupList` 与二级页机制，不新做列表组件。
- 不加 Playwright E2E（vitest 单测 + 手动验收，同 2026-08-09 归档方案先例）。

## 5. 功能设计

### 5.1 数据模型与持久化

**契约**（`shared/contracts/src/preference.ts`）：

```ts
export interface TaskPanelPreferenceState {
  groupOrder: string[];
  collapsedGroups: string[];
  groupAliases: Record<string, string>;
  groupAvatars: Record<string, string>;
  /** 折叠的工作区（分组）key 列表。按用户保存，不随工作区共享。 */
  foldedGroups: string[];
}
```

**后端**：

- 迁移 `V223__add_folded_groups.sql`（编号以合入时实际为准）：
  `ALTER TABLE user_task_panel_preference ADD COLUMN folded_groups JSON NULL COMMENT '折叠的工作区 key 列表' AFTER group_avatars;`
  （照 V221 先例用 `JSON NULL`：JSON 列无隐式默认值，对存量行 `ADD COLUMN … NOT NULL` 在严格模式下 ALTER 直接失败；`parseStringList(null)` 已归一为 `[]`，NOT NULL 无收益。）
- `types.ts`：`UserTaskPanelPreference.foldedGroups?: string | string[] | null`；`TaskPanelPreferenceSaveState.foldedGroups?: string[]`。
- `task-panel-preference.service.ts`：
  - `get`：`parseStringList(row.foldedGroups)`；
  - `save`：**`undefined = 旧客户端未传，保留已有值**（与 aliases/avatars 同款，防止旧版桌面端并发保存把新端折叠集合清空）；显式传数组才覆盖；`dedupe` + trim + 空 key 过滤；
  - `emptyState` 补 `foldedGroups: []`；
  - `preference.repository.ts` 的 insert / update 列清单同步。
- 不设条数上限（组数量级 = 用户工作区数量级，远小于会话数；dedupe 后天然有限）。

**前端 `useTaskPanelPrefs.ts`**：

- 新增 `foldedGroups = ref<Set<string>>`；API：`isGroupFolded(key)` / `foldGroup(key)` / `unfoldGroup(key)`；任何变更走既有 `scheduleSave()`（300ms 防抖 + 串行 PUT）。
- PUT body 增 `foldedGroups: Array.from(foldedGroups.value)`。
- `mergeWithServerThenSave`（3032 合并）：`mergedFolded = new Set([...serverFolded, ...localFolded])` —— **并集策略**，与 `mergedCollapsed` 同款（折叠是用户显式意图，两端并集最不丢数据）。
- 未登录兜底：localStorage key `task-group-folded`（`LEGACY_FOLDED_KEY`），读 / 写对齐 `LEGACY_ALIASES` 现有模式；**`persistPrefs` 的 `!getToken()` 分支同步写 folded**（现只写 aliases），并新增 `clearLegacyFolded()` 与既有 `clearLegacy*` 同步调用。
- `loadPrefs` 服务端读取并还原 Set；**「服务端有偏好」判定条件必须加 `serverFolded.length > 0`**（useTaskPanelPrefs.ts:226 现判定 order / collapsed / aliases / avatars 四项任一非空）——否则用户唯一偏好就是折叠集合时（新设备登录、其余四项全空）落入 localStorage 分支，折叠状态静默丢失；else 与 catch 分支同样还原 folded。

**死 key 策略**：分组消失（最后一个会话被删）**不清理**折叠集合里的 key——LOCAL 目录将来重建仍保持折叠，语义无害；展示与计数只统计「当前存在的组」（`folded ∩ groupedSessions`）。现有 `watch(groupedSessions)` 清 `viewingGroupKey` 的兜底已覆盖二级页。

### 5.2 标准列表组合（纯函数）

新文件 `desktop/src/utils/taskSidebarFold.ts`：

```ts
export interface FoldEntryView {
  /** 0-based 插入下标（在可见组行之间 / 末尾） */
  index: number
  /** 当前存在的折叠组数 n */
  count: number
  /** 折叠组内待处理会话数 m（口径见 5.6；副标题「m个待处理」与红点同源） */
  pendingCount: number
}

export function composeStandardGroups<T extends { key: string }>(
  groups: T[],
  folded: Set<string>,
): { visible: T[]; foldEntry: FoldEntryView | null }
```

规则：

- `visible = groups.filter(g => !folded.has(g.key))`（**过滤显示，groupedSessions 本体保持全量**，二级页 / 定位 / 组分页全靠它）；
- `n = folded ∩ groups` 的有效 key 数（死 key 不计）；`n === 0 → foldEntry = null`；
- `index = visible.length >= 10 ? 9 : visible.length`（1-based 第 10 行；不足 10 组放末尾）；
- 折叠得越多入口越靠前（折叠后剩余组少时入口自然前移），始终可见，符合「靠前但不占头部」的定位。

TaskIndexPanel 的 `groupedSessions` computed 改为返回全量（不变），新增 `standardVisible = composeStandardGroups(groupedSessions, foldedGroups)`；`l1Count`（count-pill）改**三支**：standard =「可见行数 = visible.length + (foldEntry ? 1 : 0)」（与列表实际渲染一致）、**folded = n（folded ∩ 现存组）**、focus 不变——现 computed 只有 focus / else 两支（TaskIndexPanel.vue:1445），folded 会静默落到 else 返回全量组数，必须显式加分支。

### 5.3 渲染与三态模式

**入口行**：`TaskSessionGroupList.vue` 新增可选 prop `foldEntry?: FoldEntryView` + emit `open-fold`，在 `v-for` 内 `index === foldEntry.index` 时渲染折叠行（复用 `group-header` 行结构 + 专用 class）：

- 头像：`TaskSidebarAvatar` 新 kind `'fold'`（`GroupIconKind` 联合 + 收纳箱 svg：托盘 + 下落箭头风格，参照飞书折叠图标语义）；`groupKindLabel('fold') = '折叠区'`；
- 名称固定「折叠区」，**不提供重命名 / 换头像**（别名 / 头像 map 不含此虚拟行，右键菜单走单独分支）；
- 副标题：`m > 0 ? 'm个待处理' : 'n个工作区'`；红点（复用 `btn-dot` 视觉）跟随 `m > 0`；
- **不绑拖拽 handlers**（不可拖、不可作为落点；拖拽既有 handlers 保持不变）；
- 点击 → `enterFolded()`：TaskView `listMode = 'folded'`。

**`listMode` 三态**：`'standard' | 'focus' | 'folded'`（TaskView 类型放宽，默认 `standard`，不持久化）。

- **折叠页第一层**：标题「折叠区」，count-pill = n；头部保留 Bell（聚焦）/ Refresh（刷新）/ Aim（定位），**无新会话按钮**；加「返回」pill（同 L2 的 `back-pill-btn`，返回标准列表）；列表 = `groupedSessions.filter(folded)` 复用 `TaskSessionGroupList`（拖拽 props 传 no-op）；**不渲染 `TaskArchivedSection`**；
- **折叠页二级**：`viewingGroup` 机制原样生效（folded 态同样允许 `isDetail`，现有判定 `listMode !== 'focus' && viewingGroup != null` 天然涵盖）；L2 内刷新 / 定位 / 多选归档 / 「在文件管理器中打开」/ 组内「新会话」全部保留；「返回」回折叠页第一层（`leaveGroup` 只清 `viewingGroupKey`，天然回当前模式 L1）；
- **Bell 按钮**：folded 态 title/aria 与 standard 态相同（「聚焦模式：…」）；进入 focus；`exitFocus` 固定回 standard（已拍板，不改）——现实现已清 `viewingGroupKey`（TaskIndexPanel.vue:594），从折叠页二级进聚焦再退出落在标准第一层，无残留二级页；
- **Esc 层级**：现有 `onGlobalKeydown` 顺序（多选 → 菜单 → 编辑态 → `isDetail` 二级 → focus）中，`isDetail` 分支已覆盖折叠页二级；需**补一个 folded 第一层分支**：Esc 从 folded 回 standard（插在 focus 分支旁）；
- **空折叠页**：folded 第一层内移出最后一个折叠组（n=0）时**自动回 standard**（与「空折叠区不显示入口」原则一致，评审拍板）；Esc / 返回 pill 兜底；
- **移动端抽屉**：入口行点击**不关闭抽屉**（实测修正 v2.1：进入折叠页与 Bell 切换模式同类，关闭抽屉会让用户误以为误触退出；组行点击关抽屉的范式不适用于模式切换类入口）；
- 刷新按钮：`refreshSessions` 现有逻辑不变（sessions / focus / archived 三路刷新均与折叠无关）。

### 5.4 右键菜单

`groupContextMenu` 增加 `zone: 'standard' | 'folded'` 标记（`openGroupContextMenu` 按当前 listMode 写入）；`TaskContextMenu.vue` 分组菜单按 zone 增项：

- standard 分组菜单：首项「折叠工作区」（divider 与既有项隔开）；
- folded 分组菜单：首项「移出折叠区」；
- 其余项（重命名 / 重置名称 / 头像）保持，折叠页内别名 / 头像仍可维护（折叠行副标题不显示别名，但组行在折叠页内显示别名）；
- 折叠区入口行自身**无右键菜单**（一期不做管理菜单）；
- 操作成功后 toast：`已折叠` / `已移出折叠区`（行位置变化大，需操作可见性反馈）；
- 菜单守卫 `openGroupContextMenu` 不动（现恒可开）。

`menuFoldGroup(key)` / `menuUnfoldGroup(key)`：仅改 `foldedGroups` + `scheduleSave`，不动会话数据；**折叠活跃会话所在组允许**，不跳转不清 `activeSessionId`，聊天面板不受影响。

### 5.5 定位与 reveal

**手动 Aim 与程序化 reveal（深链 / 搜索结果 / 消息激活）必须分开**：reveal 的标准分支是 focus 的 else（TaskIndexPanel.vue:1204），folded 态自动落入；深链 `/tasks/{id}`、搜索点击、会话激活全部经 `revealActiveSession` 同一条路径。「不在折叠区 → toast」类守卫只能放在手动按钮 handler，**严禁放进共享 reveal 路径**，否则深链 / 搜索会被 toast 挡住不导航。

- **标准模式定位**（Aim / 深链 `/tasks/{id}` / `revealActiveSession`）：`planGroupReveal` 基于 `groupedSessions` 全量查找——目标组已折叠时**直接进入该组二级页**（`viewingGroupKey` 置为折叠组 key），组保持折叠状态不自动移出。用户定位即查看，关掉二级页回标准列表该组仍折叠。现有代码零改动即可获得此行为，写入验收项确认；
- **程序化 reveal（folded 态）**：共享路径不设「不导航」类守卫——`viewingGroup` 查全量 `groupedSessions`，二级页对任何组都能打开。唯一改动点：`revealActiveSession` 标准分支拿到 `plan.groupKey` 后，folded 态且目标组不在折叠集合 → 先 `update:listMode → 'standard'` 再继续（一行）；目标组在折叠集合 → 维持 folded 态直接开其二级页；
- **折叠页手动 Aim**：目标组在折叠集合 → 进入其二级页；不在折叠集合 → `ElMessage.info('当前会话不在折叠区')`（按钮保持可点，不置灰——信息比禁用更可解释）——**仅此按钮 handler 加守卫**；
- **聚焦模式**：定位逻辑不变（focus 分支与折叠无关）；
- `sidebarRevealKey` 不区分 standard / folded（同 std 前缀），folded 态下 reveal 复用标准分支，无需新状态。

### 5.6 待处理聚合（防黑洞）

口径完全复用 TaskIndexPanel 既有范式：

```
m = Σ over (folded ∩ existing) 组内会话: isActionableStatus(statusOf(session))
```

- `statusOf` 已聚合 phase / running / treeRunning / treeUnread / 边路缓存 / 待审批 / 待回答 / 失败（TaskIndexPanel.ts 既有实现），WS 实时事件驱动响应式更新，**无需后端新字段、无需新推送**；
- 副标题「m个待处理」与头像红点同源（同一 computed）；
- 双保险：聚焦模式不受折叠影响，折叠组内待审批 / 失败任务在聚焦列表照常置顶露出。

### 5.7 明确不变的行为

| 项 | 行为 |
|----|------|
| 聚焦模式数据源与排序 | 不变（全量 ACTIVE 平铺，含折叠组） |
| 全局搜索 | 不变（折叠组内会话仍可搜到） |
| WS 推送 / 通知 / 免打扰 | 不变（折叠不是静音） |
| 归档（会话级） | 不变；已归档区仍在 standard / focus 底部渲染，folded 页不渲染 |
| 取消归档到折叠组 | 会话回到其组（组仍折叠，行在折叠页二级可见） |
| 组内分页（`getGroupMeta` / `loadMoreInGroup`） | 不变（按 key，全量数据未动） |
| 分组别名 / 头像 | 不变，折叠页内继续可用 |

## 6. 实现步骤

### 阶段一：契约与后端

1. `shared/contracts/src/preference.ts`：`TaskPanelPreferenceState` 加 `foldedGroups: string[]`。
2. 迁移 `V223__add_folded_groups.sql`（`folded_groups JSON NULL AFTER group_avatars`，照 V221 先例）。
3. `backend-ts/src/preference/types.ts`：`UserTaskPanelPreference` / `TaskPanelPreferenceSaveState` 加字段。
4. `task-panel-preference.service.ts`：`get` / `save`（undefined-keep 语义）/ `emptyState` / 归一化（dedupe + trim + 空 key 过滤）。
5. `preference.repository.ts`：列映射同步。
6. 后端单测：undefined 保留 / 显式 `[]` 清空 / dedupe / 坏 key 过滤 / 乐观锁行为不回归。

### 阶段二：前端偏好层

7. `useTaskPanelPrefs.ts`：`foldedGroups` Set + `isGroupFolded` / `foldGroup` / `unfoldGroup` + PUT body + 3032 并集合并 + 未登录 localStorage 兜底（`persistPrefs` 未登录分支写入 + `clearLegacyFolded`）+ `loadPrefs` 还原（判定条件加 `serverFolded.length > 0`，else / catch 分支同步）。

### 阶段三：前端 UI

8. `desktop/src/utils/taskSidebarFold.ts`：`composeStandardGroups` 纯函数。
9. `TaskSidebarAvatar.vue` + `cloud-project.ts`（`GroupIconKind`）+ `sidebarVisual.ts`（`groupKindLabel`）：`'fold'` kind + 收纳箱 svg + 文案。
10. `TaskSessionGroupList.vue`：`foldEntry` 可选 prop + `open-fold` emit + 折叠行模板（不绑拖拽）。
11. `TaskContextMenu.vue`：分组菜单 zone 化 + 「折叠工作区」/「移出折叠区」首项。
12. `TaskIndexPanel.vue`：
    - `standardVisible` / `foldBadge` computed（复用 `statusOf` + `isActionableStatus`）；
    - `enterFolded` / `leaveFolded` / `menuFoldGroup` / `menuUnfoldGroup`；
    - 折叠页第一层渲染（头部按钮条件、返回 pill、无归档区、无新会话）；入口行点击**不关抽屉**；
    - `l1Count` 三支口径（standard / folded / focus）；Esc folded 分支；空折叠页（n=0）自动回 standard；
    - reveal：folded 态且目标组未折叠 → 程序化路径切回 standard（仅此一处改 `revealActiveSession`）；折叠页 Aim 按钮「不在折叠区」info toast（仅手动 handler）。
13. `TaskView.vue`：`listMode` 类型放宽为三态。

### 阶段四：测试与文档

14. 前端 vitest（见 7 节）。
15. CHANGELOG：`changelog/unreleased/2026-12-04-sidebar-folded-workspaces.md`（小节：后端 / 前端（桌面 / Web / 安卓））。
16. 文档：README 无桌面端功能清单小节（产品级卖点列表不适合塞侧栏细节），功能说明补在 `skills/mao-cli/reference/desktop.md` 左侧任务栏段落（AGENTS.md「对应文档」语义）。

## 7. 测试与验收

### 自动化

**后端 vitest（`cd backend-ts && npm test`）**：
- `get`：空行 → `foldedGroups: []`；有值 → 解析还原。
- `save`：undefined 保留已有值（旧客户端并发写不清空）；显式 `[]` 清空；显式数组覆盖；dedupe / trim / 空 key 剔除。
- 乐观锁 3032 行为不回归（既有用例护航）。

**前端 vitest（`cd desktop && npx vitest run`，CI 现有步骤覆盖）**：
- `composeStandardGroups`：≥10 组插第 10 行（0-based 9）；<10 组放末尾；n=0 无入口；死 key 不计入 n；过滤正确且不改输入顺序。
- 徽标聚合：折叠组含待审批 / 失败 / 未读会话 → `m > 0`；全部空闲 → `m = 0`；活跃会话所在组被折叠仍计数。
- `useTaskPanelPrefs`：fold / unfold 往返；PUT body 含 `foldedGroups`；3032 合并为服务端 ∪ 本地；未登录走 localStorage（读 / 写）；服务端仅 foldedGroups 非空（其余四项全空）仍走服务端还原分支。
- reveal：折叠组被定位 → `viewingGroupKey` 命中（进入二级页），折叠集合不变；folded 态且目标组未折叠 → 程序化定位切回 standard。
- `groupKindLabel('fold')` 文案；`TaskContextMenu` 按 zone 渲染对应菜单项。

### 手动验收清单

| # | 操作 | 预期 |
|---|------|------|
| 1 | 标准列表分组行右键 | 菜单首项「折叠工作区」，其余项不变 |
| 2 | 点「折叠工作区」 | 该组从标准列表消失，折叠区入口行出现/计数 +1，toast「已折叠」 |
| 3 | 折叠区入口行 | 名称「折叠区」、收纳箱头像、副标题「n个工作区」；<10 组时在末尾，≥10 组在第 10 行 |
| 4 | 折叠含待审批 / 失败 / 未读会话的组 | 副标题变「m个待处理」+ 头像红点；聚焦模式仍能看到该任务 |
| 5 | 点击折叠区入口 | 进入折叠页：标题折叠区、count=n、有返回 pill + 聚焦 / 刷新 / 定位图标、无新会话按钮、无已归档区 |
| 6 | 折叠页点某组 | 进入其二级会话列表，组内「新会话」可用，新建会话后组仍折叠 |
| 7 | 折叠页组右键 | 菜单首项「移出折叠区」；移出后组回标准列表（按活跃排序位置），toast「已移出折叠区」 |
| 8 | 全部移出 | 折叠区入口消失，自动回标准列表；Esc / 返回 pill 兜底可用 |
| 9 | 标准列表点「定位」（当前会话属折叠组） | 直接进入该组二级页，组仍保持折叠 |
| 10 | 折叠页点「定位」（当前会话不在折叠区） | info 提示「当前会话不在折叠区」 |
| 11 | 折叠当前活跃会话所在组 | 聊天面板不受影响，activeSession 保持 |
| 12 | 从折叠页进聚焦再退出 | 落在标准列表（已拍板行为） |
| 13 | 折叠页 Esc | 第一层 Esc 回标准列表；二级页 Esc 回折叠页第一层 |
| 14 | 折叠后刷新页面 / 换端（Web ↔ Electron ↔ 安卓同账号） | 折叠集合还原；另一端折叠的组本端同步折叠 |
| 15 | 旧版本客户端与新版本并发保存偏好 | 新端折叠集合不被旧端 PUT 清掉（undefined-keep） |
| 16 | 删除折叠组内全部会话 | 组从折叠页消失，n 相应减少；同 LOCAL 目录新建会话后组仍折叠 |
| 17 | ≤768px 抽屉长按分组行 | 与右键同菜单，折叠 / 移出可用 |
| 18 | 折叠区入口行拖拽 / 落点 | 不可拖、不可落 |
| 19 | folded 态下点深链 / 搜索结果（目标组未折叠） | 自动切回标准列表并定位；目标组已折叠时留在折叠态直接开其二级页 |

## 8. 风险与已知限制

- **折叠区黑洞的残余风险**：徽标 + 红点 + 聚焦模式三重兜底后，若用户仍忽略提示，折叠组内待审批任务依旧会卡住——与飞书折叠会话同等的接受度，不做强制弹窗。
- **从折叠页进聚焦、退出落标准列表**：已拍板接受（`exitFocus` 不做来源记忆）。
- **折叠页组数无分页**：组数量级远小于会话数（用户的折叠动机就是收敛列表），可接受；将来组数破百再评估。
- **groupOrder 拖拽排序存量失效**（`sortGroups` 无调用方）：本期不修，折叠与拖拽无实际交互；若后续修复拖拽排序，需同步考虑折叠行的插入下标。
- **3032 并集合并的语义**：两端同时操作折叠集合（一端折叠、另一端移出）合并结果为并集（保持折叠）。低频场景，接受。
- **契约向后兼容**：`TaskPanelPreferenceState` 新增必填字段 `foldedGroups`——已核实该契约仅在 `shared/contracts` 内部被引用（desktop 直接消费 axios 响应、admin 无引用面），加必填字段无前端编译影响；后端 `emptyState` 与 service 同步补齐即可。

## 9. 落地清单

### 要做

- [ ] 契约：`TaskPanelPreferenceState.foldedGroups`
- [ ] 后端：V223 迁移 + types + service（undefined-keep / dedupe / 空 key 过滤）+ repository 列映射 + 单测
- [ ] 前端 prefs：`foldedGroups` Set + fold/unfold API + 3032 并集合并 + 未登录 localStorage 兜底（persistPrefs 写入）+ loadPrefs 判定条件与还原
- [ ] 前端 UI：`composeStandardGroups` 纯函数 + `'fold'` 头像 kind + 折叠行渲染 + 三态 listMode + 折叠页（头部按钮 / 返回 pill / 无归档区）+ 菜单 zone 化 + 徽标聚合 + reveal 区分（程序化切模式 / Aim toast）+ Esc 分支 + l1Count 三支口径 + 空折叠页自动回标准 + 移动端抽屉关闭
- [ ] 测试：后端 service 单测 + 前端 vitest（组合函数 / 徽标 / prefs / reveal / 菜单）
- [ ] CHANGELOG unreleased 条目 + mao-cli desktop.md 功能说明补段
- [ ] 手动验收（第 7 节清单，重点 3 / 4 / 9 / 14 / 15 / 19）

### 不做

- ✗ 拖拽分组到折叠区行直接折叠（二期候选）
- ✗ 折叠区入口行自身的右键管理菜单（「全部移出」等，二期候选）
- ✗ 折叠页内组拖拽排序（沿用活跃排序）
- ✗ 折叠与免打扰 / 通知静音联动（独立需求）
- ✗ 折叠状态记忆聚焦退出来源（`exitFocus` 固定回 standard，已拍板）
- ✗ 安卓原生改动（远程加载同一前端，自动生效）
- ✗ Playwright E2E（vitest + 手动验收）
- ✗ 死 key 清理任务（保留折叠集合，展示层过滤）
- ✗ 折叠页组数分页（数量级不需要）
