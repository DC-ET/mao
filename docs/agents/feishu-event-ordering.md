# 飞书事件乱序与合并转发迟到

## 现象（2026-12-07 线上实例）

话题群里用户先发合并转发卡片、约 0.5 秒后 @ 机器人发文本：

- 机器人第一轮上下文里完全没有转发内容，回复「你这条消息只有一句文字」；
- 十几秒后又起了第二轮处理，同一会话被触发两次。

## 根因

飞书 `im.message.receive_v1` **不保证按消息创建顺序投递**。实测时间线（飞书 API `create_time` + 后端日志交叉核对）：

| 时刻 | 事件 |
|---|---|
| 11:01:11.004 | 合并转发卡片创建（话题根） |
| 11:01:11.510 | @ 文本创建（回复话题根） |
| 11:01:12.329 | 文本事件到达 → 1 秒防抖窗口到点触发第 1 轮 |
| 11:01:32.423 | **卡片事件才到达**（延迟 21.4 秒）→ 话题映射已存在，命中「话题内免 @ 触发」，第 2 轮 |

所以问题不在防抖窗口：`FEISHU_BOT_MERGE_WINDOW_MS` 默认 1000ms，只覆盖「事件到达后」的合并，覆盖不了事件本身迟到 20 秒。第一轮 `buildGroupContext` 读不到尚未入库的卡片，第二轮又被免 @ 规则当成新消息。

## 修复位置

- `backend-ts/src/feishu/inbound-processor.ts`
  - `ensureThreadRootRecorded`：话题内触发（`threadId` 存在且 `rootId != messageId`）时，若话题根不在 `feishu_group_message_log`，按 messageId 拉详情、合并转发展开、入库，再读群上下文。根已入库时只多一次唯一索引查询（`uk_feishu_group_message_message`）；并发触发 single-flight；补拉有 8s 超时，接口挂死不拖住触发。
  - `isLateInjectedMessage` / `markTriggeredCreateTimes`：同话题内，`createTime` 早于上次触发、且日志行 **`is_mention=0`（补拉的话题根等非触发消息）** 并已过话题水位线（确实被注入过）时，只收尾 claim，不再触发。触发消息自身的行是 `is_mention=1`，`buildGroupContext` 只推进水位线、不注入正文，所以**不能**只凭「logId ≤ 水位线」跳过，否则会静默吞掉用户消息；未被注入过仍触发一次（宁可重复不吞内容）。只对窗口路径生效，绑定后补投（`bypassWindow`）不受影响。`lastTriggeredCreateTime` 只存内存：重启/蓝绿切换后迟到事件会正常触发一次；多实例同时收事件时去重会退化（当前单实例部署）。
- `backend-ts/src/feishu/event-normalizer.ts`：归一化 `message.create_time`。
- `backend-ts/src/feishu/monitor.service.ts`：日志带 `delayMs`，超过 5 秒打 `飞书消息事件延迟到达` WARN。

## 排查线索

- 日志关键词：`飞书收到消息` 的 `delayMs`、`飞书消息事件延迟到达`、`飞书话题消息乱序迟到`、`补拉话题根消息失败`。
- 落库时间不是消息创建时间：`feishu_group_message_log.created_at` 是事件到达后入库的时刻；判断乱序要对比飞书 API 的 `create_time` 或日志 `delayMs`。
- 话题上下文按 `thread_id = ?` 精确过滤；话题根消息如果没入库，就永远不会出现在话题上下文里。