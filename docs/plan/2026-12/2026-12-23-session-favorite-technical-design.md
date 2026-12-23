# 技术方案：会话收藏

## 1. 目标与范围

在侧边栏会话列表支持「收藏」：
- 会话右键菜单可「收藏 / 取消收藏」，已收藏会话行显示星标。
- 侧边栏顶部新增星标图标，点击进入「收藏」顶层视图：展示当前用户全部已收藏会话（跨工作区，含普通工作区与临时工作区），每条带所属工作区名，按活跃时间倒序；再点一次回到工作区视图。
- 收藏标记存服务端、跟随账号。
- 保留顶部「新会话」按钮与搜索框（收藏视图内的搜索框只在该视图收藏范围内过滤）。

不做：收藏置顶（普通列表位置与排序不变）、收藏分组/自定义排序、跨用户共享。

历史说明：V001 初始表曾有 `is_favorite` / `is_pinned`，已在 V173（0.0.351）随旧收藏功能一并 drop。本次重新引入，仅恢复收藏语义，不带置顶。

## 2. 数据层

新增迁移 `backend-ts/db/migration/V252__session_favorite.sql`：

```sql
ALTER TABLE `session`
  ADD COLUMN `is_favorite` TINYINT NOT NULL DEFAULT 0 COMMENT '是否收藏（1=收藏）' AFTER `status`;
```

不建索引：收藏列表条件为 `user_id = ? AND is_favorite = 1 AND status = 'ACTIVE'`，单用户会话量级可控，可先走 `idx_user`。

## 3. 后端

### 3.1 仓储与服务
- `session.repository.ts`：`SessionRow` 映射补 `isFavorite`；`updateFields` 直接支持 `isFavorite` 字段（已有通用更新能力，无需新方法）。
- `session.service.ts`：
  - `updateFavorite(id, favorite: boolean)`：写 `is_favorite`，**同时显式保持 `updated_at` 不变**（如 `updated_at = updated_at`），避免收藏/取消收藏动作把老会话在标准列表里顶到最前。
  - `listFavoriteSessions(userId)`：复用 `baseSessionListQuery(userId, null, 'ACTIVE')`（`session_type NOT IN ('SUBAGENT','SIDE_TASK')`），追加 `is_favorite = 1`，排序 `ORDER BY updated_at DESC, id DESC`。
    - 排序口径与标准分组列表一致：后代子代理结果回传会刷新主会话 `updated_at`（`subagent-result-delivery.service.ts` 两处），因此按 `updated_at` 排能让「后台还有子任务在跑」的收藏会话自然上浮；收藏视图不做活跃相位优先。

### 3.2 接口
- `PATCH /v1/sessions/:id`（`session.routes.ts`）：`UpdateSessionRequest` 增加 `favorite?: boolean`，`if (body.favorite != null) await sessionService.updateFavorite(id, body.favorite)`；返回的 `SessionVO` 含新标记。复用现有鉴权 `requireSessionOwner`。
- 新增 `GET /v1/sessions/favorites`：返回 `{ items: SessionVO[] }`，全量不分页（收藏量小）。放在 `/v1/sessions/groups`、`/groups` 路由之前注册，避免被 `/v1/sessions/:id` 吞掉。
- `SessionVO`（`backend-ts/src/session/session-vo.ts`）与 `enrichSessions` 增加 `isFavorite: boolean`。

### 3.3 约束
- 只允许主会话收藏：对 `SUBAGENT` / `SIDE_TASK` 调用收藏接口按业务参数错误拒绝（列表本身也不含它们）。
- 已归档会话：收藏标记保留，但收藏视图只查 `status = 'ACTIVE'`；恢复归档后自动回到收藏视图。
- 删除会话：随会话一并消失，无需清理。

## 4. 前端

### 4.1 类型与 store
- `desktop/src/stores/session/types.ts`：`Session` 增加 `isFavorite: boolean`；`normalizeSession` 读取该字段（缺省 `false`）。
- `desktop/src/stores/session/list.ts`：
  - 新增 `favoriteSessionIds = ref<string[]>`、`favoritesLoaded` / `favoritesLoading` 投影。
  - `fetchFavoriteSessions(silent?)`：调 `GET /sessions/favorites`，结果写入 `sessionEntities` 并刷新投影（与 `fetchFocusSessions` 同构）。
  - `setSessionFavorite(id, favorite)`：调 `PATCH /sessions/:id { favorite }`，用返回的 VO 更新实体；失败提示并回滚，不做复杂乐观更新。
  - 已有 `upsertSessionEntity` 只更新字段：收藏状态变化后，标准分组投影与实体缓存保持一致，无须重拉。

