# 钉钉机器人通道（dingtalk-bot）

通过**企业内部应用机器人 + Stream** 在钉钉里与 Agent 对话。支持多个机器人，每个可独立绑定 Agent 与模型。这和「任务完成通知」里的自定义机器人 Webhook 不是同一条路，不要混用。

## 功能特性

| 能力 | 说明 |
|------|------|
| 多机器人 | 管理后台配置多个企业内部应用，每个独立 Agent / 模型，Stream 随启停热生效 |
| 绑定 | 「设置 → 渠道绑定 → 钉钉Bot」绑定，或钉钉里点「点我绑定」短链。未配置钉钉 OAuth 但账号密码登录开启且 `site.baseUrl` 可用时，钉钉内引导卡走**密码绑定档**：按钮「登录 Mao 并绑定」打开 Web 确认页（`{siteBaseUrl}/dingtalk/bind-pwd/{state}`，15 分钟有效、单次使用），登录后核对双方身份点「确认绑定」即完成绑定并补投原消息；actionCard 无「重新获取链接」，链接过期重发一条消息即可换新卡。钉钉身份只绑定已有 Mao 用户，不创建账号，不要求 ECP 票 |
| 私聊 | 文本、富文本、图片、文件。`---`（3 个及以上 `-` 或 `—`）新建会话（执行中收到先取消当前任务）；`/new` 是 `---` 的等价别名 |
| 文本控制命令 | 私聊与群聊 @ 机器人均可用文本命令（trim 后全等匹配、大小写敏感，命令不落会话消息流、不触发 Agent）：`/stop` 停止当前绑定会话的进行中任务（与互动卡「取消」同一链路，空闲时明确提示；群聊任意成员可停群任务）；`/tasks` 列出本人钉钉渠道最近 5 个未归档会话（群聊绑定会话不出现）；`/tasks <序号>`（1-9）切换私聊活跃指针（归属校验、越界回退列表；切换会按 `---` 既有语义收尾旧会话：取消执行、放弃排队消息）；`/help` 输出命令一览（群聊版仅 /stop /help） |
| 群聊 | 只处理 @ 本机器人之后的文本、富文本、图片。上下文是最近的 @ 往来加上本条引用正文，不是完整群聊 |
| 互动卡片（一卡到底） | 排队中 → 执行中 → 完成 / 失败 / 取消，**全程同一张卡**（排队卡在被消费时就地升级为进度卡）；排队时可立即发送（插队）或取消本条；完成卡可点「👎 不满意」（再点取消，汇入桌面同一张反馈统计）；非排队态有「会话详情」跳转（点开网页端会话页；已安装支持 `mao://` 深链的客户端时，网页顶栏下方可一键「在客户端中打开」，2026-12-27 起，见 [desktop.md](desktop.md#进入方式)）。同时出现的按钮排在同一行。PC 端按内容自适应宽度（模板声明 `config.autoLayout`，投放传入 `true`）。只允许原发送者点按钮 |
| 定时任务结果 | 在钉钉会话里创建的定时任务（以及该会话上的「立即执行」）成功后，最终回复推回原私聊或群。配了进度卡模板时发一张「处理完成」卡；没有模板，或卡片投放失败，改发 markdown。失败和取消不推 |
| 网页同步 | 已经打开的网页 / 桌面 / 安卓会话会跟上这一轮执行 |
| 工具 | 钉钉会话提供 `send_image` / `send_file`（发送图片 / 文件），会推到当前钉钉会话，同时在 Mao 会话里留下一份可打开的附件（活引用：工作区内文件与本人已上传文件直接引用，不再复制）——网页 / 桌面打开同一任务同样看得到，两侧独立成败；不提供 `ask_user_questions`。这里的「钉钉会话」指来源为 dingtalk 的入站会话；在钉钉通道工作区里由桌面 / Web / 安卓新建的会话没有钉钉绑定，图片和文件只出现在当前对话，仍可使用 `ask_user_questions` |
| 消息防抖合并 | 同一发送者在同一会话内 1 秒窗口期中连续发出的多条纯文本（含不带图富文本）合并为一次任务触发，正文按到达顺序空行拼接；带图富文本、图片、语音/视频、`---`、渠道控制命令（`/new`、`/stop`、`/tasks`、`/tasks <序号>`、`/help`）仍立即单独触发。窗口时长 `DINGTALK_BOT_MERGE_WINDOW_MS`（默认 1000ms，0 关闭，重启生效） |

明确不做：会话列表、切换会话、引用切会话、话题群、群文件 / 语音 / 视频、出站引用回复、钉钉文档读取、用自定义机器人 Webhook 当通道。

## 角色与操作入口

| 角色 | 操作 | 入口 |
|------|------|------|
| 管理员 | 添加 / 编辑 / 启停 / 删除 / 重连 | 管理后台「能力 → 钉钉机器人」 |
| 普通用户 | 绑定 / 解绑 | 桌面 / Web / 安卓「设置 → 渠道绑定 → 钉钉Bot」 |

## 使用流程

1. 开放平台创建**企业内部应用**，机器人收消息选 **Stream 模式**：机器人消息与互动卡片回调共用同一条 Stream 长连接（`/v1.0/im/bot/messages/get`、`/v1.0/card/instances/callback`），无需配置 HTTP 回调地址。
   - 在「权限管理」按权限点搜索并开通下表，然后到「版本管理与发布」发一版（选定可用范围，需使用的用户须在范围内），权限才生效：

   | 后台名称 | 权限点 | 用途 |
   |----------|--------|------|
   | 企业内机器人发送消息权限 | `qyapi_robot_sendmsg` | 私聊 / 群聊回复，以及下载用户发来的图片、文件 |
   | 互动卡片实例写权限 | `Card.Instance.Write` | 投放排队卡并就地更新为进度卡（一卡到底） |
   | 成员信息读权限 | `qyapi_get_member` | 绑定：用 unionId 换企业内 userid。接口名是「根据 unionid 获取用户」 |
   | 通讯录个人信息读权限 | `Contact.User.Read` | 绑定：授权后读取当前用户的 unionId |
   | 调用企业 API 的基本权限 | `qyapi_base` | 上传图片、文件。企业内部应用通常默认已有 |

   绑定用的两项（`qyapi_get_member`、`Contact.User.Read`）开在登录应用上；发消息、卡片和上传开在机器人应用上。两边是同一个应用时一次开齐。
   - 登录应用（绑定用的钉钉 OAuth 应用，可以就是这个机器人应用）还要在「登录与分享」登记回调。
   - 卡片平台发布**一张合并模板**（排队 / 进度 / 终态一卡到底），按钮 actionId 为 `run`（立即发送）、`cancel`（「取消排队」与「取消任务」共用，靠可见性互斥）、`retry`（失败重试）、`dislike`（完成卡点踩，再点取消）。不想从零画卡片可以直接导入现成模板：见 [../template/README.md](../template/README.md)（变量契约 + 导入步骤 + 改模板注意点）。
2. 后端配置 `APP_DINGTALK_BOT_SECRET`、打开 `DINGTALK_BOT_ENABLED`（Docker Compose 部署密钥已由 entrypoint 自动生成并持久化，手工部署已写入 deploy.md 的 `.env` 生成块；开关在 compose `.env` 或后端 `.env` 里设置）。绑定用登录应用在管理后台「系统设置 → 登录认证 → 钉钉 OAuth 登录」填写 Client ID / Client Secret / 回调地址，保存后即时生效。登录应用必须和机器人在同一企业。
3. 管理后台添加机器人：内部 App Key、名称、Client ID、Client Secret、Robot Code、可选 Agent / 模型 / 模板 ID，然后启用。
4. 用户在「设置 → 渠道绑定 → 钉钉Bot」绑定，或在钉钉里给机器人发一条消息，按卡片短链登录后再授权（未配置钉钉 OAuth 时走「账号密码登录绑定」：点卡片按钮登录 Mao，核对身份后点「确认绑定」即完成绑定并补投原消息）。
5. 私聊直接发消息。群里把机器人拉进群后 @ 它。想开新会话就发 `---`。

## REST API

### 管理端（读 `dingtalk-bot:read`，写 `dingtalk-bot:write`）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/v1/admin/dingtalk-bots` | 列表。不返回 `clientSecret`，只返回 `clientSecretConfigured` |
| GET | `/v1/admin/dingtalk-bots/:id` | 单个 |
| POST | `/v1/admin/dingtalk-bots` | 创建：`appKey`、`name`、`clientId`、`clientSecret`、`robotCode`、`agentId?`、`modelId?`、`cardTemplateId?`（排队/进度/终态共用同一模板）、`enabled?` |
| PUT | `/v1/admin/dingtalk-bots/:id` | 更新。`clientSecret` 空串表示不改 |
| DELETE | `/v1/admin/dingtalk-bots/:id` | 软删除 |
| POST | `/v1/admin/dingtalk-bots/:id/enable` 与 `/disable` | 启停 |
| GET | `/v1/admin/dingtalk-bots/status` | 连接状态：`ready` / `reconnecting` / `failed` / `disabled` |
| POST | `/v1/admin/dingtalk-bots/:id/reconnect` | 仅已启用的机器人 |

### 用户端

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/v1/dingtalk/binding` | 已登录时发起绑定，返回 `authUrl` |
| GET | `/v1/dingtalk/binding/pending?state=` | 密码绑定预览：双方身份、会话类型、有效期、改绑提示（JWT，链接失效返回业务错误） |
| POST | `/v1/dingtalk/binding/complete` | 密码绑定完成：`{ state }` → `{ status: success/partial/failed, message, senderName }`（JWT，单次使用） |
| GET | `/v1/dingtalk/binding/status` | `bound`、`userid`、`unionId`、`boundAt` |
| DELETE | `/v1/dingtalk/binding` | 解绑。会话和工作区保留 |
| GET | `/v1/dingtalk/bind/:state` | 短链。无登录态时先到登录页，登录后再跳钉钉授权 |
| GET | `/v1/dingtalk/oauth/callback` | 钉钉授权回调 |

## 排障

- **保存机器人报「未配置 APP_DINGTALK_BOT_SECRET」**：先配密钥再重启。
- **钉钉里回复「管理员尚未配置钉钉登录」**：到管理后台「系统设置 → 登录认证 → 钉钉 OAuth 登录」补齐 Client ID / Client Secret / 回调地址，回调地址要和开放平台「登录与分享」一致。
- **绑定页提示「没有调用该接口的权限」**：登录应用未开通「成员信息读权限」（`qyapi_get_member`）。到该应用「权限管理」开通后发布版本，再重新绑定。若报错里的权限点是 `Contact.User.Read`，同样开通「通讯录个人信息读权限」并发布。
- **全员无法识别身份**：应用未发布，回调里没有 `senderStaffId`。发布后再测。外部群成员没有企业 userid，第一期不支持。
- **密码绑定确认后提示「无法识别你的钉钉身份」**：本条入站事件没带任何发送者身份（应用未发布 / 外部群成员），按提示回 IM 重发一条消息即可换卡；密码绑定档的 unionId 优先取 `senderUnionId`，缺省回退企业内 `senderUserid`，两者都没有时不会再报「绑定成功」。
- **已绑定其他账号**：一个 userid 只能绑一个 Mao 用户，一个 Mao 用户只能绑一个钉钉身份。先解绑再绑，不会自动改绑。
- **有时没反应**：同一个 Client ID 只能有一条 Stream。本地调试用另一个应用。配重了也不会静默共存——重复的那条会被标记为失败，它此前建立的连接会被一并断开，只保留一条；反过来已持有连接的认领方不会被误杀。
- **重连太频繁 / 太慢**：连接失败后按 1s、2s、4s … 指数退避到上限重试，连续失败计数跨重连保留，不会每次都从第一档开始；在管理后台点「重连」是管理员显式动作，会把计数归零重新开始。
- **点「取消排队」或「取消任务」后卡片已经变成已取消，钉钉仍提示取消失败**：模板里这两个按钮的成功判定若还是字符串 `status == cancelled`，卡片平台会把它编译成空条件，Toast 恒走失败文案（「取消失败，该消息可能已开始处理」/「取消失败，任务可能已结束」），卡片正文仍按回调更新。把 `skills/mao-cli/template/dingtalk-card.json` 重新导入卡片平台，保存并**发布**。后端成功回包带 `requestOk=true`，模板用 `isTrue(requestOk)` 判定。先发布模板，再发后端；只发后端、不发布模板时，失败提示还在。立即发送、重试、点踩的 Toast 是同一处条件，一并修好。
- **进度卡没出来**：模板 ID 为空时任务仍会跑，只发一条「正在处理」，结束时另发 markdown。模板 ID 填了仍不出卡，先看后端日志有没有 `钉钉进度卡片创建失败`：`param.templateUnpublished` 是模板在卡片平台还是草稿没发布；`chatbot not exist` 是 Robot Code 填成了 Client ID（两者常不相等，以开放平台机器人页显示为准）；`param.openDeliverModelError` 是投放模型缺失——卡片平台侧确认模板已保存且机器人在同一企业，仍报就重连机器人生效。卡片平台列表里模板 ID 带 `.schema` 后缀是正常的，直接照抄。
- **定时任务跑完钉钉没收到**：只在任务成功时推回创建该任务的钉钉会话。机器人未启用、用户已解绑时日志是 `定时任务钉钉回复跳过`；发送接口失败时是 `Error sending DingTalk reply for scheduled task`。配了进度卡模板但投放失败（例如模板未发布）会改发 markdown，不会把结果丢掉。
- **群里看不到没 @ 的讨论**：这是平台限制。需要机器人看到某句时，引用那条或把原话写进 @ 内容。
