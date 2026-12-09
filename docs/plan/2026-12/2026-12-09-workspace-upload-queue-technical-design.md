# 工作区上传队列技术方案

- 日期：2026-12-09
- 状态：已实施（2026-12-09 按代码核实）；原状态：待评审。正文已按推荐决策写完，评审只改有异议的项
- 触发：文件管理里一次上传尚未完成时再拖入文件，正在上传的进度条直接消失，传输被中止
- 关联代码：
  - `desktop/src/components/file-browser/FileManagerPanel.vue`（`handleFiles`）
  - `desktop/src/components/file-browser/FileTree.vue`（`doUpload`）
  - `desktop/src/composables/workspace-file-write.ts`（`uploadWorkspace` / `sendUpload`）
  - `backend-ts/src/file/file.routes.ts`（`readWorkspaceUpload`）
  - `backend-ts/src/file/workspace-write.service.ts`（`upload`）
  - `skills/mao-cli/reference/desktop.md`（文件树 / 文件管理的上传说明）

## 0. 结论

工作区上传改成按工作区串行的队列。新的拖拽或挑选只入队，不中止已经发出的请求。文件管理页和左侧文件树看同一条队列：关掉页签、切走会话、KeepAlive 淘汰面板，都不会把传输掐掉。用户显式点「取消」才中止对应的一批。

后端协议不变：一次用户动作仍是一个 `POST /files/workspace-upload`。不拆成逐文件上传，不支持断点续传，不把队列存进磁盘。

## 1. 问题

`FileManagerPanel.handleFiles` 与 `FileTree.doUpload` 各持有一个 `uploadController` 和一个进度条。新的上传会：

1. 换掉 `uploadController`；
2. 把 `uploadCancelRequested` 置为 `false`；
3. 调用 `previous.abort()`，中止正在发送的 XHR；
4. 立刻用新批次的名称和 0% 覆盖进度条。

旧任务的 `catch` 发现控制器已经不是自己，直接 return。因此没有「已取消上传」提示，界面上就是上一批消失。文件树同一套逻辑。

这带来四件具体的事：

- 用户连续拖入两批文件时，第一批的字节被丢掉。进度还在涨时，服务端还停在 `readWorkspaceUpload` 的 multipart 解析，写盘尚未开始，这一批不会留下任何文件。
- 若请求体已经收完、服务端正在 `writeBytesAtomic`，客户端中止不会回滚。文件可能已经落盘，但旧任务不再提示成功，也不刷新目录。
- 进度条只有一格，排队、失败、跳过都无处可放。
- 面板 `onUnmounted` 也会 `abort()`。中心区文件管理在 `KeepAlive`（最多 20 个）里，关页签或被淘汰时，正在上传的文件同样被掐掉。文件树和文件管理各有一份控制器，同一会话可以同时发出两个请求，覆盖确认框（`ElMessageBox`）又是全局的，两批同时问「是否覆盖」会叠在一起。

`uploadWorkspace` 本身已经能按 `AbortSignal` 中止，且覆盖确认期间取消不会重传（`workspace-file-write.test.ts`）。缺的是队列，不是传输原语。

## 2. 目标与非目标

### 2.1 要做的

1. 同一次打开期间，后到的上传排在当前传输后面，不中止当前传输。
2. 文件管理与文件树共用同一工作区的队列，进度一致。
3. 取消只作用于被点中的那一批；失败或用户跳过不挡住后面的批次。
4. 关掉文件管理页签、切换会话、组件卸载，不中止队列。登出时中止全部。
5. 成功后刷新受影响的目录和文件树；失败留在队列里可重试。

### 2.2 明确不做

- 不改 `workspace-upload` 的协议、限额和写盘方式。一批文件仍是一个 multipart 请求，服务端仍是整包解析完再写。
- 不做逐文件进度、断点续传、跨刷新恢复。`File` 对象无法在重载后复原。
- 不在同一工作区内并行上传。见决策 D2。
- 不改聊天输入框附件、技能包上传、头像上传、管理后台发布包上传。那些不是这条 `workspace-upload`。
- 不加数据库迁移，不改 admin。

