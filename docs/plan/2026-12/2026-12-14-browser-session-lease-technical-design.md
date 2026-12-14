# 浏览器跨轮保活：会话级租约

- 状态：已评审可行（2026-12-14）。评审补充：§3.6 runner token 续期、D11/D12、§3.2 删除顺序、§3.1 退出清单与租约粒度。本文只做方案，不含实现
- 日期：2026-12-14
- 一句话：浏览器不再随这一轮任务结束被 `Browser.close`，改为挂在 Mao 会话上的租约——人在直播里登录、再发一条「继续」时，下一轮接的是同一个页面；空闲、手动停止、会话删除和应用退出才真正关掉。
- 关联现状（撰写时已对照当前代码，不是复述旧方案）：
  - 技能约束：`skills/bundled/browser-use/SKILL.md`「浏览器只活在你这一轮执行里」
  - 终态收口：`backend-ts/src/session/task-terminal.service.ts` 的 `finishExecution` → `stopBrowserLive`；CLOUD `streaming-ws-handler.ts` 的 `notifyRunnerStop` / `stopBrowserLiveForSession`；LOCAL `desktop/src/composables/useStreamWS.ts` 终态调用 `browserLive.sessionEnded`，主进程 `desktop/electron/browserLive.cjs` 的 `sessionEnded` 对 `COMPLETED|FAILED|CANCELLED` 发停止
  - 采集端：`skills/bundled/browser-use/scripts/browser-live-host.mjs` 的 `doStop`（CDP `Browser.close`）与 2 小时硬上限
  - 进程模型：`docs/plan/2026-11/2026-11-20-browser-live-pip-technical-design.md` P3——playwright-cli daemon 与 Chrome 自成进程组，shell 的整组 `SIGKILL` 杀不到；Windows 命令完成后的树杀同样够不着（`docs/plan/2026-11/2026-11-21-browser-use-windows-local-technical-design.md`）
  - 订阅校准：会话已终态时即使直播缓存还在，也下发 `browser_live_absent`，不再重放「直播中」（`calibrateBrowserLiveStateOnSubscribe`）

## 0. 名词

| 名词 | 含义 |
|---|---|
| 一轮 | 一次 Agent 执行，从用户消息进入到 `finishExecution` 把相位写成终态 |
| CLI 会话 | playwright-cli 的 `-s` / `PLAYWRIGHT_CLI_SESSION`，daemon 按这个名字持有一套浏览器 |
| Mao 会话 | 聊天会话。运行时目录为 CLOUD `<runtimeRoot>/<uid>/<sid>/`、LOCAL `~/.mao/runtime/<hostKey>/<sid>/` |
| 租约 | 浏览器进程、页面与登录态的存活期限。持有者是 Mao 会话，不是一轮执行 |
| sidecar | `browser-live-host.mjs`。旁路 CDP 采帧，停止时执行 `Browser.close` |

## 1. 现状与问题

### 1.1 要接上的场景

Agent 打开浏览器，发现要登录，把结论写给用户后这一轮结束。用户在直播画面里输入账号密码，再发「继续」。下一轮应落在刚才那个页面上，而不是新开一个未登录的浏览器。

同一种衔接也适用于：这一轮失败或被取消后用户说「继续」；用户在两轮之间自己点了页面、填了一半表单。

### 1.2 现在为什么接不上

daemon 本身跨命令活着。同一轮里多次 shell（默认 `keep_session=false`，命令结束整组击杀）之后，下一条 `snapshot` 仍能打到同一个 Chrome（P3）。掐断跨轮的是任务终态上的主动关闭，两条通道都走：

1. CLOUD：`finishExecution` 调用 `stopBrowserLive` → runner 收到 `browser_live_stop`，`reason: session_end`。这个钩子覆盖 WS、飞书、钉钉、开放 API、定时任务、信号哨兵。它当初是为了修「飞书任务完成后绿点不灰」——终态必须有人去停浏览器。
2. LOCAL：桌面收到终态 `session_status` 后 `sessionEnded` → sidecar `POST /stop` → 同样 `Browser.close`。

