# 常见问题与排障

按场景索引。部署见 [deploy.md](deploy.md)；配置见 [config.md](config.md)；各端手册见 [admin.md](admin.md)、[desktop.md](desktop.md)、[electron.md](electron.md)。

## 部署与后端

| 现象 | 排查 |
|------|------|
| 启动退出：`APP_GIT_CREDENTIAL_SECRET is not configured` | 检查 `backend-ts/.env` 是否存在且被 `restart.sh` 加载 |
| Nginx 502 / 后端起不来 | `ss -tlnp \| grep 9080`；核对 `MYSQL_*`；看 `logs/backend-ts-*.log` |
| 前端 404 / 旧页面 | 桌面 Nginx root 是否指向 `desktop/dist`；管理后台是否为 `/admin/` 且已按新 base 重新构建；是否已 `npm run build` |
| 管理后台重新部署后，已打开的页面里部分菜单点击无反应 | 标签页仍在请求部署前的旧脚本。0.0.180 起会自动整页打开所点菜单；仍无反应时强制刷新一次 |
| `/admin/` 白屏但 `/admin/login` 正常 | `curl` 看 `<title>`：若是 `Mao` 则误返回桌面 index。删掉 `rewrite ^/admin/` 与 `try_files ... /admin/index.html`，改用 `scripts/nginx/mao-admin-locations.conf`。见 [single-domain-nginx-migration.md](../../../docs/guides/single-domain-nginx-migration.md) |
| 历史工作区文件找不到 | `WORKSPACE_ROOT` 是否与 `session.workspace` 前缀一致 |
| 蓝绿后仍连旧端口 | 查 `MAO_RUNTIME_DIR/active-backend-port` 与 `mao-upstream.conf` |
| 蓝绿部署后会话一直卡在「运行中」且消息无响应 | 消息在切流后仍落到待排空的旧实例，执行到一半被 kill，phase 停在 RUNNING 而启动期恢复扫描已跑完。0.0.211 起：旧实例见 `deploy.lock` 切流即静默 IM 入站并把中断会话原子标记 RESUMING，承接流量的实例每 30s 巡检孤儿会话（RUNNING 需静默超 120s、RESUMING 需静默超 45s）自动续跑；单实例安装（无 `active-backend-port`）也巡检。被在途子代理占用的父会话只在启动期恢复。部署后最坏约 2 分钟内自动续跑。仍卡住时查 `session.phase` 与 `logs/backend-ts-<port>.log` 里的 `orphan session` |
| 蓝绿部署时正在执行的任务连续报「容器执行环境不可用」 | 旧实例排空时先拆了容器通道，循环还在把失败当普通工具结果交给模型重试。现已改为宽限结束后先取消循环再拆通道，会话保持 RESUMING 由新实例续跑，这段报错不再写入对话 |
| 蓝绿后飞书进度卡片一直「正在处理」但任务已完成 | 旧版崩溃恢复不 PATCH 卡片终态。0.0.113 起续跑成功/失败/取消会刷新原卡片；升级后端后对新恢复生效，已卡住的卡片不会自动改 |
| 重启后续跑任务、飞书进度卡停在重启时的状态 | 旧版进度卡映射按 snake_case 取值，对不上 `Db` 的 camelCase，恢复监听挂不上。0.0.116 已修；已卡住的卡片不会自动改 |

## 登录与认证

