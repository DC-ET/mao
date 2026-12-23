# 提案：通知静默与投递路由——按事件类型与时段管控通知渠道

> 目前通知发送是全量逻辑：事件产生 → 写收件箱 + 发 IM（若绑定渠道）。团队用户面临两类常见抱怨：一是凌晨跑完的 cron 任务在 IM 里炸群；二是某些低优先级事件（如「任务已完成」）根本不需要 IM 推送，只需在收件箱里出现即可。本提案增加用户侧的**通知偏好**配置：按事件类型分别控制「写收件箱」「发 IM」，并支持全局「静默时段」在指定时间范围内屏蔽 IM 推送，不影响收件箱写入。

- 状态：已否决
- 日期：2026-12-23
- 提案总览见 [docs/proposals/README.md](../README.md)
- 规模：中（约 3 人日；1 次迁移；backend `notification_preference` 新表 + 通知分发检查；desktop 设置页新 section；无 admin / android 专项改动）
- 关联：`backend-ts/src/inbox/`、`backend-ts/src/feishu/`、`backend-ts/src/dingtalk/`、`desktop/src/views/settings/`

## 1. 背景与现状

现有通知触发点（有据可查）：

| 事件 | 收件箱 | IM |
|---|---|---|
| 任务完成 / 失败 | ✓ | ✓（若绑定渠道） |
| 审批待处理 | ✓ | ✓ |
| 信号哨兵触发 | ✓ | ✓ |
| 信号哨兵自动停用 | ✓ | ✓ |
| 预算告警 | ✓ | ✓ |
| 定时任务暂停（连续失败） | ✓ | ✓ |

用户无任何办法干预投递路径。静默时段也不存在。

## 2. 目标 / 非目标

**目标**

1. 新建 `notification_preference` 表（user_id, event_type, inbox_enabled, im_enabled）和 `notification_quiet_hours` 表（user_id, start_hhmm, end_hhmm, timezone）；一次迁移完成。
2. 通知分发公共路径（inbox 写入前、IM 发送前）各增加一次偏好检查：inbox_enabled=false 则跳过写库；im_enabled=false 或当前时间在静默时段内则跳过 IM 投递。收件箱的「铃铛角标」计数依 inbox_enabled 而非固定。
3. 桌面端「设置 → 通知」（新 section）：
   - 事件类型偏好表格：每行一个事件类型，两列 toggle（收件箱 / IM），直观对照；
   - 静默时段：起止时间选择器（HH:MM），关闭时段即禁用；一个时段即可（不做多段）。
4. 默认值：存量用户的全部事件 inbox_enabled=true, im_enabled=true（行为与现状一致）；新用户同默认；无需数据回填。
5. 偏好可通过 mao-cli 读写（`mao notification-pref list / set --event task_failed --no-im`）；适用管理员批量操作。

**非目标**

- 不做**内容过滤**（如「只有失败的任务才通知」）；事件类型已是最细粒度。
- 不做**多段静默时段**（工作日 / 周末分开配置）；单段静默足以覆盖「夜间屏蔽 IM」场景。
- 不做**管理员全局覆盖**（admin 不能强制用户接收通知，用户偏好优先）。
- 不影响安卓端（安卓通知目前走 IM 渠道，行为跟随 im_enabled；不做独立安卓推送开关）。
- 不做**通知合并/摘要推送**（晚间收集白天通知、早上一条汇总），该场景可另提。
- 收件箱消息已存库的不因事后修改偏好而删除。

## 3. 方案设计

### 3.1 数据库迁移

```sql
CREATE TABLE notification_preference (
  id          BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id     BIGINT NOT NULL,
  event_type  VARCHAR(60) NOT NULL,
  inbox_enabled TINYINT(1) NOT NULL DEFAULT 1,
  im_enabled    TINYINT(1) NOT NULL DEFAULT 1,
  updated_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uk_user_event (user_id, event_type)
);

CREATE TABLE notification_quiet_hours (
  id         BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id    BIGINT NOT NULL UNIQUE,
  start_hhmm SMALLINT NOT NULL,  -- 分钟数，0-1439
  end_hhmm   SMALLINT NOT NULL,
  timezone   VARCHAR(60) NOT NULL DEFAULT 'Asia/Shanghai',
  enabled    TINYINT(1) NOT NULL DEFAULT 1,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
);
```

`event_type` 枚举收口到 `shared/contracts`（`NotificationEventType`），与现有 `InboxItemType` / outbound event 对齐，确保前后端不出现硬编码字符串。

### 3.2 后端通知分发