sidecar 的 `doStop` 对已接入的浏览器发 `Browser.close`，约 1.8 秒后广播 `browser_live_stopped` 并退出。默认 profile 只在内存里。用户在 Agent 回复之后才输入的密码，写进一个正在被关掉的进程，下一轮看不到。

另外两只钟会在「人不发命令、只在页面上操作」时提前收掉浏览器，不能拿来当租约：

- playwright-cli 无头会话默认约 1 小时没有 **CLI 命令** 就退出。用户登录、点验证码都不算命令。
- sidecar 进程启动满 2 小时走 `emitStopped('timeout_2h')` 后退出，这条路径**不**调用 `doStop`，Chrome 是否还在取决于上一只钟。

### 1.3 为什么不把「挂住这一轮」或 `state-save` 当主方案

挂住这一轮（轮询或 `ask_user_questions`）今天就能让浏览器活着，因为相位还不是终态，没人发停止。代价是这一轮一直占着「执行中」，用户不能用一条新消息把任务接回来。那是另一条交互，不是本需求。

`state-save` / `state-load` 只能在浏览器还活着时把 cookie 写进工作区。登录发生在轮次结束之后，来不及存；标签、滚动位置、内存里的 SPA 和未提交表单也不会跟着走。它可以继续当「下次免登录」的可选手段，不解决这次交接。

## 2. 目标与非目标

### 2.1 目标

1. 一轮正常结束、失败或取消之后，该 Mao 会话的浏览器、当前页和登录态仍在；直播保持可看、可操作。
2. 用户发「继续」后，新的一轮在同一运行时目录里执行 CLI。浏览器还在则 `snapshot` 接上，不重新 `open`。
3. 下面这些时机仍然关掉浏览器，并让直播绿点 /「直播中」与真实进程一致：用户点「停止浏览器」、Agent 执行 `close`（`close-all` / `kill-all` 按 D12 在技能文案中禁用）、会话删除、租约空闲到期、桌面应用退出。
4. 同一台机器、同一个 OS 用户下的两个 Mao 会话各用各的浏览器。CLOUD 容器里并发会话不得因为都叫 `default` 抢到同一个 Chrome。
5. 回放按真实开关浏览器结算：跨轮等待算同一场，任务终态不切一刀。

### 2.2 非目标

- 不把默认 profile 改成 `--persistent` 落盘。跨轮靠进程还活着，不靠磁盘上的用户目录。
- 不新增管理后台超时配置。空闲时长写死在 sidecar。
- 不改变协作语义：直播 Tab 仍可与 Agent 同时操作同一页，没有接管 / 暂停。
- 不改变 shell 的进程组回收，也不改 Windows「命令执行中被取消则树杀可能打到 daemon」的既有竞态。那种情况下下一轮就是新浏览器。
- 不改审批、沙箱、帧通道和回放归档格式。

## 3. 方案

浏览器的所有者仍是 playwright-cli daemon。sidecar 仍是旁路摄像头，并成为租约的计时器。任务终态不再发停止。

```
一轮执行中 ──CLI──► daemon / Chrome ◄──CDP── sidecar ──帧──► 桌面
                         │                    │
                    命令结束进程组击杀     空闲计时（滑动）
                    杀不到 daemon          用户输入 / 新命令则清零
                         │                    │
下一轮 CLI ──────────────┘                    │
（同一运行时目录、同一 CLI 会话名）            │
                                              ▼
                         空闲到期 / 用户停止 / 删除会话 / 应用退出
                                              │
                                         Browser.close
```

### 3.1 租约时钟

只认两类活动，刷新「最后活动时间」：

- wrapper 每次真正执行 CLI 时，更新该会话 `.mao-browser/activity` 的 mtime（`snapshot` 也算，纯探测 Node 版本那种不经 wrapper 的命令不算）。
- sidecar 处理协作输入（`browser_live_input` / LOCAL `POST /input`）时刷新同一计时。用户在页面上打字、点击、滚动都算。

不认画面帧。动画页、视频、转圈会一直出帧，拿来续租约会永远关不掉。

空闲阈值 **30 分钟**。到期走与用户点击停止相同的 `doStop`：`Browser.close`、广播停止、结算本场回放、sidecar 退出。

