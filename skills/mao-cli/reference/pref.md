# 偏好模块（pref）

## 模块职责

读写用户偏好：任务面板（task-panel）的分组别名 / 分组头像 / 折叠工作区集合、任务完成通知（task-notification）的启停/渠道/测试、11 个外推场景开关（notification-events），以及微信语音回复（weixin）开关。

## 命令选择

| 场景 | 命令 |
|------|------|
| 读取偏好 | `pref task-panel get` |
| 保存偏好 | `pref task-panel set` |
| 读取任务通知 | `pref task-notification get` |
| 保存任务通知 | `pref task-notification set` |
| 发送测试通知 | `pref task-notification test` |
| 读取微信语音回复 | `pref weixin get` |
| 设置微信语音回复 | `pref weixin set` |
| 读取推送场景开关 | `pref notification-events get` |
| 保存推送场景开关 | `pref notification-events set` |

---

## 命令：mao pref task-panel get

### 用途

获取当前用户任务面板偏好。

### 参数说明

无。需要鉴权。

### 返回结果

| 字段 | 类型 | 含义 |
|------|------|------|
| `groupAliases` | 对象 | 分组 key → 自定义显示名映射（任务分组右键「重命名」） |
| `groupAvatars` | 对象 | 分组 key → 自定义头像 URL（任务栏第二层点击头像上传，按当前用户保存） |
| `foldedGroups` | 字符串数组 | 折叠工作区集合：已折叠进「折叠区」的分组 key |
| `version` | 数字 | 偏好版本（PUT 乐观锁 `expectedVersion` 的依据） |

### 示例

```bash
mao pref task-panel get --json
```

> 改分组头像前建议先 `get` 确认分组 key：`groupAvatars` 的 key 是 `<分组类型>:<工作区路径>`（如 `CLOUD:/opt/mao-data/workspace/2/projects/mao`），路径写错不会报错，只会多出一条没人用的头像。

---

## 命令：mao pref task-panel set

### 用途

保存任务面板偏好。**不传的字段保留已有值**（旧客户端兼容），显式传 `{}` / `[]` 才清空。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--folded-groups` | 否 | 逗号分隔字符串 | 折叠工作区集合，如 `CLOUD:mao,FEISHU_GROUP:1` → `foldedGroups`；传空字符串清空，不传保留 |
| `--group-aliases` | 否 | JSON 对象 | 分组别名映射，如 `'{"g1":"研发"}'` → `groupAliases`；显式传 `{}` 清空，不传保留原值 |
| `--group-avatars` | 否 | JSON 对象 | 分组头像**整表**，如 `'{"g1":"/uploads/a.png"}'` → `groupAvatars`；显式传 `{}` 清空，不传保留原值。⚠️ 整表覆盖：传其中几条会抹掉其他分组，只改一条请用 `--group-avatar` |
| `--group-avatar` | 否 | 可重复 `key=url` | **单键增量**改分组头像，如 `--group-avatar 'CLOUD:mao=/uploads/a.png'`；可重复传多条，值为空表示删除该分组头像。先读整表再合并提交，不会影响其他分组 |
| `--expected-version` | 否 | 数字 | PUT 乐观锁版本 → `expectedVersion`；与当前 `version` 不一致时服务端拒绝（3032 冲突） |

### 参数约束

- 数据字段（`--folded-groups` / `--group-aliases` / `--group-avatars` / `--group-avatar`）至少提供一个，只传 `--expected-version` 会报错
- `--group-avatars` 与 `--group-avatar` 不能同时使用（一个是整表、一个是增量，混用语义不清）
- 分组名需与桌面端任务面板实际分组标识一致（`CLOUD:<工作区绝对路径>`、`LOCAL:<路径>`、绑定设备的本地工作区 `LOCAL_DEV:<deviceId>:<路径>`、`FEISHU_GROUP:...` 等，最稳的是先 `get` 看现有 key）
- `--folded-groups` 语义：不传保留已有折叠集合，传空字符串显式清空；折叠集合按账号多端同步，删除组内全部会话不清除折叠状态
- `groupAliases` 语义：保存时不传该字段则保留已有别名（旧客户端兼容）；显式传 `{}` 才清空。别名值截断 50 字符，空 key / 空值条目会被服务端剔除；全部分组 key（含 `LOCAL:未设置`、`CLOUD:临时工作区`、`FEISHU_*`、`DINGTALK_*`）均允许别名
- `groupAvatars` 语义：字段不传则保留，**但一旦传了就是整表替换**；只接受 `/uploads/` 路径或 http(s) 地址，超长、空白、`javascript:` 和路径穿越会被剔除
- `--group-avatar` 的冲突处理：默认自动读 version 做乐观锁，遇到 3032 会重取整表、合并后再试（最多 3 次），因此并发改头像不会互相踩掉；显式传 `--expected-version` 时按严格 CAS 处理，冲突直接报错让你自己重来
- 同一个分组在一条命令里重复出现会报错，避免「到底哪条生效」的歧义

### 示例

```bash
mao pref task-panel set --folded-groups 'CLOUD:mao'
mao pref task-panel set --folded-groups '' --expected-version 3