新建 `notification-preference.service.ts`，提供：
- `isInboxEnabled(userId, eventType): Promise<boolean>`
- `isImEnabled(userId, eventType, nowUtc?: Date): Promise<boolean>`（含静默时段判断）
- `upsertPreference(userId, eventType, inbox, im)`
- `upsertQuietHours(userId, startHhmm, endHhmm, timezone, enabled)`

静默时段判断：把 `nowUtc` 转换为用户时区的 HH:MM，落在 [start, end) 范围内则为静默（支持跨夜：`start > end` 时，如 22:00–07:00）。

各通知发送点注入 `NotificationPreferenceService`，分两处插桩：
- 收件箱写入：`inboxService.create` 调用前检查 `isInboxEnabled`；
- IM 发送（飞书 / 钉钉 / 微信 Bot）：发送函数前检查 `isImEnabled`。

注意：收件箱铃铛角标（未读数）依 inbox_enabled 控制；不写库则不计数。

### 3.3 桌面端设置页

`settings/NotificationSettings.vue`（新文件）：

- 事件偏好表：表头「事件」「收件箱」「IM」；逐行开关；事件类型文案走现有 `inboxItemLabels` 或新建 `notificationEventLabels` 映射；无 IM 渠道绑定时 IM 列置灰并提示「未绑定渠道」。
- 静默时段 section：一行开关 + 时间范围选择器（HH:MM ~ HH:MM）；开关关闭时选择器置灰；时区展示（默认 Asia/Shanghai，暂不支持修改，标注说明）。
- 保存时逐条 `PATCH /v1/notification-preferences`，失败时回滚 UI 并提示。

路由新增 `/settings/notifications`，左侧设置菜单「通知」入口（排在「收件箱」之后）。

## 4. 改动面（预估）

| 层 | 文件 | 量级 |
|---|---|---|
| backend DB | 新迁移 | ~25 行 SQL |
| backend service | `notification-preference.service.ts`（新建）| ~100 行 |
| backend routes | `notification-preference.routes.ts`（新建）| ~60 行 |
| backend 插桩 | `inbox.service.ts`、`feishu/dingtalk/weixin` 发送函数 | ~30 行总计 |
| backend 测试 | 偏好服务单测、静默时段跨夜、IM 跳过逻辑 | ~120 行 |
| contracts | `NotificationEventType` 枚举 | ~20 行 |
| desktop 设置 | `NotificationSettings.vue`（新建）+ 路由注册 + 菜单项 | ~160 行 |
| desktop API | `api/index.ts` 偏好读写接口 | ~25 行 |
| mao-cli | `notification-pref.ts` list/set 命令 | ~60 行 |

不涉及：android 原生、admin 视图（admin 管理员本身也可以调用 API 按用户配置）、工作区、模型、成本。

## 5. 验收

| 场景 | 期望 |
|---|---|
| 关闭「任务完成」IM 通知 | 任务结束后收件箱正常入库，IM 渠道无推送 |
| 关闭「任务完成」收件箱通知 | 收件箱不新增条目；铃铛角标不增 |
| 静默时段内事件触发（IM 应屏蔽） | 收件箱写入，IM 不发；时段外恢复正常 |
| 静默时段跨夜（22:00–07:00） | 23:00 触发屏蔽 IM；08:00 触发正常 |
| 无 IM 渠道绑定的用户 | IM 列置灰，修改 im_enabled 无副作用 |
| 存量用户未配置偏好 | 行为与现在一致（全量通知） |
| `mao notification-pref set --event task_failed --no-im` | 对应偏好更新，IM 推送停止 |

## 6. 风险与回退

| 风险 | 对策 |
|---|---|
| 收件箱写入点分散，漏插桩 | 把插桩收口到 `inboxService.create` 一处（单一写入点）；IM 发送点较分散，逐渠道加并补测试 |
| 静默时段时区判断出错 | 单测覆盖跨夜、DST 边界；timezone 仅支持 Asia/Shanghai 首版，降低复杂度 |
| 偏好表查询增加通知热路径延迟 | 偏好变更极低频（用户手动改），用短 TTL 内存缓存（30s）；缓存未命中时查库 |
| 回退 | 仅需将插桩改为直接通过（注释 1 行），表保留不影响行为；无数据不一致风险 |

## 7. 待决策点

1. **静默时段是否同样屏蔽收件箱写入**（现方案：静默只屏蔽 IM，收件箱照写）？建议保留收件箱写入，用户重新上线后仍能追看错过的通知。
2. **事件类型列表是否对用户可见**？部分系统内部事件（如 `memory_extraction_complete`）是否暴露到偏好页？建议首版只暴露用户感知明显的 7 种，系统事件保留全量投递。