`open` 由 wrapper **强制**带上 `--idle-timeout=0`（调用方自己写了也改写成 0）。playwright 那只「只看 CLI 命令」的钟关掉，避免用户登录超过一小时、期间没有新命令时浏览器先死、sidecar 还以为租约有效。sidecar 异常退出前，凡是代码走得到的出口（空闲、runner 重试耗尽、收到停止、SIGTERM/SIGINT、uncaughtException / unhandledRejection）都先 `doStop`，避免 `idle-timeout=0` 之后留下无人管的 Chrome——现状 SIGTERM 只广播不关浏览器，容器停止 / 编排层优雅退出是最常见的 SIGTERM 来源，不补这条就是又一个永生 Chrome；崩溃护栏路径至少尽力同步发一次 `Browser.close` 再退。进程被 `SIGKILL` 时做不到这一点，残留进程靠下次 `open` 前的端口探测自然换新端口，旧进程要等操作系统回收；这一点在风险里接受，不为本方案加系统级清扫器。

去掉现在的 2 小时「到点只发 stopped、不关浏览器」的定时器。它和租约冲突，也会把直播状态打成已结束而 Chrome 还在。

租约粒度是 Mao 会话级（liveDir 级）：一份 `activity` 文件、一个 sidecar，到期 `doStop` 关掉该会话的**全部** CLI 会话浏览器（`default` 与 `-s=auth` 等一起）。与「租约持有者是 Mao 会话」一致，不按 CLI 会话分别计时。

### 3.2 不再因任务终态关闭

| 事件 | 现在 | 改后 |
|---|---|---|
| `COMPLETED` / `FAILED` / `CANCELLED` | CLOUD `finishExecution` 发 `session_end`；LOCAL `sessionEnded` 发 `/stop` | 不发停止。相位照常进入终态，队列、审批、流式气泡的收口不动 |
| 用户「停止浏览器」 | `user_stop` → `Browser.close` | 不变 |
| Agent `close` / `close-all` | Chrome 退出，sidecar 判死 | 不变 |
| 会话删除 | 只删运行时目录里的文件，杀不到已脱离的 Chrome（今天多半已在终态被关掉，所以不明显） | 删除流程里显式停止。CLOUD：runner 还在就走现有 `stopBrowserLiveForSession`。LOCAL：桌面得知会话已删时 `postStop`。客户端不在线时，本机 sidecar 的 30 分钟空闲仍是兜底。**顺序硬约束：停止信号必须先于运行时目录清理**——`deleteSession` 的清理链会 rmSync 运行时目录（含 `.mao-browser`），目录先没会触发 sidecar `killBrowserEntry('browser_exit')`（2s 后退出、不发 `Browser.close`），叠加 `--idle-timeout=0` 后 Chrome 从此无人管、永久存活。CLOUD 在 `deleteSession` 清理段（`session.service.ts:864-870`）最前发停止；LOCAL 前端删除成功的调用点先 `stopBrowser` 再提示完成 |
| 桌面应用退出 | `shutdown` 对 LOCAL 同步 `POST /stop` | 不变 |
| 30 分钟无命令且无协作输入 | 无此状态（终态已经关掉） | `doStop`，停止原因 `idle` |
| 刷新 / 重连时会话已是终态 | 有直播缓存也下发 `browser_live_absent`，避免「关浏览器进行中」被重放成直播中 | 缓存还在就重放 `browser_live_started`。缓存表示浏览器被故意留着，不再表示「关闭指令还在路上」 |

`finishExecution` 里去掉 `stopBrowserLive` 之后，飞书等通道的绿点不再靠「任务完成就关浏览器」变灰。绿点改为跟着真实直播：浏览器还在就保持亮，空闲关闭或用户停止后的 `browser_live_stopped` 再灭。订阅校准必须和这个事实一致，否则刷新会把还开着的直播清掉，或把已经关掉的直播留在亮着。

### 3.3 CLI 会话名按 Mao 会话隔开

wrapper 今天的默认 CLI 会话名是 `default`（`browser_cli.sh` / `browser_cli.mjs`）。shell 的 cwd 是工作区根，不是会话运行时目录；CLOUD 上多个会话以同一个 OS 用户并发执行。daemon 按会话名区分浏览器（直播方案已按「命名会话各自独立」实现端口文件）。保活把重叠从「一轮里的几分钟」拉长到「最多 30 分钟空闲」，`default` 重名会变成两个聊天抢同一个 Chrome。