- Web 点飞书登录后提示「授权页面被浏览器拦截」，新标签却已经打开，在飞书里授权完成再回到原页面刷新仍停在登录页：0.0.406 前成功打开的新标签被当成拦截，原页面停止轮询，登录不会写入浏览器。升级桌面前端后会改成授权弹窗，完成后弹窗自动关闭，原页面进入。授权过程中保持原来的登录页打开，不要刷新或关掉。
- 飞书授权已经完成，原登录页仍停在「飞书登录未完成」：回调换票时状态是 `PROCESSING`。0.0.406 前这一中间态会停掉轮询。升级桌面或管理后台前端后，换票期间显示「正在完成登录…」，成功后自动进入。
- 用户名密码、用户是否禁用、后端是否在线
- LDAP/飞书：管理后台「系统设置 → 集成配置」是否启用（0.0.82 起不再用环境变量）、飞书回调地址是否为公网后端回调
- 管理后台菜单缺失：角色权限、登录是否过期
- Embed 浮窗跨源报 `sw8` / 自定义头不在 `Access-Control-Allow-Headers`：0.0.111 起预检反射请求头，升级后端即可，不必为每个头改白名单；确认 Nginx `/api/` 未另行覆盖 CORS
- Embed 管理员换票 403：0.0.111 起允许按邮箱绑定已有启用管理员；仍拒绝禁用/删除账号。升级后端后用同一邮箱再换一次即可，不会改原角色
- Embed 换票 409「账号关联冲突」：同一邮箱对应多个 Mao 用户。0.0.113 起不再因测试/生产 `claims.id` 不同而冲突；仍须保证该邮箱在 Mao 中唯一
- ECP 飞书登录用户突然提示「无有效 ECP 票」、须重新绑定：旧版若在自动续期途中重启后端，该用户 `renew_status` 会卡在 `RENEWING` 且不再被续期扫描命中，票到期即失效。0.0.177 起超过 5 分钟未收敛的 `RENEWING` 每分钟复位一次，重新进入续期队列
- Embed 换票 503 且 `durationMs` 约几十毫秒：Mao 已调用公司 checkToken 但未通过校验。日志 `detail`：`content_type` / `http_*` / `contract` / `transport` / `oversized:<字节数>`。checkToken 含大量部门等字段时会超过旧的 64KB 上限，0.0.111 起允许 1MB。

## Agent 无回复

- 模型是否配置、API Key 是否有效、API 地址是否正确
- WebSocket 是否连通（Nginx `/api/ws/` 升级头、超时）
- 顶栏红色「网络或服务端异常，正在自动重连…」：连接会自己重试。网络恢复或切回页面会立刻重连，握手卡住超过 15 秒也会换一条连接，连上后横幅自行消失。不用点重试或刷新；只有整页脚本已经无响应时才需要手动刷新浏览器
- 换模型、查管理端会话与后端日志
- 工具执行后返回 `400`，字段指向 `messages.*.tool_calls.*.summary`：旧版把内部工具摘要传给了不接受该字段的模型渠道。0.0.111 修复为在 Chat Completions 请求序列化时排除工具调用的 `summary`（流式/非流式均生效），内部摘要保留；升级后端后可继续使用原会话，无需清空历史或修改渠道参数。
- `LLM API returned 400` 且错误体含 `Request was rejected due to reason: rpc error: code = ...`：上游推理服务（经 sub2api 类网关）瞬断，不是请求参数问题。0.0.534 起与 429/5xx 共用限流重试预算自动重试（日志 `LLM retry ... statusCode=400`），无需人工参与；重试耗尽仍失败说明上游持续不可用，点失败卡「重试」或稍后再发即可。
- `LLM API returned 400` 且 `No tool output found for tool call ...`：历史里 assistant 的某个 tool_call 没有对应 tool 结果（并行工具只落了一部分、或工具图片插在两次 tool 结果中间把配对拆开）。旧版会让该会话无法继续也无法重试。0.0.144 起会补占位 tool 结果并把图片挪到整组 tool 输出之后；升级后端后可在原会话点重试，不必新开。
- 飞书失败卡没有「重试」按钮 / 点了提示「无法定位原进度卡片」：进度卡映射只在 FAILED 终态保留（供重试定位 bot）。0.0.144 起失败卡带「重试」；升级前已失败的旧卡若映射已被清掉，需重新发送消息触发新任务。
- 同一会话从 Responses 协议切到 Chat Completions 后 400（`messages[*]: missing field \`type\``）：Responses 流式历史 tool_calls 可能缺 `type`。0.0.128 起流式写入与 Chat Completions 序列化均补齐为 `function`；升级后端后原会话可继续使用。
- 执行过程突然只剩一个工具调用、刷新后又出现：旧版会在模型流重试时清空整条流式气泡。0.0.111 改为只丢掉本次未完成的生成，已完成步骤保留；未升级前端时可刷新页面从历史恢复。
- 执行异常原样保留模型错误，Agent 不再追加 `LLM call failed:`。若显示 `LLM API returned 400`，应根据后面的字段路径与错误详情排查请求参数；修复重复前缀不会解决上游参数校验失败。

## LOCAL 模式不可用

- 是否 Electron 或 `mao-agent --local`，而非纯浏览器
- Electron/CLI 是否保持运行、是否选了工作区
- 权限档位与审批是否拒绝
- 任务毫无回复且约 60 秒后失败：客户端版本过旧（技能同步信号缺 `syncId`），升级桌面端或 `mao-agent update`