## 3. 现状锚点

| 位置 | 作用 |
|---|---|
| `FileManagerPanel.vue` `handleFiles` | 文件管理的单槽上传。拖到空白处、拖到目录、底栏「上传文件 / 上传文件夹」、右键「上传到此处」都进这里 |
| `FileTree.vue` `doUpload` | 文件树右键「上传到此处」、拖到节点、拖到空白处。同样单槽，卸载时 abort |
| `CenterTabContainer.vue` | 文件管理在 `KeepAlive :max="20"` 内，key 为 `` `file-manager-${sessionId}-${workspaceRoot ?? 'session'}` `` |
| `workspace-file-write.ts` `sendUpload` | 一个 XHR 提交整批；`signal` abort 时 `xhr.abort()` 并抛 `UploadCancelledError`；`settle` 只认第一次结束 |
| `workspace-file-write.ts` `withPrompts` | 3044 询问是否强制、3045 询问是否覆盖。用户拒绝时抛原错误，不弹失败 toast |
| `file.routes.ts` `readWorkspaceUpload` | 先把全部分片收成内存，再交给写服务 |
| `workspace-write.service.ts` `upload` | 收齐后按文件 `writeBytesAtomic`。写到一半连接已断，已写完的文件留下，未写的不写 |
| `create-app.ts` multipart | `fileSize = max(1024, file.maxSizeMb)` MB，`files: 500` |
| `desktop.md` 文件树 / 文件管理段 | 现文案是「进行中可在进度条上取消，中止尚未落盘的这一次传输」 |

工作区身份有两种，与现有写接口一致：有 `workspaceRoot` 时只传 `workspacePath`（工作区总览打开的文件管理）；否则传当前会话 `sessionId`（会话文件树和会话文件管理）。

## 4. 关键决策

| # | 决策 | 结论 |
|---|---|---|
| D1 | 新上传与进行中的关系 | 入队。禁止用新任务替换并 abort 旧任务 |
| D2 | 并发 | 同一工作区串行，一个进行中的 XHR。不同工作区各有一条队列，互不等待 |
| D3 | 队列放哪 | 组件外的模块级队列。面板只订阅。不用 Pinia：不需要进 devtools，也不跟登录用户以外的状态耦合 |
| D4 | 一批的粒度 | 一次拖拽或一次文件选择框 = 一个批次 = 一个现有 multipart 请求 |
| D5 | 失败是否继续 | 继续。失败批次留在列表里，后面的批次照常开始 |
| D6 | 取消粒度 | 按批次取消。进行中的中止 XHR；还在排队的直接移出，不发请求 |
| D7 | 确认框 | 3044 / 3045 仍属于当前批次。队列停在这一批上直到用户选完。拒绝视为跳过，不是传输失败 |
| D8 | 卸载 | 订阅者卸载不 abort。`auth.logout` 时中止全部队列 |
| D9 | 刷新 | 某批成功后，通知该工作区的订阅者刷新。进度回调不刷新 |
| D10 | 取消与落盘 | 维持服务端现状，不补事务回滚。客户端以 XHR 第一次结束为准：先收到成功响应就记成功，先 abort 就记取消 |

## 5. 详细设计

### 5.1 队列

新增 `desktop/src/composables/workspace-upload-queue.ts`。

队列键：

- 会话工作区：`session:{sessionId}`
- 总览目录：`ws:{workspaceRoot}`

批次字段：`id`、`scope`、`dir`（相对工作区的目标目录）、`items`、`label`（单文件用相对路径，多文件用「N 个文件」）、`status`、`percent`、`error`、`createdAt`。

`status`：`queued` | `uploading` | `succeeded` | `failed` | `skipped` | `cancelled`。

对外函数：