wrapper 对经过它的每条命令改写会话名，Agent 无感：

- 未指定 `-s` / `PLAYWRIGHT_CLI_SESSION`：实际名字为 `mao<sid>`，`sid` 用运行时目录名（sidecar 启动时已经这样取）。
- 指定了 `-s=auth`：实际名字为 `mao<sid>--auth`。同一会话里 Agent 继续写 `-s=auth`，wrapper 每次做同一映射。
- 端口文件、生成的 config 用改写后的名字，与 sidecar 扫描的 `cdp/<cliSession>.port` 一致。

实施前用当前镜像里的 `@playwright/cli` 做一次双会话冒烟：同一 OS 用户、两个运行时目录、同时 `open` 不同 URL，确认页面互不影响。若该版本的 daemon 并不按会话名隔离，本方案不能只改终态停止，必须先把隔离做实（换用该版本提供的按目录隔离手段，或升级 CLI）。冒烟未过不合并「终态不关闭」。

### 3.4 下一轮怎么接

技能说明改写（`SKILL.md` 里「只活在这一轮」整段），会话副本在下一次技能同步后生效。正在使用旧副本的会话，在同步之前仍可能按旧提示把控制权交回去并以为浏览器会留着——发布说明里写明需要新开一轮或等技能同步。

新文案的行为约定：

- 浏览器跟这个 Mao 会话走。回复用户不会关掉它。用户可以在直播里登录或改页面，然后发新消息。
- **禁用 `close-all` / `kill-all`**：这两个命令作用于 daemon 的全部浏览器（全局语义，跨 Mao 会话）。会话名已强制 `mao<sid>` 前缀，多会话并存成为常态，一条 `close-all` 会把其他 Mao 会话正合法保活的浏览器一起关掉。清理只用 `close`（自己改写后的会话名）。
- 新一轮先 `snapshot`（或等价的「浏览器是否还开着」）。还在就基于当前页继续，不要 `open` 把用户刚登好的地址冲掉。用户明确要去别的网址时再导航。
- `snapshot` 表明浏览器已关（空闲到期、用户停止、上一轮里执行过 `close`）时，直接说明并重新 `open`，不要假装还停在登录后的页面。
- 任务真正做完、不再需要这个页面时，仍然 `close`，避免空占到 30 分钟。

`references/session-management.md` 里「无头一小时空闲退出」与运行时不一致。该文件是上游 CLI 说明，实施时在 `SKILL.md` 写明以租约为准，不改写整份上游参考，避免和 CLI 原文混成两套时钟。

### 3.5 直播与回放

任务终态不再产生 `session_end`。直播 Tab 保持当前页，停止按钮仍在。新增停止原因 `idle`，文案「浏览器空闲超时已关闭」。`session_end` 的文案「任务已结束」不再用于一轮执行结束；若删除会话仍复用该 reason，文案改成与删除相符，或另用 `session_deleted`。不要让用户在还能操作的页面上看到「任务已结束」。

录制在 sidecar 进程活着时不因为一轮结束而结算。跨过登录等待的是同一场回放；中间画面不变的间隙本来就不出帧。真正 `doStop` 或 CDP 判死时走现有结算。回放列表里「进行中」继续表示这场还没结算且当前会话仍在直播，不用另加状态。

按需推流不变：没人看且没在录时可以停采。停采不是关浏览器，也不是刷新租约。

### 3.6 runner token 续期（CLOUD 租约不被 2h TTL 隐性封顶）

sidecar 的 CLOUD WS 用 `MAO_TOKEN`（shell JWT，TTL 默认 **2 小时**，`app-config.ts` `shellExpiration`）做 `runner_auth`，只在被 wrapper spawn 那一刻从环境继承一次。后端在**每条命令执行前**会现签新 token 注入 shell（`shell-session-tool.ts` `injectMaoToken`），但命令刷新的 token 对已存活的 sidecar 不可见。后端重连时重新校验 token（过期即拒，`getAccessTokenMetadata` 检查 `exp`）→ 重试 3 次 × 2s 耗尽 → `runner_exit`。