## Git

| 问题 | 处理 |
|------|------|
| clone 失败 | HTTPS 地址；私有库 Git 凭证；主机名完全匹配 |
| 地址含 Token 被拒 | 去掉 URL 中的账号/Token，改用「设置 → Git 凭证」配置域名凭证 |
| SSH 地址报错 | 改为 `https://host/...` |
| push 失败 | Token 写权限；服务器是否装 `git` |

## 图片与视觉

- 模型是否开启「支持视觉」
- 图片过大或格式不支持

## 工具审批过多

与 LOCAL 权限档位有关；提高档位减少审批但增加风险。敏感操作建议保留审批。

## Shell 命令超时 / 长时命令

返回 `completed:false` 表示命令仍在跑、会话已保留，不是失败：

- 用 `action:'await_async'` + `session_id` 接着等；`async` 提交的任务首次领取结果用 `task_id`（结果取走后 `task_id` 即失效，再用它会提示「结果已取走」而非任务丢失），之后继续等待一律用 `session_id`
- 已知关键输出（如 `Listening on`）时给 `wait_for` 正则，命中即提前返回，不必等满 `yield_time_ms`
- 提前返回后剩余输出会缓冲在会话里，`output_file` 始终是完整输出
- 提示「会话仍有未结束的命令」是因为一个会话同一时刻只跑一条命令，先 `await_async` 收完再发下一条；要给运行中的命令喂输入用 `write_stdin`
- 常驻会话（`keep_session`）里不要用 `exit`/`exec` 结束循环，那会杀掉整个 bash；应使用 `break`。若命令已经 `exit`，工具会把剩余输出标为 `completed:true` 并关闭会话，无需再 `await_async`（0.0.177 起 `write_stdin` 写 `exit` 也会真正回收会话，不再占用会话数配额）
- `async: true` 的后台任务跑过 30 分钟也能拿到结果：0.0.177 起超时只告警、结果继续保留交付；旧版会把任务移出登记表，`await_async` 只返回「后台任务不存在或已被消费」且结果永久丢失。仅超过 24 小时未结束才回收

## 找不到文件

- CLOUD vs LOCAL 工作区位置不同
- 路径是否相对工作区根；clone 是否成功

## 微信 Bot

- 桌面端是否绑定且未解绑
- `WEIXIN_BOT_ENABLED`、监控是否开启
- 系统设置 Agent/模型；服务器到 ilink 网关网络

## 定时任务

- 是否启用；Cron 是否为 Spring 格式
- 绑定会话是否存在；会话是否长期运行/等待审批
- 状态 `QUEUED`：会话忙，已排队
- 排队消息在对话里出现两条一模一样的内容：旧版自动消费时若执行提交被拒（并发打满），会回补队首却不删已落库的消息，下次消费再写一条。0.0.177 起统一补偿（回补队首 + 删孤儿消息），不再重复或丢失

## 任务完成通知

- 「设置 → 消息通知」已开启且 Webhook 已测通
- 机器人安全设置；`APP_NOTIFICATION_WEBHOOK_SECRET`
- 换渠道须重新填 Webhook
- 收到「执行失败」推送但对话页任务是「已完成」且看不到失败痕迹：后端重启（蓝绿部署）后崩溃恢复对同一会话并发续跑了两次，失败的那一路抢先落了 FAILED 终态并发出通知，成功的一路随后把会话改回 COMPLETED。0.0.109 已修复；升级前遇到以对话页最终结果为准
- 所有人突然都收不到通知（Webhook 自测正常）：旧版调度器读后台参数失败一次（DB 抖动等）就断了轮询链，日志只有「任务通知调度参数读取失败，1 分钟后重试」，实际不会重试，须重启后端。0.0.177 起失败后 1 分钟自动重排

## 上下文压缩

长会话接近窗口上限时自动压缩，界面有提示属正常。云端（CLOUD）会话中被压缩的原始消息已按压缩批次归档为 JSONL 文件（会话 runtime 目录下的 `compaction/`），Agent 可用读文件/搜索工具回读历史细节，无需重申全部背景；本地（LOCAL）会话不产生归档。压缩摘要请求复用当前会话主模型请求的前缀（含 Responses 协议的 `prompt_cache_key`），以便命中上游前缀缓存；最终是否命中仍由模型供应商决定。压缩指令以系统通知发出，不会当作用户原话；压缩后会把最新一条真实用户消息接回上下文，避免 Agent 把「只整理摘要、不要继续执行」当成当前任务。