# 改一个工作区头像（推荐）：不影响其他分组
mao pref task-panel set --group-avatar 'CLOUD:/opt/mao-data/workspace/2/projects/mao=/uploads/2/a.png'

# 一次改多条
mao pref task-panel set \
  --group-avatar 'CLOUD:/opt/mao-data/workspace/2/projects/mao=/uploads/2/a.png' \
  --group-avatar 'CLOUD:/opt/mao-data/workspace/2/projects/pwdkeeper=/uploads/2/b.jpg'

# 恢复某个分组的字母头像（值为空即删除该条）
mao pref task-panel set --group-avatar 'CLOUD:/opt/mao-data/workspace/2/projects/mao='
```

---

## 命令：mao pref task-notification get

### 用途

获取当前用户任务完成通知配置。服务端只返回脱敏 Webhook。

### 返回结果

| 字段 | 类型 | 含义 |
|------|------|------|
| `enabled` | 布尔 | 是否启用 |
| `channel` | 字符串/null | `DINGTALK` / `FEISHU` / `EMAIL` |
| `webhookConfigured` | 布尔 | 是否已保存 Webhook（EMAIL 渠道为邮箱地址配置） |
| `maskedWebhook` | 字符串/null | 脱敏后的 Webhook / 邮箱 |

### 示例

```bash
mao pref task-notification get --json
```

---

## 命令：mao pref task-notification set

### 用途

保存任务完成通知配置。开启通知时必须已有或同时传入渠道与 Webhook；切换渠道时必须传入新的 Webhook。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--enabled` | 是 | 布尔 `true/false` | 是否启用 |
| `--channel` | 条件 | 字符串 | `DINGTALK` / `FEISHU` / `EMAIL` |
| `--webhook-url` | 条件 | 字符串 | 钉钉/飞书机器人 Webhook；EMAIL 渠道无需（邮件配置在「系统设置 → 邮件通知」） |

### 示例

```bash
mao pref task-notification set --enabled true --channel DINGTALK --webhook-url 'https://oapi.dingtalk.com/robot/send?access_token=...'
mao pref task-notification set --enabled false
```

---

## 命令：mao pref task-notification test

### 用途

发送一次任务通知测试。未传 `--webhook-url` 时，服务端使用已保存的当前渠道 Webhook。飞书渠道发卡片（与真实任务通知同形态），钉钉渠道发文本。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--channel` | 是 | 字符串 | `DINGTALK` / `FEISHU` / `EMAIL` |
| `--webhook-url` | 否 | 字符串 | 临时测试用 Webhook（EMAIL 渠道测试信发到当前管理员资料邮箱） |

### 示例

```bash
mao pref task-notification test --channel FEISHU
```

---

## 命令：mao pref weixin get

### 用途

获取当前用户微信语音回复偏好。返回的 `voiceReply` 为生效值：未单独配置时回退全局默认配置（即 `voiceReply` 可能来自服务端全局开关）。

### 参数说明

无。需要鉴权。

### 返回结果

| 字段 | 类型 | 含义 |
|------|------|------|
| `voiceReply` | 布尔 | 是否开启微信语音回复（生效值） |

### 示例

```bash
mao pref weixin get --json
```

---

## 命令：mao pref weixin set

### 用途

保存当前用户微信语音回复开关（用户级覆盖全局默认）。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--enabled` | 是 | 布尔 `true/false` | 是否开启微信语音回复 |

### 示例

```bash
mao pref weixin set --enabled true
mao pref weixin set --enabled false
```

---

## 命令：mao pref notification-events get

### 用途

读取当前用户 11 个外推场景开关。无偏好行时返回默认值，不懒插入。

### 参数说明

无。需要鉴权。接口：`GET /v1/user-preferences/notification-events`。

### 示例

```bash
mao pref notification-events get --json
```

---

## 命令：mao pref notification-events set

### 用途

增量保存外推场景开关。未传的字段保持原值。通道总开关关闭时仍可保存，重新打开总开关后按保存值生效。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--task-completed` | 否 | 布尔 `true/false` | 任务完成 |
| `--task-failed` | 否 | 布尔 `true/false` | 任务失败 |
| `--question-pending` | 否 | 布尔 `true/false` | 提问待答 |
| `--approval-pending` | 否 | 布尔 `true/false` | 审批待办 |
| `--budget-warn` | 否 | 布尔 `true/false` | 预算提醒 |
| `--open-api-call-failed` | 否 | 布尔 `true/false` | 开放调用失败 |
| `--scheduled-task-paused` | 否 | 布尔 `true/false` | 定时任务暂停 |
| `--trigger-disabled` | 否 | 布尔 `true/false` | 触发器停用 |
| `--watcher-disabled` | 否 | 布尔 `true/false` | 哨兵停用 |
| `--token-disabled` | 否 | 布尔 `true/false` | Token 停用 |
| `--weixin-reply-window-closed` | 否 | 布尔 `true/false` | 微信超窗 |

至少提供一个开关。接口：`PUT /v1/user-preferences/notification-events`。

### 示例

```bash
mao pref notification-events set --budget-warn false
mao pref notification-events set --task-failed false --open-api-call-failed true
```