- `enqueueWorkspaceUpload(input) → id`
- `cancelUploadBatch(id)`
- `cancelWorkspaceUploads(scope)`：取消该工作区里 `queued` 与 `uploading` 的批次，不动已失败 / 已跳过
- `retryUploadBatch(id)`：仅 `failed` 可重试，插到当前进行中批次的后面、其余排队批次的前面
- `dismissUploadBatch(id)`：关掉一条已结束的记录
- `abortAllWorkspaceUploads()`：登出时调用
- `useWorkspaceUploadQueue(scope)`：返回该键下的批次列表、进行中的一条、排队数量。组件卸载只取消订阅

`items` 里的 `File` 只留在内存。成功、取消、跳过的批次在界面上短暂保留后自动收起（2 秒，与文件树今天成功后清进度条的节奏一致）。失败批次不自动收起。

### 5.2 调度

每个队列键最多一个运行中的循环。入队时如果循环没在跑，就启动它。

循环每次取队首的 `queued` 批次，标成 `uploading`，为这一批新建 `AbortController`，调用现有 `uploadWorkspace(..., signal)`。这一批结束（成功、失败、跳过、取消）后才取下一批。不允许把进行中批次的 controller 换成下一批的。

两个工作区的循环互不调用、互不等待。同一工作区的文件树和文件管理只是两个订阅者，不会各发一条循环。

### 5.3 取消、跳过、失败、重试

- 取消进行中：`controller.abort()`。结果是 `UploadCancelledError` 或 signal 已 aborted 时，状态记 `cancelled`，提示「已取消上传」。然后跑下一批。
- 取消排队中：从队列去掉，不发请求，不提示。
- 全部取消：对当前工作区执行上面两条。已失败、已跳过的行留着，用行上的关闭收起。
- 用户在 3045 上选择不覆盖，或在 3044 上不强制：状态记 `skipped`，文案分别是「目标已存在，未覆盖」「文件正在被 Agent 写入，已跳过」。不弹错误 toast，队列继续。这是把今天「进度条悄悄消失」说清楚，不改变「默认不覆盖、默认不抢 Agent 的写锁」。
- 网络错误、4xx/5xx、超限：状态记 `failed`，`error` 用服务端或 XHR 的文案。`withPrompts` 现有的错误 toast 保留。队列继续。
- 重试：把原批次的 `items` 再排到「当前批次之后」。重试期间若再次 3044/3045，仍走确认框。

### 5.4 确认框

确认框是模态的，进度条上的「取消」在它打开时点不到。用户通过确认框自己的按钮做决定：

- 覆盖 / 强制：`uploadWorkspace` 按今天的逻辑整包重传。重传前仍检查 signal，已取消则不再发。
- 拒绝：按 §5.3 记 `skipped`。

不调用全局 `ElMessageBox.close()`。上传确认打开时，用户无法同时开着删除确认；用 close 反而可能关掉无关对话框。

### 5.5 界面

文件管理底部现有的单行进度区改成队列条，仍放在状态栏上方：

- 有进行中的批次：一行显示 label、百分比、「取消」。目标目录不是当前所在目录时，label 后附相对目录，避免用户以为传进了眼前这个文件夹。
- 排队数量大于 0：同一行右侧显示「还有 N 项排队」和「全部取消」。
- 行可展开。展开后按时间列出该工作区的批次，每行有状态、label、目录，以及「取消」（排队或进行中）、「重试」（失败）、「关闭」（已结束）。按钮带可见文字。
- 没有任何批次时，这块不渲染，状态栏位置不变。

文件树宽度不够，不展开列表。有进行中的批次时保留今天的单行进度，文案改为队列里的 label 和百分比；有排队时加「还有 N 项」。取消按钮只取消进行中的那一批。完整列表以文件管理里的队列为准，两处数据相同。

只读目录（团队经验库、LOCAL、会话未就绪）的拦截留在入队之前，与今天 `ensureWritable` / `experienceLocked` / `canWrite` 相同。被拒绝的选择不进队列。