压缩在轮末检查，因此**单轮暴涨**（例如一次 `open_web_page` 拉回几十万字符正文）可能在当轮就顶到窗口上限，压缩只能在下一次检查点生效。`open_web_page` 已把正文默认上限压到 50000 字符并在截断时落盘完整内容（见 `runtime/<uid>/<sid>/webPages/`），正是为了降低这种单轮暴涨的概率。

## 网页正文截断

`open_web_page` 抓取的正文超过 `harness.webPage.maxOutputLength`（默认 50000 字符）时只返回前 50000 字符，并在返回 JSON 里带 `truncated: true`、`full_content_file`（完整正文的落盘文件路径）和 `message`（回读指引）。Agent 需要被截断的部分时应使用 `read_file`（支持 `offset`/`limit` 分页）或 `grep_search` 读取该文件，不要重新抓取同一网页。落盘位置为会话 runtime 目录下的 `webPages/<url-slug>.md`，仅 CLOUD 会话；LOCAL 会话、缺少 userId/sessionId 或写盘失败时不会落盘，此时被截断部分本次不可恢复，工具返回里会明确说明。

## 长用户消息（文件化，0.0.378 起）

大批量精确数据（如上万个用户 ID）不适合让模型复述，压缩也会丢失精度。两条通道把原文变成文件：

- 桌面输入框粘贴 ≥2000 字符的纯文本时自动转为 `pasted-text-N.txt` 待发附件（不进编辑器，静默转换；附件位已满时回落为直接插入并提示）；
- 其他渠道（手动输入、飞书/钉钉入站、定时任务）或未达阈值的消息，Agent 可调用内置工具 `dump_user_messages`（参数仅 `recentCount`，默认 1、上限 10）把最近 N 条用户消息原文逐条落盘，返回 `files: [{messageId, path, bytes}]`。CLOUD 落点 `runtime/<uid>/<sid>/userMessages/user-message-<消息id>.txt`；LOCAL 桌面端经内部工具写到本机 `~/.mao/attachments/<host>/<sid>/`，`mao-agent --local` 写到本机 `~/.mao/agent-cli/runtime/<sessionId>/userMessages/`。同一消息重复导出覆盖同一文件；工具**不移除**上下文里的原始消息。

## mao-cli / mao-agent

