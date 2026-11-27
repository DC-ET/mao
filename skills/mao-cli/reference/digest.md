# 每日运营摘要（digest）

## 模块职责

用户级「每日运营摘要」偏好：按设定时间（默认 09:30）汇总昨天的任务 / 定时任务 / 哨兵 / 审批 / 成本 / 开放接口六类数据，写入站内收件箱（`DAILY_DIGEST`），配了出站订阅且开关打开时同步派发 `digest.daily` 事件。安静日（全无数据）不写。

CLI：`mao digest get|set|send-now`。仅需登录，按 JWT userId 过滤，无额外权限码。

## 命令选择

| 场景 | 命令 |
|------|------|
| 读取偏好 | `digest get` |
| 修改偏好 | `digest set` |
| 立即试发昨日摘要 | `digest send-now` |

---

## 命令：mao digest get

无参数。`GET /v1/digest/preferences`。

返回 `{ enabled, pushTime, outboundEnabled, lastDigestDate, yesterdayStatus, yesterdayCoveredDate }`：`yesterdayStatus` 三态 `PENDING`（今天还没处理昨天）/ `SENT`（已生成并写入收件箱）/ `QUIET`（昨天已处理但无事件）。偏好懒建行：无行时回落默认值（`enabled=true`、`pushTime='09:30'`、`outboundEnabled=true`）。

```bash
mao digest get --json
```

## 命令：mao digest set

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--enabled` | 否 | 布尔 | 摘要总开关 |
| `--push-time` | 否 | `HH:MM` | 推送时间（服务器本地时区），`00:00`~`23:59`；非法格式 CLI 直接拒绝 |
| `--outbound-enabled` | 否 | 布尔 | 是否同时投递出站订阅 `digest.daily` |

`PATCH /v1/digest/preferences`，增量保存，只传要改的字段。至少提供一个字段。

```bash
mao digest set --enabled true --push-time 09:00
```

## 命令：mao digest send-now

无参数。`POST /v1/digest/send-now`：走与调度器同一条生成与投递链路立即试发，**不推进** `lastDigestDate`（可重复调用，同一天覆盖同一条目）。返回 `{ sent, reason?, line?, coveredDate }`：`sent=false` 时 `reason` 为 `QUIET`（安静日）或 `DISABLED`（总开关关闭）。

```bash
mao digest send-now --json
```

## 排障

| 现象 | 说明 |
|------|------|
| `sent=false, reason=QUIET` | 昨天没有任何事件，安静日不生成条目，属正常 |
| `sent=false, reason=DISABLED` | 摘要总开关关闭；`send-now` 正常不检查开关，出现该值说明后端策略变化，按提示处理 |
| 出站订阅没收到 `digest.daily` | 检查 `--outbound-enabled`、订阅本身启用态与目标 URL；`mao digest get` 与 `mao open subscription list` 对照 |