### 5.6 刷新与生命周期

一批变为 `succeeded` 时通知该 scope 的订阅者：

- 文件管理：若当前目录就是这批的 `dir`，或这批写进了当前目录的直接子路径，调用现有 `refresh()`。并继续 `emit('tree-refresh')`。
- 文件树：调用现有 `refresh()`。

刷新进行中又有下一批成功时，合并成一次尾随刷新，不为每个进度事件打列表接口。

订阅者卸载时只摘掉监听。`FileManagerPanel` 与 `FileTree` 删掉 `onUnmounted` 里的 `uploadController?.abort()`。

`desktop/src/stores/auth.ts` 的 `logout` 在清 token 之前调用 `abortAllWorkspaceUploads()`。之后请求会 401，继续传没有意义。切换会话不调用它：队列键是会话或目录，切回来应看到原进度。

页面刷新或进程退出时，浏览器会丢掉 XHR。不注册 `beforeunload` 提示。

### 5.7 入队前校验

入队前用 `getUploadConfig()` 做与服务端一致的预检，避免占着队列才被拒：

- 单文件大于 `max(1024, maxSizeMb)` MB：不入队，提示超限。这个上限与 `create-app.ts` 的 multipart `fileSize` 相同，而不是聊天附件用的裸 `maxSizeMb`。
- 一批超过 500 个文件：不入队，提示单次最多 500 个。
- `getUploadConfig()` 失败：不拦截，照常入队，由服务端拒绝。拒绝后的批次按失败留下，可重试。

空选择不入队。

### 5.8 服务端落盘边界

本方案不改写服务。实现和文案都按下面的事实：

- 进度还在涨、请求体未收齐：取消等于连接断开，`readWorkspaceUpload` 抛错，该批零个文件落盘。
- 请求体已收齐、写循环已开始：已写完的文件留下，未写的不写。客户端若先收到 `code === 0`，记成功并刷新；若 abort 先到达，记取消。不把「取消」说成「一定没有文件」。
- 桌面手册里「中止尚未落盘的这一次传输」改成与上面两句一致的说法，避免承诺事务回滚。

## 6. 改动范围

| 文件 | 改动 |
|---|---|
| `desktop/src/composables/workspace-upload-queue.ts` | 新增队列、调度、订阅 |
| `desktop/src/composables/workspace-upload-queue.test.ts` | 新增 |
| `desktop/src/components/file-browser/FileManagerPanel.vue` | 删除单槽控制器；入队；渲染队列条；按成功事件刷新 |
| `desktop/src/components/file-browser/FileTree.vue` | 同上，渲染单行摘要 |
| `desktop/src/stores/auth.ts` | `logout` 时 `abortAllWorkspaceUploads()` |
| `skills/mao-cli/reference/desktop.md` | 文件树与文件管理两段改成队列语义 |
| `changelog/unreleased/2026-12-09-workspace-upload-queue.md` | 前端一条：上传中再拖入文件改为排队，不再中止上一批 |

不改 `workspace-file-write.ts` 的请求实现。现有取消测试保持有效。

## 7. 测试

队列单测（不挂载组件，XHR 沿用 `workspace-file-write.test.ts` 的 FakeXHR）：

1. 第一批未完成时入队第二批：发出的 XHR 仍是一个，第一批的 `aborted` 为 false；第一批成功后才发送第二批。
2. 取消进行中：该 XHR abort，下一批随后发送。
3. 取消排队中：该批不产生 XHR，进行中的 XHR 不被 abort。
4. 第一批网络失败：状态为 `failed`，第二批仍发送。
5. 第一批返回 3045 且用户拒绝：状态为 `skipped`，不调用 `ElMessage.error`，第二批发送。
6. 重试把失败批次插到进行中批次之后，而不是队尾。
7. 两个 scope 同时入队：两个 XHR 可以同时存在。
8. 取消订阅不 abort。`abortAllWorkspaceUploads` 会 abort。
9. 超过 500 个文件或单文件超限：不产生 XHR。