删掉 sidecar 自己的 2h 定时器后，这只钟以另一种形式回来：**token 过期后的任意一次断线重连都会被拒，浏览器被关**，且时机取决于网络抖动 / 后端发布的发生时刻。方案不处理它的话，CLOUD 的租约承诺实际是「sidecar 启动那条命令所签 token 的 2h 寿命」，§6 写的 30 分钟上限不成立。

补法（不需要后端新增任何接口，token 本来就每条命令现签）：

- wrapper 每条命令把它拿到的 `MAO_TOKEN` 原子写盘到 `<liveDir>/runner.token`（与 `activity` mtime 同一刷新点；0600，与 live.json 同权限口径）。命令在跑 = token 新鲜，自然跟随。
- sidecar 每次建立 / 重建 WS 连接前重读该文件；`runner_auth` 用最新 token。文件缺失回落进程 env 里的旧值（兼容旧 wrapper）。
- 断线重试从「3 次 × 2s 固定」改为指数退避（如 2s/8s/30s/2min/5min 封顶，无限次重试直到空闲到期或收到停止）——租约模式下后端发布窗口（滚动部署几分钟）不应再等效于「全量浏览器被关」；空闲时钟仍在走，重连失败拖到 30 分钟空闲后由 `doStop` 收口，不产生新的永生路径。

LOCAL 无此问题（不走 runner_auth）。

## 4. 决策

| # | 决策 | 结论 | 理由 |
|---|---|---|---|
| D1 | 谁持有浏览器 | 仍是 playwright-cli daemon | P3 已证明它跨 shell 回收存活。再做一层平台托管的浏览器会把 Agent 的 CLI 用法拆掉 |
| D2 | 谁计时 | sidecar 滑动空闲 30 分钟 | 必须把「用户正在页面上操作」算进活动。playwright 的空闲只认 CLI 命令，会在登录过程中把浏览器关掉 |
| D3 | playwright 空闲 | wrapper 强制 `--idle-timeout=0` | 两只钟并存时，用户只打字、Agent 还没收到「继续」，先响的是 CLI 那只 |
| D4 | 终态是否关闭 | `COMPLETED` / `FAILED` / `CANCELLED` 都不关闭 | 「继续」在失败和取消之后同样要接页面。执行状态的收口与浏览器寿命分开 |
| D5 | 隔离 | CLI 会话名强制加上 `mao<sid>` 前缀 | 默认名 `default` + 共享 OS 用户。保活后碰撞窗口变长 |
| D6 | 订阅校准 | 终态但直播缓存仍在 → 重放 started | 旧逻辑把「关闭进行中」和「故意留着」都当成缓存残留。改完之后缓存在 = 浏览器在 |
| D7 | 删除会话 | 显式 `Browser.close`，离线则靠空闲兜底 | 删运行时目录杀不到 detached Chrome。今天被终态关闭掩盖了 |
| D8 | 技能文案 | 删掉「回复即关浏览器」，改为先 snapshot 再决定是否 open | 只改生命周期、不改提示词时，模型仍会按旧文案结束轮次并在下一轮重新 open，把登录页冲掉 |
| D9 | 回放切分 | 按浏览器进程，不按执行轮次 | 登录等待是用户要回看的那段。终态切段会把「登之前」和「登之后」拆成两场，而且登的时候往往还没有下一场的开始事件 |
| D10 | 超时可配置 | 首版不进系统设置 | 30 分钟是产品常量。配置面要连管理端、默认值和运行中热更新，与本需求无关 |
| D11 | runner token 过期 | wrapper 落盘现签 token，sidecar 重连前重读 + 退避重试 | shell token 2h TTL 会在 token 过期后的首次重连把浏览器关掉，30 分钟租约承诺不成立。token 每条命令现签（`injectMaoToken`），落盘即续期，后端零改动 |
| D12 | `close-all` / `kill-all` | SKILL.md 禁用，改 `close` 自己的会话名 | daemon 全局语义 + 会话名前缀化后多浏览器并存是常态，跨会话误杀从「少见」变「必然」 |

