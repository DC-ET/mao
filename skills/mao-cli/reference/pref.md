# 偏好模块（pref）

## 模块职责

读写用户偏好：任务面板（task-panel）的分组别名 / 分组头像 / 折叠工作区集合、任务完成通知（task-notification）的启停/渠道/测试，以及微信语音回复（weixin）开关。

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

---

## 命令：mao pref task-panel set

### 用途

保存任务面板偏好。**不传的字段保留已有值**（旧客户端兼容），显式传 `{}` / `[]` 才清空。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--folded-groups` | 否 | 逗号分隔字符串 | 折叠工作区集合，如 `CLOUD:mao,FEISHU_GROUP:1` → `foldedGroups`；传空字符串清空，不传保留 |
| `--group-aliases` | 否 | JSON 对象 | 分组别名映射，如 `'{"g1":"研发"}'` → `groupAliases`；显式传 `{}` 清空，不传保留原值 |
| `--group-avatars` | 否 | JSON 对象 | 分组头像映射，如 `'{"g1":"/uploads/a.png"}'` → `groupAvatars`；显式传 `{}` 清空，不传保留原值 |
| `--expected-version` | 否 | 数字 | PUT 乐观锁版本 → `expectedVersion`；与当前 `version` 不一致时服务端拒绝（3032 冲突） |

### 参数约束

- 三个数据字段（`--folded-groups` / `--group-aliases` / `--group-avatars`）至少提供一个，只传 `--expected-version` 会报错
- 分组名需与桌面端任务面板实际分组标识一致
- `--folded-groups` 语义：不传保留已有折叠集合，传空字符串显式清空；折叠集合按账号多端同步，删除组内全部会话不清除折叠状态
- `groupAliases` 语义：保存时不传该字段则保留已有别名（旧客户端兼容）；显式传 `{}` 才清空。别名值截断 50 字符，空 key / 空值条目会被服务端剔除；全部分组 key（含 `LOCAL:未设置`、`CLOUD:临时工作区`、`FEISHU_*`、`DINGTALK_*`）均允许别名
- `groupAvatars` 语义与别名相同：不传保留，显式 `{}` 清空。只接受 `/uploads/` 路径或 http(s) 地址，超长、空白、`javascript:` 和路径穿越会被剔除

### 示例

```bash
mao pref task-panel set --folded-groups 'CLOUD:mao'
mao pref task-panel set --folded-groups '' --expected-version 3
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