组件侧用现有源码断言风格补一条：`FileManagerPanel.vue` 与 `FileTree.vue` 不再包含 `previous?.abort()`，也不在 `onUnmounted` 里 abort 上传控制器。

前端构建：`cd desktop && npm run build`。队列测试：`cd desktop && npx vitest run src/composables/workspace-upload-queue.test.ts`（落盘后看摘要，不截断）。

## 8. 实施顺序

1. 队列模块与单测，先不接界面。
2. 文件管理改接入队和队列条，删掉单槽 abort。
3. 文件树接入同一队列。
4. 登出中止、手册与 changelog 碎片。
5. 跑 §7 的测试和 desktop build。

不部署。桌面发版按现有 desktop 发布流程，本方案没有后端变更。

## 9. 评审补充（2026-12-09）

**评审结论：需求与主方案可行。** 现状确实是新上传会 abort 旧请求，`uploadWorkspace` 也已经具备 `AbortSignal`、进度回调和 3044/3045 提示原语；改成组件外串行队列、不改后端协议 / DB / 写盘方式的方向成立。以下几点正文未覆盖完整，实施时按本节收口；若本节与前文 D2、D8、§5.6 的表述不同，以本节为准。

### 9.1 队列键要按物理工作区归一，不能只按请求字段

`session:{sessionId}` 与 `ws:{workspaceRoot}` 是两种请求路由身份，不一定对应两个物理工作区。总览文件管理可以打开当前会话工作区：`CenterTabContainer.vue` 已有 `tab.workspaceRoot === props.workspace` 判断，桌面手册也说明此场景下改动会同步当前会话文件树。此时 FileTree 走 sessionId、FileManagerPanel 走 workspacePath；若队列键不同，FileTree 与总览 FileManager 仍会并发 XHR、叠加 3044/3045，D2 的“同一工作区串行”在这个入口会失效。

补充要求：

1. 调度键与请求目标分开保存：批次保留 `target: { sessionId?, workspacePath? }`，队列调度使用规范化后的物理工作区键（如 `ws:<root>`）；客户端无法确认物理 root 时再回落 `session:<id>`。
2. 主会话 FileTree 已有 `workspace` prop（CLOUD 下是服务端绝对路径），可作为归一来源；FileManagerPanel 会话模式可由 `CenterTabContainer` 把当前 `workspace` 作为“仅用于队列归一”的 root 传入，不能因此把现有 sessionId 请求改成 workspacePath 请求。总览模式继续使用 `workspaceRoot`。若边路 / 子会话的 workspace 归属不能由现有 props 证明，则保留 `session:<id>` 键，不要把主工作区路径误并到子会话目标。
3. 路径归一至少处理尾部斜杠、路径分隔符和 Windows 盘符大小写；symlink / realpath 别名客户端无法可靠识别，本轮不承诺，沿用现有 `workspaceRoot === workspace` 的同一后端规范路径前提。
4. 补队列单测：同一会话工作区从 FileTree 与总览 FileManager 入队时只有一个 active XHR；不同 root 仍分别排队。

### 9.2 登出和 401 强制下线都必须清空模块队列

`auth.logout()` 不是唯一的本地会话清理入口：axios 401 的 `forceRelogin()` 会直接调用 `clearLocalSession()`（`desktop/src/api/index.ts:24`）。若只在 `logout()` 里 abort，token 失效后队列循环仍可能继续发无 token 请求；失败记录和内存中的 `File` 对象还可能跨账号残留。这正是 `clearLocalSession()` 注释里反复处理的模块级状态残留问题。

补充要求：