## 5. 改动面

实施时按同一版本交付。只停掉终态关闭、不改 sidecar / wrapper 时，旧的 1 小时 CLI 空闲和 2 小时 sidecar 退出仍在，用户登录续不上租约。

| 位置 | 改动 |
|---|---|
| `backend-ts/src/session/task-terminal.service.ts` | `finishExecution` 不再调用 `stopBrowserLive`。`stopBrowserLive` 改公开，专供删除会话路径 |
| `backend-ts/src/session/ws/streaming-ws-handler.ts` | `calibrateBrowserLiveStateOnSubscribe`：终态 + 仍有直播缓存 → 重放 started。`notifyRunnerStop` / `stopBrowserLiveForSession` 供删除使用，reason 参数化（`session_deleted`）；`handleBrowserLiveStop` 对已删会话静默（客户端删除后补发的 stop 帧不发 error） |
| `backend-ts/src/session/session.service.ts` | `deleteSession` 的清理链**最前**（rmSync 运行时目录之前）增加停止浏览器（runner 在则发停止），顺序见 §3.2 |
| `backend-ts/src/create-app.ts` | `SessionService` 注入 `stopSessionBrowserLive`（经 ctx 延迟解引用 wsHandler）；`taskTerminal.setBrowserLiveStopHandler` 语义改为删除出口 |
| `desktop/src/composables/useStreamWS.ts` | 终态不再调用 `sessionEnded`。会话删除的前端通知在 `stores/session/list.ts` 的 deleteSession 成功路径补 `stopBrowser` |
| `desktop/electron/browserLive.cjs` | `sessionEnded` 改为只承载「会话已删除」（不论相位都停，终态不再调用）。`shutdown` 保持。`scheduleStateCleanup` 由 stopped/absent 事件路径天然承接 |
| `desktop/electron/preload.cjs` 与 `desktop/src/types/electron.d.ts` | `sessionEnded` 注释更新为删除语义（phase 改可选） |
| `desktop/src/components/browser/BrowserLiveView.vue` | `idle`（浏览器空闲超时已关闭）与 `session_deleted`（会话已删除）的停止文案。终态之后工具条仍按 `isLive` 显示，不按任务相位隐藏 |
| `skills/bundled/browser-use/scripts/browser-live-host.mjs` | 30 分钟滑动空闲；活动含协作输入与 `activity` mtime；到期和可控退出（含 SIGTERM/SIGINT、崩溃护栏）都 `doStop`；删除 2 小时只退出不关闭的定时器；runner token 重读 + 指数退避重试 |
| `skills/bundled/browser-use/scripts/browser_cli.sh` 与 `browser_cli.mjs` | 改写 CLI 会话名；`open` 强制 `--idle-timeout=0`（`--idle-timeout=N` 与 `--idle-timeout N` 两形态都要压 0，两端解析口径一致）；每条命令更新 `activity` 并原子落盘 `runner.token` |
| `skills/bundled/browser-use/scripts/browser_cli_lib.mjs` | `leaseSessionName` / `forceIdleTimeoutZero` 纯函数（.sh 与 .mjs 共用语义，node --test 可测） |
| `skills/bundled/browser-use/SKILL.md` | §3.4 的行为约定替换现有「只活在这一轮」段落 |
| 单测 | 见 §7。终态重放的现有用例 `subscribeReplaySkippedForTerminalSessionEvenIfStateLingers` 要改预期 |

不改：帧协议字段、回放目录布局、协作输入事件种类、shell 回收、应用退出时的 `/stop`。

技能是会话副本。改 `SKILL.md` 后，已同步过的旧会话要等下一次技能同步才换提示词。运行时（终态不关闭、租约、会话名前缀）随 backend / 桌面 / 技能脚本生效，不依赖提示词——旧提示词最多让模型多 `open` 一次，不会把已经改完的租约退回「终态必关」。

## 6. 影响

**产品。** 一轮结束后直播不收起。用户会看到页面停在原地，可以登录再发消息。绿点在浏览器还活着时保持亮，这是事实而不是「任务还在执行」。任务相位、输入框、队列不受影响，该空闲仍空闲。