| 问题 | 处理 |
|------|------|
| 401 未登录 | 云端 shell 查 `MAO_TOKEN`；本地 `mao auth login` |
| `command not found: mao` | 在 mao-cli 目录 `npm install . -g` 或 `node bin/mao-cli.js` |
| mao-agent 退出码 4 | LOCAL 非 TTY 需审批；用 `--on-approval` 或 TTY |
| 对话应用 mao 发消息 | 错用工具，应换 mao-agent |
| mao-agent 界面错乱 / 边框乱码 | 终端不支持 Unicode 或宽字符：加 `--ascii`；日志采集场景用 `-p --output-format json` |
| mao-agent 终端太小报错 | 交互模式最低 8 行 × 20 列，放大窗口或改用 `-p` |
| mao-agent 提示「会话忙，已排队」 | 该会话有执行在跑，REPL 会自动重发；`-p` 用 `--if-running cancel` 抢占或 `fail` 直接退出 |
| mao-agent LOCAL 报「拒绝访问工作区外的路径」 | 路径沙箱：文件/搜索/`workdir` 必须在信任工作区或本会话 runtime 内，符号链接指向外部同样被拒。到目标目录重新启动 `mao-agent --local` |
| mao-agent LOCAL 报「拒绝服务端下发的工作区」 | 会话 workspace 被改到本地工作区之外。改回本地路径，或在目标目录新建会话 |
| mao-agent LOCAL 报找不到 bash | shell 工具固定用 bash；容器/精简系统需安装 bash |
| LOCAL shell 里 `mao` 报 401 | 新版服务端会随工具帧注入短效 `MAO_TOKEN`，401 说明未拿到环境包（旧后端 / mao-agent 过旧）：升级后重试，或在该机 `mao login` 写入 `~/.mao/auth.json` 兜底 |
| `--approve-rule` 报错退出码 4 | 必须写成 `tool:pattern`；`*`、`*:*`、只写工具名都会被拒绝 |
| LOCAL 任务无任何回复、约 60 秒后失败 | 客户端版本过旧：技能同步完成信号未带 `syncId`，服务端等到超时才判失败。升级桌面端或 `mao-agent update`（修复见 0.0.94）。新版服务端会直接提示「技能同步失败：客户端未回带技能同步标识 syncId」 |
| 桌面端对话报「技能同步失败：客户端 60 秒内未回报技能同步结果」 | mao-agent 已退出但会话仍绑定它的设备：0.0.455 起桌面端与 mao-agent 共用同一份 `~/.mao/agent-cli/device.json`，同步帧投给该设备下的所有本地连接，桌面端可直接接手；若仍报错，确认桌面端与 `mao-agent --local` 至少有一个在线。一列满 60 秒后才失败说明本地连接都不可写，服务端会直接提示「没有可用的本地执行端连接」 |
| LOCAL 任务报「技能同步失败：没有可执行本机工具的客户端连接」 | 桌面端 / `mao-agent --local` 未连上或已退出；重新启动客户端后重发 |
| LOCAL 任务报「技能同步失败：登录已过期，请重新登录后重试」 | refresh token 已过期或账号被登出（服务端 401）：重新登录后重发；仅 access token 过期时桌面端会自动换票重试，不会走到这条 |
| LOCAL 任务报「技能同步失败：与服务器的连接被重置（ECONNRESET），目标 …」等网络原因 | 执行端下载技能包时网络层失败（错误码取自 fetch 的 cause：ENOTFOUND / ECONNREFUSED / ETIMEDOUT / 证书校验失败等）：检查本机网络、代理、DNS 与客户端配置的服务端地址；点「重试」会跳过技能同步直接起跑 |
| 闪断后任务照常起跑（不再 60 秒超时） | 新版客户端断线重连鉴权成功后，服务端对仍 pending 的技能同步按「同用户 + 同设备」补发原帧（同一 syncId，客户端幂等去重），无需点重试 |
| `--model` / `/model` 报「多个模型名为 X」或「找不到名为 X 的模型」 | 取值优先按显示名匹配、厂商串兜底，见 [mao-agent.md](mao-agent.md) 的「模型解析」。用 `mao model list-active` 查候选，必要时直接给 `--model <id>` |

## 云端终端（0.0.97 起）