- 在 `clearLocalSession()` 中动态 import 并调用 `resetAllWorkspaceUploadQueues()`：abort 当前 XHR、移除 queued 批次、清空所有终态记录、自动收起 timer 与订阅映射，并阻止旧循环再启动。放在清 token 前后均可，但要在跳登录页前；动态 import 用于避开 auth → queue → api → auth 的模块环。
- `logout()` 经 `finally clearLocalSession()` 自动覆盖，不必再维护第二份 abort。`abortAllWorkspaceUploads()` 可保留为“中止活动 / 排队任务”的语义，但跨账号清理要用 reset，不能只 abort 而留下 failed / skipped 记录和 `File` 对象。
- 补测试：`clearLocalSession()` / 401 路径下活动 XHR 被 abort、queued 不发送、reset 后无残留批次与文件引用。

### 9.3 跨工作区并行时，全局确认框仍可能叠加

D2 允许不同物理工作区并行上传，但 3044 / 3045 是异步全局弹窗。Element Plus 每次 `ElMessageBox.confirm` 都会新建实例，内部没有排队，`MessageBox.close()` 还会关闭全部实例。A 工作区的确认框打开时，B 工作区的上传响应仍可能返回并再弹一个框。§5.4 “用户无法同时开着删除确认”只覆盖用户主动点击，挡不住另一条上传循环的异步响应。

二选一收口：

- **推荐：保留跨 scope 传输并行，但把确认框显示全局串行。** 在 `workspace-file-write.ts` 给 `confirmForce` / `confirmOverwrite`（或 `withPrompts` 的 prompt 段）加模块级 promise 链，同一时刻只显示一个上传 / 写冲突框，后到响应等前一个框关闭。批次在获得显示权时若 signal 已 abort，则不再弹框，按 `UploadCancelledError` 结束；框已打开时不强行关闭，沿用“用户选择后、重传前检查 signal”的现有语义。XHR / sendUpload 协议不改，§6 增加该文件的提示串行化改动，并补两个上传同时收到 3045 时第二个 confirm 等待的测试。
- 或者把 D2 收紧为全局同时只允许一个上传 XHR：所有 scope 共用活动槽，per-scope 列表只用于展示。实现更简单，也能降低服务端整包 multipart 的内存压力，但不同工作区上传会互相等待。不能维持“跨 scope 并行”同时假设全局弹窗天然不会叠加。

### 9.4 进行中取消结算后刷新一次目标目录

§5.8 已说明请求体收齐后服务端可能已写完部分或全部文件，abort 不回滚。正文只规定成功刷新；若取消发生在写盘阶段，文件可能已经落盘，但界面不刷新，直到用户手动刷新。

补充要求：对“已经发出 XHR 的 uploading 批次”，abort 结算为 `cancelled` 后，也按该批次 `scope/dir` 触发一次合并刷新；FileManager / FileTree 复用成功刷新的目录匹配与尾随合并。排队中直接移除的批次不刷新；3044 / 3045 用户拒绝导致的 `skipped` 不强制刷新（该请求在写盘前校验阶段结束，通常无落盘）。手册仍按 §5.8 不承诺事务回滚。

### 9.5 订阅响应式与刷新去重

- `useWorkspaceUploadQueue(scope)` 的 scope 建议接收 `MaybeRefOrGetter<string>`；FileTree 切会话 / provider 变化时自动退订旧 scope、订阅新 scope，模块队列不随组件切换销毁。FileManagerPanel 已有 KeepAlive key 隔离，风险较低，但 composable 不应只支持静态字符串。
- 目录匹配先规范化 `.`、`/` 和尾部斜杠，按路径段比较，避免裸 `startsWith` 把 `foo` 与 `foobar` 误判。上传文件夹到当前目录时，`dir === currentDir` 的刷新已能显示新顶层目录；拖到已有子目录时父列表不展示子目录内容，可不刷新父级。
- FileTree 订阅同一队列成功事件后，FileManagerPanel 上传成功里的 `emit('tree-refresh')` 会经 TaskView → `FileTree.refresh()` 形成第二条刷新路径。保留队列事件作为 FileTree 刷新来源，或在父层按同一物理 scope 去重，避免一次成功同时打两套 list / restore。