### 4.2 视图与入口
- `TaskView.vue`：`listMode` 联合类型由 `'standard' | 'focus' | 'folded'` 扩为加 `'favorite'`。
- `TaskIndexPanel.vue`：
  - 顶部第一层（工作区标题栏）在「聚焦」旁增加星标图标按钮，`active` / `aria-pressed` 与聚焦一致；点已激活时返回 `standard`。
  - 标题：`listMode === 'favorite'` 时显示「收藏」。
  - 新会话按钮：保留（`v-if="listMode !== 'folded'"` 不变）。
  - 列表：新增平铺列表分支（形态参照现有 `TaskFilterResultList` 的跨工作区平铺，不复用其过滤专用逻辑），行用 `TaskSidebarSessionRow`，平铺 `favoriteSessionIds`，每条以 `group-tag` 显示 `workspaceLabel(session)`（复用聚焦的同一套映射）；空态文案「还没有收藏的会话」。
  - 搜索框：收藏视图显示 `TaskListSearchBox`，做**本地过滤**（对已加载的收藏会话按标题 / lastUserText 匹配，不走 `/sessions/filter` 服务端扫描），结果只在该视图内生效；切出视图清空关键词。
  - 排序：直接按接口返回顺序（updated_at 倒序），前端不再排序；不过禁忌前提是不能误用 `sessionStore` 的标准顺序，需保证 `favoriteSessionIds` 单独投影。

### 4.3 收藏操作与星标
- `TaskContextMenu.vue`：收藏视图沿用 `zone = 'standard'`（菜单项与标准列表一致，多选归档因 `showSelectMultipleMenu` 要求 isDetail 自动不传），在 standard 分支增加「收藏 / 取消收藏」（按当前会话 `isFavorite` 切换文案），通过 `menuToggleFavorite` / `contextSessionFavorite` 两个可选 prop 传入，不传的复用方不显示。archived 区不提供收藏操作（已归档不可见）。
- `TaskIndexPanel.vue` 处理 `toggleFavorite`：调 `sessionStore.setSessionFavorite`；在收藏视图取消收藏后，该行从当前视图移除（重新 `fetchFavoriteSessions(true)` 或直接从投影剔除）。
- `TaskSidebarSessionRow.vue`：会话行标题旁（或时间前）渲染小星标，`v-if="session.isFavorite"`；`title` / `aria-label` 提示「已收藏」。星标样式沿用现有图标尺寸与 `design-tokens`，不新增自定义色值。

## 5. 测试

- 后端：`session.repository` / `session.service` 新增 `listFavoriteSessions`（过滤、排序、排除子会话/边路、排除归档）与 `updateFavorite` 单测；`session.routes` 覆盖 `GET /v1/sessions/favorites` 与 `PATCH { favorite }`（鉴权、非法 id、非主会话拒绝）。
- 前端：`session` store 单测覆盖 `fetchFavoriteSessions` / `setSessionFavorite`（成功、失败回滚）；`TaskIndexPanel` 交互测试覆盖星标入口进入/退出收藏视图、保留新会话按钮与搜索框、本地过滤、取消收藏后行消失；`TaskContextMenu` 文案切换测试；`TaskSidebarSessionRow` 星标渲染测试。
- 构建与检查：`npm run build`、相关 spec；E2E 可选补一条「右键收藏 → 切收藏视图看到会话 → 取消收藏消失」。

## 6. 变更清单

| 文件 | 改动 |
| --- | --- |
| `backend-ts/db/migration/V252__session_favorite.sql` | 新增 `is_favorite` 列 |
| `backend-ts/src/session/session.repository.ts` | 行映射补 `isFavorite`；新增收藏列表查询 |
| `backend-ts/src/session/session.service.ts` | `updateFavorite`、`listFavoriteSessions` |
| `backend-ts/src/session/session.routes.ts` | `PATCH` 支持 `favorite`；新增 `GET /v1/sessions/favorites` |
| `backend-ts/src/session/session-vo.ts` | `SessionVO.isFavorite` 与富化 |
| `desktop/src/stores/session/{types,list}.ts` | `Session.isFavorite`、收藏投影与操作 |
| `desktop/src/components/task/TaskIndexPanel.vue` | 星标入口、收藏视图、本地过滤、操作处理 |
| `desktop/src/components/task/TaskContextMenu.vue` | 收藏/取消收藏菜单项 |
| `desktop/src/components/task/TaskSidebarSessionRow.vue` | 星标显示 |
| `desktop/src/views/task/TaskView.vue` | `listMode` 增加 `'favorite'` |
| `CHANGELOG.md`、`USER_GUIDE.md`、`skills/mao-cli/` | 用户可见功能同步 |

## 7. 风险与限制

- 收藏视图与标准列表同用 `updated_at` 排序，位置口径基本一致；但标准列表还对活跃相位优先（RUNNING/WAITING_APPROVAL 等在前），收藏视图不做该优先，两者在会话正在执行时相对顺序可能略有差异。
- 收藏操作必须显式保持 `updated_at` 不动，需在实现与单测中验证（否则取消收藏也会让会话上浮）。
- 收藏全量拉取不分页：个人收藏量通常几十以内；若后续出现极端量级再改分页。
- 旧客户端不认识 `isFavorite`，仅不显示星标，不影响读写。