| 现象 | 排查 |
|------|------|
| 终端按钮置灰 | 悬浮看 tooltip：未打开任务 / 无 `terminal:use` 权限（默认只授管理员）/ 任务工作区不可用 / 未登记执行端 / 执行端设备离线 / 当前桌面客户端版本不支持远程终端（请升级）/ 当前 mao-agent 版本不支持远程终端（请升级） |
| 新建终端报「仅云端任务支持远程终端」 | 当前任务既非 CLOUD 也未装配中继（LOCAL 终端走执行端的桌面客户端或 mao-agent 主机，需已升级的执行端在线） |
| 新建终端报数量上限 | 达到 `terminal.maxSessionsPerTask` / `terminal.maxSessionsGlobal`，关掉不用的终端或调大配置（需重启后端） |
| 打开终端后立刻报错/后端 `npm ci` 失败 | 服务器缺 `python3 make g++`，`node-pty` 原生模块没编译成功，装好后重新 `npm ci && npm run build` |
| mao-agent 主机侧报「终端启动失败」（`require('node-pty')` 正常） | `node-pty` 的 `spawn-helper` 丢了可执行位（npm / 打包常给 0644）：0.2.0 起加载期自动补 x 位；旧版手动执行 `chmod +x "$(readlink -f "$(npm root -g)/mao-agent/node_modules/node-pty")/prebuilds/$(node -p process.platform)-$(node -p process.arch)/spawn-helper"` 后重启 `mao-agent local --serve` |
| 终端全部消失 | 后端重启不恢复终端（预期）；或触发空闲/存活回收（`terminal.idleTimeoutMinutes`、`terminal.maxLifetimeHours`；切走任务或收起面板后终端开始计空闲）；任务被删除也会关闭其终端 |
| 提示「终端已在其他窗口打开」 | 同一终端只能被一个连接接入，新连接会顶替旧连接。在新窗口继续用，或在旧窗口点面板顶部的「重新接管」夺回 |
| 输出里出现「输出过快，已丢弃部分内容」 | 客户端消费不及时触发背压丢帧；减少 `cat` 大文件这类刷屏输出 |
| 输出里出现「终端连接超时，若未自动恢复请重新打开终端面板」 | attach 15 秒未收到服务端回帧；断线场景会自动重连重绑，此提示表示未自动恢复，收起再打开面板或点「重新接管」 |
| 手机上输入第二个字符时跳到下一行 / 提示符重复出现 | 2026-11-25 修复：软键盘开合以外的 `visualViewport` 抖动不再触发终端重排。此前输入法候选栏、输入瞬间的视口抖动会反复 resize PTY，shell 每收到一次 SIGWINCH 就重绘提示符，看起来像字符自己跳行。先刷新到最新 `desktop/dist`；仍复现时把面板最大化后再输入可规避 |
| 终端提示符前缀是什么 / 为什么只显示一个数字 | 默认 `~/.bashrc` 在首次创建终端时生成，提示符是 `[会话ID] 工作目录 $`；旧版 `[mao 任务名]` 前缀会在下次创建终端时按会话 ID 升级（用户自己改过 PS1 则保持不变） |
| 手机上输入符号时重复输出前面已输入的内容 | xterm 隐藏输入框累积值被输入法整段重发（[xterm.js#6078](https://github.com/xtermjs/xterm.js/issues/6078)）。0.0.98 起触屏端自动清扫；仍出现时按一次回车或 Ctrl+C 可清空累积值 |
| 手机上滑动不能翻终端历史 | 2026-11-25 起触屏端支持单指滑动（xterm 6.0 自身没有触摸滚动）。先刷新到最新 `desktop/dist`；全屏程序（less / vim）里滑动是发方向键，tmux 开了 mouse 时合成滚轮，属预期 |
| 手机上 Ctrl / Alt 粘滞键对软键盘无效 | 2026-11-25 起改为在 `onData` 层应用，软键盘提交的字母也能转控制字符；旧版本只对外接键盘有效，刷新到最新前端即可 |
| 手机上长按终端想复制输出 | 2026-11-25 起长按终端 500ms 直接打开「选择文本」快照层（长按不再弹系统的「粘贴 / 自动填充」菜单），在里面长按选择、用系统菜单复制，或点「复制全部」。也可以走按键条 `⋯` →「选择文本」；全屏程序（vim / less）只能复制当前一屏 |
| 手机上粘贴提示「无法读取剪贴板」/ 粘贴没反应 | Android WebView 常拒 `clipboard.readText`：改用按键条「粘贴」弹出的「粘贴到终端」对话框，长按文本框用系统菜单粘贴后点「发送」。多行文本还会再确认一次（未开 bracketed paste 时每行会立即执行） |
| 软键盘遮住终端 / 面板超出屏幕 | 2026-11-25 起面板高度按 `visualViewport` 钳制并避让，页面高度改用 `dvh`；打开面板 / 新建终端会自动聚焦并弹出软键盘，只想看输出时点按键条上的 ⌨ 收起。仍异常时升级 Android System WebView（旧版不支持 `dvh`），或先把面板最大化再调字号 |
| 手机上多行粘贴被逐行立即执行 | 当前应用没开 bracketed paste（如普通 shell 提示符）。确认弹窗里选「仍要粘贴」就会逐行执行；可在 vim / less 等支持 bracketed paste 的程序里粘贴，缩进不会被破坏 |
| 切后台回来终端清屏 | 增量回放只在「不触发整页刷新」的重连 / 切任务路径生效；`useForegroundRecovery` 整页刷新会重建 xterm，仍全量回放（预期）。短断线 / 回前台不清屏 |
| 断线后画面缺一段、随后又提示「输出过快」 | 背压丢帧会打断增量序号链，客户端会在下次 attach 时自动全量回放恢复；期间缺口无法补，减少 `cat` 大文件这类刷屏输出 |
| 输出里出现「历史输出过长，已截断前面部分」 | 断线回放缓冲只保留最近 `terminal.outputBufferBytes` 字节 |
| 反复断连 | 同 WebSocket 排查：Nginx `location /api/ws/` 的升级头与 `proxy_read_timeout` |

## 获取日志

```bash
tail -f /opt/mao/backend-ts/logs/backend-ts-*.log
tail -f /opt/mao/backend-ts/logs/blue-green-drain.log
```

开发环境日志目录见 `MAO_LOG_DIR` 或 `backend-ts/logs`。