**资源。** 每个用过浏览器且未 `close` 的会话，在 CLOUD 或用户本机上多占一个 Chrome，上限大约是最后一次命令或按键之后 30 分钟。比「一轮结束就关」松，比「进程一直留着」紧。Agent 仍应在任务做完时 `close`。不做每用户并发浏览器配额，首版用空闲兜底。**纯观看不算活动**（帧不续租，§3.1）：用户只盯直播画面（监控页 / 长视频）超过 30 分钟不打字不点按，浏览器会被空闲关闭——这是接受的设计取舍，也是「浏览器空闲超时已关闭」文案的出处。

**隔离。** 这是本方案相对现有实现的新增义务。现在终态会尽快 `Browser.close`，`default` 重名的重叠很短。保活之后必须靠 `mao<sid>` 前缀。冒烟未过则不能上线终态不关闭。

**回放与隐私。** 同一场回放会包含用户登录之后的页面。直播今天已经把登录页给会话属主看，录制开关仍默认关，按键仍不进日志。变化是这段画面会跨过任务终态继续被看到、并在开启录制时进入同一场。属主边界不变。

**兼容。** 旧桌面连新后端：终态不再收到「请关闭」的 `session_end`，浏览器留下，直到新 sidecar 的空闲或用户停止。旧 sidecar 连新后端（技能脚本未更新的会话副本）：没有 30 分钟租约，也没有 `--idle-timeout=0`，行为退回 CLI 约 1 小时无命令退出，且 2 小时进程上限仍可能先把直播打成停止。同一版本发布可以避免这组组合；文档里写明技能脚本与后端一起走。

**取消竞态。** Windows 在命令还没结束时树杀，仍可能打死 daemon。POSIX 的组杀打不中。不在本方案修复。下一轮 `snapshot` 失败就重新 `open`，技能里已经要求这样说。

## 7. 测试

- 后端：`finishExecution(COMPLETED|FAILED|CANCELLED)` 不向 runner 发 `browser_live_stop`。删除会话且 runner 在连接表中时仍发送，且停止先于运行时目录清理。
- 后端：终态会话、直播缓存仍在 → 订阅得到 `browser_live_started` 且 `replay: true`。缓存已随 `browser_live_stopped` 清掉 → `browser_live_absent`。改写 `subscribeReplaySkippedForTerminalSessionEvenIfStateLingers`。
- sidecar：只出帧、无命令无输入，满 30 分钟调用 `Browser.close`。协作输入或 `activity` mtime 更新后续期。动画帧不续期。
- sidecar：SIGTERM 与崩溃护栏路径先 `doStop` 再退。
- sidecar：runner token 过期后的重连使用 `runner.token` 最新内容成功续上；文件缺失回落 env 旧值；指数退避在空闲到期前不放弃重连。
- wrapper：未写 `-s` 时传给 CLI 的会话名含本会话 id；`-s=auth` 两次命令映射稳定；`open` 的参数里空闲超时为 0（两种传参形态）；每条命令 `runner.token` 被刷新。
- 桌面：终态相位不再触发 `postStop`。`idle` 原因显示对应文案。应用退出仍发 `/stop`。删除会话时仍发 `stopBrowser`。
- 双会话冒烟（合并门槛）：同一 OS 用户两个会话同时打开不同网址，页面与 cookie 互不覆盖；其中一路终态后另一路浏览器仍在；一侧执行 `close` 不影响另一侧。
- 手工：打开登录页 → Agent 回复并结束 → 直播仍在 → 在页面登录 → 发送「继续」→ 新一轮 `snapshot` 看到登录后的地址。空闲超过阈值后直播结束，再发消息得到的是新浏览器。

## 8. 实施顺序

1. 隔离冒烟（D5）。未过则停，先解决 daemon 键，不改终态行为。
2. wrapper 会话名前缀、`--idle-timeout=0`、`activity` 戳、`runner.token` 落盘；sidecar 租约、退出路径统一 `doStop`、token 重读与退避重试。
3. 去掉终态关闭（后端 + LOCAL），改订阅校准与删除会话时的停止。
4. 停止文案与 `SKILL.md`。
5. §7 的自动化与一次手工登录交接。
