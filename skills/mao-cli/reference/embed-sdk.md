# Web Embed SDK（页面嵌入对话浮窗）

`sdk/embed`（包名 `@mao/chat-embed`）把 Mao 的 agent 对话做成**一个脚本文件**：内部 Web 系统引入后调一次 `MaoChat.init()`，页面右下角出现浮动入口，点开即可就当前页面内容与 agent 对话（流式输出、思考过程、工具执行状态、追问作答、手动停止；输入框可直接粘贴剪切板里的图片或文件）。浮窗不展示引擎内部的 LLM 等待阶段（如 `response_headers`），上游真正重试时仍会提示。

产物随桌面前端部署，路径为 `{站点}/embed/mao-chat.js`（另有版本锁定副本 `mao-chat.v{version}.js`）。将下列示例中的 `mao.example.com` 换成你的 Mao 站点。会话为 **CLOUD 模式**，无工具审批环节。站点占位约定见 [config.md](config.md#站点域名)。

## 接入

```html
<script src="https://mao.example.com/embed/mao-chat.js"></script>
<script>
  const chat = MaoChat.init({
    serverUrl: 'https://mao.example.com',
    agentId: 1,
    getToken: () => fetch('/your-backend/embed-token').then(r => r.json()).then(d => d.accessToken),
    context: () => ({ page: location.pathname, orderId: window.__orderId }),
    position: 'right',              // 可选：'right' | 'left'
    theme: { primary: '#0066cc', mode: 'auto' }, // 可选：主色 + 明暗模式；mode: 'light' | 'dark' | 'auto'，缺省 auto 跟随系统
    launcher: { visible: true },    // 可选：false 时隐藏自带按钮，用 chat.open() 打开
    onEvent: (e) => console.log(e), // 可选：phase / error / unread
  });
</script>
```

实例方法：`open()` / `close()` / `toggle()` / `newSession()` / `setContext(ctx)` / `setThemeMode(mode)` / `destroy()`（`setThemeMode` 仅当前实例有效、不持久化，重新 `init()` 仍按 `options.theme.mode`）；页面相关：`inspectPage()` / `capturePageScreenshot({ maskSensitive?, reason? })`（读，始终可用）、`executePageAction(action, snapshotId?)` / `getPageAuthorization()` / `setPageAuthorization(level)`（写侧，`page.enabled` 关闭时分别为 `page_operation_disabled` / 固定 `per_action` / 空操作）。重复 `init()` 会先销毁旧实例（单实例约束）。

## 管理后台浮窗助手（内置宿主）

Mao 自己的管理后台是 Embed SDK 的第一个「自家宿主」：`admin/index.html` 以与外部宿主完全一致的形态引入产物 `<script src="/embed/mao-chat.js">`，由 `admin/src/composables/useEmbedChat.ts` 统一初始化，管理员登录后右下角即出现浮窗入口。接入要点（与外部宿主的差异）：

- **鉴权**：走 SDK `getToken` 模式，回调读 admin 登录态（`localStorage.token`），不引入公司 SSO 换票；admin axios 拦截器 refresh 写回新 token 后，SDK 下一次请求自然拿到。
- **Agent 配置**：`embed.agentId` 系统配置（管理后台「系统设置 → 登录认证 → 集成配置」内选择，V156 迁移），留空回落系统默认 Agent。读取接口 `GET /v1/embed/admin-config` 仅要求登录、不要求 `settings:read`（浮窗全员可用）；配置无效 / Agent 停用 / 无默认 Agent 时返回空，前端不初始化浮窗，接口不报错。
- **页面上下文**：只采集路由结构性信息（`route.name` / `path` / `params` / `query` + `document.title`，见 `admin/src/utils/embedContext.ts`），**禁止采集表格数据行与表单值**；Agent 需要页面内容时用读类 `page_*` 工具（`page_inspect` / `page_observe` / `page_screenshot`）自行获取——读类工具不受 `page.enabled` 开关控制，始终可用。
- **页面操作**：写/操作类工具 SDK 缺省关闭，admin 作为自家宿主在初始化时显式传 `page: { enabled: true }` 开启；授权 `per_action`（每个写操作前在浮窗确认），`full` 完全授权只能由用户在浮窗内显式授予。
- **登出联动**：登出 / token 失效 / Layout 卸载时销毁 SDK 实例，入口与 Shadow DOM host 一并移除。
- **部署顺序**：产物由 desktop 部署提供，**必须先部署 desktop 再部署 admin**；反序则浮窗不出现（控制台 warn，不影响后台其他功能），补齐 desktop 后刷新恢复。主题锁定（`theme: { mode: 'light' }`）在 admin 侧，需随 admin 一起部署；推荐先（或同批）部署 admin，避免 desktop 先上、旧 admin 尚未传 `mode` 的窗口内，系统暗色环境下浮窗短暂跟随变暗。
- **本地开发**：admin dev（:5200）需同时运行 desktop dev server（:5201）——`admin/vite.config.ts` 已把 `/embed` 代理到 :5201，`/api` 代理开了 `ws: true`（SDK 的 WS 走同源升级）。
- **已知限制**：浮窗 z-index 极高会覆盖 `el-dialog` / `el-drawer`（默认收起不遮挡）；admin 无暗色主题，初始化显式传 `theme: { mode: 'light' }` 锁定浅色（不跟随 admin 也不跟随系统）；切换 `embed.agentId` 后浮窗历史不再显示旧 Agent 的会话（SDK 历史按 agentId 过滤，会话本身在「会话管理」可见）。

设计文档：仓库 `docs/plan/2026-10/2026-10-16-admin-embed-chat-technical-design.md`。

## 页面操作 Agent

在对话中直接要求 Agent 查看或操作当前页面（如「帮我把收货地址填成……」）。业务方仍然只需 `MaoChat.init()`，不需要为按钮/表单增加标记，也不需要提供 selector 或回调。Agent 通过后端 `page_*` 工具请求、由 SDK 在用户浏览器本地执行并回传结果。

- **读 / 写分离（0.0.486 起）**：`page_*` 工具分两类，`page.enabled` **只控制写/操作类**，读类始终提供：
  - **读（始终提供，不受开关控制）**：`page_inspect`（可见交互元素快照，含已打开的下拉建议）、`page_observe`（按快照读元素状态）、`page_screenshot`（当前视口截图）、`page_wait`（等待渲染稳定）。
  - **写/操作（受 `page.enabled` 控制，缺省 `false`）**：`page_scroll`、`page_focus`、`page_fill`、`page_select`、`page_check` / `page_uncheck`、`page_click`、`page_keyboard`、`page_actions`（有序批量）。

  ```js
  const chat = MaoChat.init({
    serverUrl: 'https://mao.example.com',
    agentId: 1,
    getToken: () => fetch('/your-backend/embed-token').then(r => r.json()).then(d => d.accessToken),
    page: {
      enabled: true,                  // 只控写/操作类；缺省 false。读类工具不受它影响，始终可用
      initialLevel: 'per_action',     // 可选：默认每次确认；宿主不得借此静默授予高权限
      screenshotRenderer: myRenderer, // 可选：自定义截图渲染器，缺省用内置视口渲染器
    },
  });
  ```

- **写/操作总开关**：`page.enabled` **缺省 `false`**（0.0.486 起由缺省开启改为默认关闭，防止宿主一行 `init` 就默认拿到操作页面的能力）；只有显式传 `true` 才开启，传 `false`、不传 `page`、只传 `page` 其他字段（如 `initialLevel`）均为关闭。关闭时：写类工具对 Agent 不可见（后端按连接级声明过滤，模型侧表现为「没有页面操作能力」），SDK 侧写请求直接以 `page_operation_disabled` 失败（双保险，覆盖新旧版本交错）；`executePageAction()` 同样返回 `page_operation_disabled`；截图强制遮罩敏感区域（不弹确认卡）；浮窗不展示授权下拉、确认卡片、动作日志与目标高亮；`getPageAuthorization()` 固定 `per_action`，`setPageAuthorization()` 为空操作。与 `initialLevel` 并传时后者被忽略（关闭态无授权语义）。声明随 WS 连接发送，重连自动重发。**存量宿主**若依赖 0.0.486 之前的缺省开启行为，需在初始化时补 `page: { enabled: true }`。
- **读能力的固定代价**：读类工具需要页面快照，SDK 因此**始终创建页面引擎**——构造时即 patch 宿主页面 `history.pushState` 并挂 `popstate`/`hashchange`/`beforeunload` 监听（非破坏性，仅用于感知 SPA 导航使快照失效）。这是「读始终提供」的固有成本；没有「连读也全关」的开关，如后续安全场景需要再评估。
- **元素引用**：只使用快照作用域内的 opaque `elementId`；不向 Agent 暴露 selector、XPath、outerHTML 或任意脚本。页面导航、SPA 路由或 DOM 重建后旧引用立即失效，Agent 必须重新 `page_inspect`。
- **自定义下拉**：Vue Element / Ant Design 等远程搜索框不是原生 `<select>`。`page_fill` 对 combobox 默认保持焦点并短暂等待建议（可用 `blur: true` 强制失焦）；出现选项后重新 `page_inspect`，再 `page_click` 对应 option。`page_select` 只操作原生 `select`。点中 option 后以 `observation.selected === true`（或重新 inspect 出现选中标签）为准；`multiple`/`allow-create` 下 fill 成功只代表过滤文本已写入，不代表 v-model 已绑定。
- **授权**：仅写/操作类走授权，读类工具不需要任何授权。默认 `per_action`（每个写操作前在浮窗确认）；用户可在输入框底部工具栏的授权下拉中切换 `task`（本次任务内有效，任务结束/切换会话/刷新后失效）或 `full`（按 Mao 用户身份、站点 Origin、Agent 持久化到 localStorage，可随时撤销）。授权键按 `serverUrl`、Origin、身份、agentId 和授权版本隔离，不保存 Token。宿主 `page.initialLevel` 与实例方法 `setPageAuthorization()` 只接受 `per_action`/`task`，传 `full` 会被降级；**完全授权只能由用户在浮窗内显式点击授予**，避免宿主一行代码替用户提权。
- **敏感数据**：快照中密码/验证码/银行卡等字段值始终脱敏（与授权级别无关）；截图默认遮罩敏感区域，`per_action` 下发送未遮罩原图会先请求确认，`full` 在授权范围内允许未遮罩；写能力关闭时截图强制遮罩、不走确认流。
- **反馈与停止**：待确认动作（含高风险提示）以卡片出现在输入框上方，并高亮目标元素；用户点输入框停止按钮会终止整个任务（含页面操作），SDK 会取消等待中的确认并让后续动作失败。任务进行中会在输入框上方列出最近的页面动作（如「点击『保存』」），绿点成功、红点失败。
- **截图**：只截当前视口，永远排除 SDK 浮窗；内置渲染器把 DOM 编成良好 XML 再放入 SVG foreignObject 光栅化，并剥掉跨域图片/背景以免 canvas 被污染。跨域图片会缺失；若仍无法导出则回退为 DOM 色块+文字。截图随工具卡默认折叠，展开后显示小缩略图，点击可看大图。不要指望用 Markdown `![](attachment://…)` 在回复里再贴一次。需要更完整像素时可传自定义 `screenshotRenderer`。
- **角色定义**：管理后台只需为 Embed Agent 填写身份、业务目标与文风。页面上下文协议、可见范围、page 工具纪律、截图展示与安全边界由引擎在持有 `page_*` 工具的会话上自动注入（写能力关闭时注入只读变体，明确告知不能操作页面），不必每个 Agent 复制一份；旧提示词里的重复段可删掉。

### 明确不支持（会返回可解释错误，不尝试绕过浏览器边界）

- 跨域 iframe、闭合 Shadow DOM 内的元素；
- 文件选择器/上传、下载确认、新标签页与其他标签页、浏览器地址栏；
- 验证码/人机验证、浏览器权限弹窗、系统窗口；
- 任意 JavaScript 执行、坐标点击/拖拽、绕过同源策略/CSP/真实用户手势限制；
- 截图整页拼接（仅当前视口）、SDK 自身 Shadow DOM 的读取与操作。

`page_select` 对 `multiple` 多选只按单值选中一个选项（会替换原有选择），不支持一次选中多个值。Vue/React 组件库下拉请用「填写 → 再 inspect → 点击选项」，不要调用 `page_select`。

同源 iframe 内元素可被扫描到，但受浏览器跨 realm 限制，iframe 内元素的部分动作（`fill`/`focus`/`select` 等类型判定）可能不可用；需要稳定操作时请优先选择主文档元素。

## 公司 SSO 接入

公司后台已有前端可读取的 SSO Token 时，使用以下模式替代 `getToken`，不改公司后台后端或现有登录流程：

```js
const chat = MaoChat.init({
  serverUrl: 'https://mao.company.example',
  agentId: 1,
  auth: {
    type: 'company-sso',
    checkUrl: 'https://sso.example.com/auth/checkToken',
    // 必须每次读取最新凭证；companyLogin 是示意，替换为宿主真实 API。
    getSsoToken: async () => companyLogin.getCurrentToken(),
  },
  context: () => ({ page: location.pathname }),
});
```

`auth` 和 `getToken` 必须二选一，不自动探测 Token 类型，也不在 SSO 失败后降级为普通登录。SDK 通过 HTTPS Header 把 SSO Token 交给 `/api/v1/auth/sso/exchange`，由 Mao 调用公司官方 checkToken；普通 REST/WS 只使用换得的 Mao Token。换票成功后，服务端按用户 AES-GCM 加密覆盖保存这次提交的 company-sso token。该用户之后的 CLOUD Agent 任务会把它注入环境变量 `COMPANY_SSO_TOKEN`（见下方「任务里的公司 SSO Token」）。

### 部署与身份要求

1. 在管理后台「系统设置 → 集成配置 → 公司 SSO」启用并登记宿主 Origin（精确 HTTP/HTTPS Origin，含 localhost、IP，子域模式仅 `https://*.example.com`，或 `*` 全来源）、校验域名白名单；保存后新换票即时生效，不使用 `SSO_*` 环境变量，详见 [配置参考](config.md#公司-ssoweb-embed-sdk)。全站启用 ECP 飞书登录不影响 Embed SDK 换票。另按部署要求配置 TLS 终止代理的受信 IP。域名白名单支持完整域名或上级域名，每项覆盖自身及所有子域，信任范围由配置人员判定。
2. `auth.checkUrl` 必填，由业务系统指定 HTTPS 校验地址（不带用户名密码、片段或已有 `token` 查询参数），服务端校验域名后调用，禁止重定向。地址可以不同，但仍须采用公司 checkToken 协议：GET query `token`；成功响应须 `code=0`、`success=true`、`data.illegal=false`，可信 claims 提供 `id`、`email`、`realName`、`exp`。所有地址共用同一员工身份体系。可选的 `claims.avatar` 只在首次自动建号时写入用户头像；缺失、为空或不是合法头像地址（http(s) 或 `/` 开头、无空白、≤512 字符）时忽略，不影响换票，已有账号的头像永不被覆盖。
3. **可信邮箱**是唯一身份键（精确匹配、区分大小写）。测试/生产等环境的公司用户 `claims.id` 可以不同，同一邮箱视为同一人。首次登录按邮箱唯一匹配已有启用账号（含管理员），否则创建普通用户；该邮箱已有 `company_sso` 绑定则直接复用。禁用/删除账号、同一邮箱对应多个 Mao 用户时拒绝自动关联。SSO 不授予、不撤销管理员角色。
4. 绑定按邮箱保存，不覆盖原角色、密码或飞书绑定。换票凭证与该用户普通 Mao 登录等权，没有 SDK 专用 Agent/接口范围。公司侧更换邮箱即视为新身份。
5. 公司 SSO 示例没有明确停用/撤销错误契约，未识别的失败按服务异常拒绝换票；上线前必须联调失效和停用场景，不能仅凭成功样例宣称撤销完整生效。

### 连续使用与失败处理

- SDK 在临期前自动取宿主最新 SSO Token 换票，在同一 WS 上更新认证；不每 5 分钟退出，不中断正常流式对话。
- Mao access 默认最多 30 分钟，且不超过 SSO 剩余有效期。没有独立 refresh token；宿主回调必须能持续提供当前凭证，SDK 不替代公司登录 SDK 刷新 SSO。
- 暂时不可用或限流时保留仍有效的 Mao Token，进行有界重试；到期不能继续新访问。明确失效、账号拒绝和身份冲突显示不同错误。
- 页面休眠可能错过轮换，恢复后重新认证并恢复订阅；认证失效不取消已经受理的后台任务。
- 用户变化清理旧账号内容并切换本地缓存空间；不在一条已认证 WS 上直接改 userId。
- SDK 新增 `onEvent` 的 `auth` 事件：`authenticated`、`login_required`、`service_unavailable`、`account_forbidden`、`identity_conflict`、`configuration_error`；事件仅含状态、脱敏文案和已知用户 ID，不包含凭证。
- 公司退出不等于所有 Mao Token 立即撤销：已签发 access 最晚到期失效；已保存的 company-sso token 在其 `claims.exp` 之前仍会被注入，到期后不再注入。现有 shell/终端凭证保持独立生命周期，本期不提供全局注销和任务取消。
- SDK 不把 Token 写入 localStorage、BroadcastChannel、URL 或页面上下文。服务端只在换票成功后加密落库，不写日志、不回传给普通 REST/WS。上游 SSO 协议要求 query Token，SSO 网关必须脱敏其访问日志。

### 任务里的公司 SSO Token

每次换票成功都会覆盖该用户上一张 company-sso token（加密存 `user_company_sso_token`，过期时间取 checkToken 的 `claims.exp`）。之后这个用户执行 CLOUD Agent 任务时：

- Agent Shell 在每条命令前注入 `COMPANY_SSO_TOKEN`。再次换票后，下一条命令就是新值；票过期、解密失败或该用户从未换票成功时会 `unset`，不把上一张过期票留在会话里。查询失败时保留会话里已有的值。
- 容器模式随会话 envelope 下发，容器内 Shell 与 MCP stdio 子进程同样能读到。MCP 进程要等重新连接才换新票。
- 云端交互终端只在创建时注入。换票之后已打开的终端不会自动更新，需要重开。
- LOCAL（Electron / mao-agent 本机执行）和信号哨兵脚本不注入。页面工具也不能替 Agent 去调宿主的 `getSsoToken()`。
- 这是平台保留变量，用户 / 工作区 / 系统三层环境变量都不能覆盖。生效视图里只显示键名，不回显值。

Agent 在 Shell 里可以直接用 `$COMPANY_SSO_TOKEN` 调用宿主业务接口。不要把这张票写进 `context()` 或页面可见内容。

## 关键行为

| 主题 | 行为 |
|------|------|
| 会话 | 按 Mao 服务地址、用户身份与 Agent 隔离本地会话记录；会话被删除或不归属当前用户时清记录并新建，Token 不落盘 |
| 历史列表 | 标题栏「历史」入口展开当前 Agent 的会话列表（仅 SDK 浮窗创建、`source=embed` 的会话，最近活跃在前，20 条/页触底自动翻页），点击切换继续对话；切换不中断进行中任务，切回靠重拉历史 + 快照对账还原；流式输出中「新对话」与切换均可用。宿主可用实例方法 `toggleHistory()` 控制开合。升级前创建的常驻会话首次打开浮窗时自动补标来源并入列 |
| 多页签 | 按服务地址、用户身份与 Agent 隔离的 BroadcastChannel 协调，同身份同时初始化避免重复建会话，不广播 Token |
| 上下文 | `context()` 结果连同 `url` / `title` 一起做变更检测，变化才拼入下一条消息；拼装后的**总前缀**上限 8KB，超限截断并附提示。上下文块只进 LLM 上下文，气泡（含刷新后重拉的历史）只显示用户真正输入的文本 |
| 选中引用 | 宿主页面上选中文本自动成为输入区「讨论」chip；浮窗内部（Shadow DOM）的选中不采集；关闭 chip 后该段文本不再携带（重新选中可恢复）。发出后用户气泡同样回显这段引用（刷新历史可还原），页面上下文 JSON 仍只进 LLM、不上屏；同一段文本不会被连续两条消息重复携带 |
| 连接 | 懒连接（首次展开浮窗才连）；首帧 `auth`、5s 心跳、30s 静默判定、1s→30s 指数退避重连；重连后自动恢复订阅并重拉历史与本地未落库消息合并对账；断线期间仍可输入，发送时自动重连补发。连接状态只在标题栏用指示灯和「在线 / 连接中…」轻量提示，输入区不再另出断连横幅 |
| 输入 | Agent 输出过程中不禁用输入框，可先写下一条；本轮结束前不会发出（无消息队列，避免被服务端拒绝丢掉草稿）；空内容时显示停止 |
| 附件 | 输入框支持直接粘贴剪切板里的图片或文件（无上传按钮）：粘贴后在输入框上方显示缩略图/文件 chip，可逐个移除，最多 10 个，超过后台配置 `file.maxSizeMb` 的文件当场提示并忽略。发送时图片上传到 Mao 服务并以多模态图片随消息发出，其他文件上传到会话 runtime 临时目录、以 `@{绝对路径}@` 引用写进正文；单个失败只提示失败文件名，成功的附件照常发出，全部失败且无正文时不发送，避免「只发出去文字」。气泡内图片显示缩略图、文件显示文件名 chip，刷新后从历史一并还原 |
| Agent 发送媒体 | Agent 用 `send_image` / `send_file` 发图或文件时，画在该轮回复下方（图片缩略图点开新标签看大图、文件显示文件名与大小，新标签打开下载）。会话工作区内的文件与 uploads 里本人已上传的文件只记引用（活引用，随本次发布上线），渲染期实时取数并附带当前登录令牌（令牌不写入消息内容、不落盘），文件在会话工作区里被改动后展示的就是最新内容；超过单文件大小上限、空文件、图片格式不支持等场景按原副本路径回退。嵌入会话属主即访问者，取数口径与工作区下载接口同一套严格路径解析。分享页降级为占位（嵌入浮窗不受影响） |
| 发送 | 帧写入 socket 后仍需等服务端 `user_message_saved` 落库确认；发送失败与服务端拒绝会回滚气泡并复原上下文与引用；60s 未回执只提示「发送未确认」而不删除消息（可能已在执行），服务端一旦有产出或回执迟到，提示自动撤下 |
| 执行过程 | 与客户端对话页同构（0.0.493 起）：执行中轮次平铺——思考行（「思考完成」/流式「思考中…」转圈 + 头部滚动预览最新片段，可展开原文）→ 中间文本 → 工具组行 → 流式正文 → 等待三点；工具组单调用渲染一张带图标卡，多调用折叠为「N次执行命令」中文汇总组头（组头带执行耗时与转圈）。工具行头显示后端一句话摘要（缺省回退「中文名 · 入参摘要」，如「执行命令 · npm test」），右侧为秒表（执行中满 1s 起）/转圈/成功√/失败×/「结果未记录」。展开工具卡优先富视图——shell 终端块（$ 命令 + 输出 + exit 徽标）、edit_file 行级 diff（± 着色 + 上下文折叠）、read_file/write_file 行号内容、glob/grep 命中列表、web_search 结果卡片、open_web_page 正文——底栏给结果摘要与「查看原始输入输出」开关；无富视图的工具回退输入/输出 JSON 块；超 4000 字符的输出折叠可展开；页面截图缩略图点击看大图。后续流事件不重置用户的展开选择；工具正在执行时不叠一层 loading；模型流中断自动重试时保留已完成工具轮次，只丢掉本次未完成的生成 |
| 轮次折叠 | 一轮执行完成（进入终态）后，执行过程自动折叠为「已执行 N 个步骤，任务耗时 X」胶囊（步骤数按 LLM 轮次计，耗时从用户消息发出到本轮最后一条消息结束）；最终回复在胶囊下方常显，点击胶囊展开全过程、再点收起。展开状态跨重渲染保持 |
| 历史展示 | 按轮次折叠还原：用户消息后多条 assistant 轮次合并为一轮折叠条（与实时完成后的形态一致）；耗时取 REST 消息时间戳。单条历史消息仅保存聚合思考与正文，无法还原其中的 delta 交错，按思考→正文→工具组展示；工具有结果即渲染（历史结果 JSON 同样走富视图），不推断历史成功/失败，缺失结果显示「结果未记录」，不冒充执行中；无工具的纯问答轮不产生折叠条，思考行与正文平铺 |
| 样式隔离 | 全部渲染在 Shadow DOM 内，`all: initial` 重置继承；宿主的 `!important` 全局样式不侵入 |
| 入口定位 | 鼠标/触摸直接拖动，移动超过 6px 才视为拖动，松手吸附最近的左右边缘，不误触打开。站点 localStorage 的 `mao_embed_launcher_position` 仅记录边缘和相对高度，刷新恢复、窗口及可视视口变化时自动修正；存储不可用时只保留当次位置。未调整遵循 `position`，浮窗选择上下较宽裕一侧展开；`launcher.visible: false` 不应用拖动定位。清除该 key 后重新初始化可恢复配置默认位置 |
| 入口标识 | 页面加载即预取 Agent 详情（与首次打开共用同一请求，打开后不重复拉取）：浮窗标题与入口朗读使用管理后台配置的 Agent 名称（未配置时为「Mao 助手」）；已配置头像时入口在打开前就展示该头像、并与浮窗标题同源，上传路径按 `serverUrl` 解析；未配置时使用 Mao 品牌图标（深色圆盘 + 金色羽毛，`sdk/embed/src/assets/launcher-icon.png`，由 `desktop/public/embed/sdk_icon_256.png` 修剪周边空白与投影后作为位图内联进产物，不产生额外请求）。图标解析完成前入口按钮暂不渲染（不会先出现品牌图标再换头像）；成功结果（头像 + 名称）按 Mao 服务地址与 Agent 缓存到站点 localStorage，后续页面加载首屏直接展示、不等网络；超时 1.2 秒按无头像兜底、拿到结果后仍会更新。预取失败静默回退品牌图标、不写错误横幅，首次打开仍会重试；`launcher.visible: false` 不预取。公司 SSO 模式下预取会在页面加载时触发换票（不打开浮窗的页面同样会换票并按既有 TTL 续期），WS 连接仍为懒连接（首次展开才建立）。入口按钮 42px（窄屏 39px），图标满铺按钮随之同比缩小；保留运行环、未读红点、键盘聚焦与状态朗读 |
| 推荐问题 | Agent 详情含 `suggestedQuestions` 时，新会话空白态在提示文案下方竖排展示（最多 5 条、按后台排序）；点击填入输入框并聚焦，由用户确认后手动发送，不自动发出。发送首条消息后隐藏，「新对话」后重新出现；未配置或拉取失败时不渲染该区块，与未上线该功能时一致 |
| 视觉与主题 | 设计语言对齐 Mao 桌面端：默认主色 `#0066cc`、发丝描边、分层阴影、8/10/14/16px 圆角阶梯。`theme.primary` 只需给一个色值（`#rgb`/`#rrggbb`/`rgb()`/颜色关键字均可），hover 色 / 浅底色 / 聚焦环由 `color-mix` 自动派生（老浏览器落回静态默认值）；传白色、浅黄等高亮度主色时会按 WCAG 亮度自动换成深色文字并补描边，文字不会消失；动效在 `prefers-reduced-motion: reduce` 下自动关闭。`theme.mode` 支持 `light`（固定浅色）/ `dark`（固定暗色）/ `auto`（跟随系统 `prefers-color-scheme` 并实时切换，**缺省**）：未传 `theme.mode` 的宿主在系统暗色下浮窗会变暗，需固定浅色请显式传 `mode: 'light'`；运行时可用 `chat.setThemeMode(mode)` 切换（仅当前实例、不持久化）。暗色档对齐 Mao 桌面端暗色令牌（画布 `#1c1c1e` / 面板 `#26262a`），暗色下 `theme.primary` 的文字/描边派生按暗底重算（默认 `#0066cc` 的 ink 提亮为 `#5296dc`），正文对比度 ≥ 4.5:1；`auto` 只跟随系统，不监听宿主 DOM 主题（宿主自切主题请调 `setThemeMode`） |
| 移动端 | 浮窗高度按 `100dvh` 计算（手机地址栏不顶出底部）；窄屏（≤480px）下选项放大到触控推荐尺寸，布局与字号不变；浮窗入口按钮随桌面端同比缩小为 39px |
| 全局污染 | 只挂 `window.MaoChat` 与 `window.__maoChatInstance` |
| 桌面端可见 | SDK 建的会话在 desktop 会话列表可见、可继续；双端同时发送时另一端收到"该任务仍在运行"提示 |

## 安全边界（接入前必读）

均为当前既定设计，不是缺陷，但接入方必须知情：

1. **WS 握手不校验 origin**：`/api/ws/stream` 的身份依赖连接后 `auth`，SSO 来源连接增加在线更新及到期关闭。普通 REST 保持原 CORS 策略，SSO 换票按后台 Origin 规则匹配，`*` 表示不限制网页来源；Origin 不是身份凭证。
2. **没有 SDK 专用 Agent 权限范围**：持有 Token 的用户沿用 Mao 现有授权，不能靠 `agentId` 保密充当访问控制。
3. **普通登录 access 默认 24 小时有效**：`getToken` 模式应提供更短期凭证；公司 SSO 模式由 Mao 按 SSO 有效期上界签发短期 access，不要求各后台自行签发。
4. `context()` 里的业务数据会随消息发到 LLM，**不要放敏感信息**。

## 宿主侧要求

- **CSP**：放行 Mao 域名的 `connect-src`（`https:` 与 `wss:`）、`script-src` 及 `img-src`（Agent 头像、粘贴附件的图片缩略图；页面截图还需 `data:` 与 `blob:`）。
- **跨源**：REST 请求带 `Authorization` 会触发预检。后端 CORS 不设静态 `allowedHeaders`，预检反射 `Access-Control-Request-Headers`（含 `Authorization` 以及宿主 APM 注入的 `sw8` 等自定义头）。不要改回 `*`（对 `Authorization` 无效）或静态白名单。生产 Nginx 的 `/api/` 是纯反代、不注入 CORS 头。

## 常见问题

| 现象 | 排查 |
|------|------|
| 浮窗不出现 | 控制台看 `MaoChat.init` 是否抛错（`serverUrl` / `agentId` 必填，`getToken` 与 `auth` 必须二选一）；确认脚本已加载 |
| 宿主是暗色但浮窗仍是白的 | 检查是否传了 `theme: { mode: 'light' }`（会固定浅色）；要跟随系统请用缺省的 `auto` 或 `mode: 'dark'`，并确认加载的是新版产物（旧版不识别 `theme.mode`，升级后刷新即可） |
| 宿主是浅色但浮窗跟着系统变暗 | `theme.mode` 缺省 `auto` 跟随系统；宿主自切明暗时请显式传 `mode: 'light'`/`'dark'`，或在切主题时调 `chat.setThemeMode(mode)` |
| 标题栏一直是「连接中…」、指示灯不亮 | 尚未鉴权成功：检查 `getToken()` 是否返回有效 token、CSP 是否放行 `wss:`（此状态下仍可输入，发送会先重连） |
| 横幅"登录凭据已失效" | 服务端以 `close(1003)` 拒绝了 token；重新鉴权成功后横幅会自动消失 |
| 横幅"无法连接到助手服务" | WS 连不上（域名 / 证书 / CSP / 网络）；原始错误可从 `onEvent` 的 `error` 事件取到 |
| 跨源请求被浏览器拒绝 | 确认后端版本 ≥ 0.0.111（CORS 预检反射请求头，覆盖 `Authorization` 与宿主 APM 的 `sw8` 等）；生产 Nginx 不要另行覆盖 CORS 头 |
| 粘贴附件后发送提示「附件上传失败」 | 单个文件失败只影响该附件。确认宿主 CSP 放行 Mao 域名 `connect-src`（multipart POST 带预检）；文件超过后台「系统设置 → 集成配置 → 上传配置」的 `file.maxSizeMb` 会在输入区就被拦下，不会进入待发列表 |
| 粘贴图片后模型回「当前模型不支持图片输入」 | 该 Agent 配置的模型不支持视觉输入，换支持视觉的模型或在管理后台调整该 Agent 的模型 |
| 换票 503 | Mao 调用 checkToken 未通过：看日志 `detail`。`oversized:<n>` 表示响应超过 1MB；公司 claims 超过 64KB 属正常，需 0.0.111 含 1MB 上限的后端 |
| 截图失败 `screenshot_render_failed` | 内置渲染器把 DOM 编成 SVG 再光栅化。未闭合的 `<br>`/`<input>`、HTML 实体、图标 `xlink:href` 等非法 XML 会让图片加载失败。0.0.113 起改为 XML 序列化；若仍失败，检查宿主 CSP 的 `img-src` 是否放行 `data:` 与 `blob:` |
| 截图失败 `toBlob` / Tainted canvas | 页面含跨域图片或背景图时，画进 canvas 后浏览器禁止导出。0.0.113 起会剥掉外部资源；仍失败则回退为 DOM 绘制（图片可能缺失，文字和布局仍可用） |

## 开发与发布

```bash
cd sdk/embed && npm install
npm run dev     # demo 宿主页（vite :5300）
npm test        # vitest（happy-dom）
npm run build   # vue-tsc + vite lib 构建
npm run size    # size-limit，gzip 预算 200KB
```

产物接线：SDK 产物**入 git**，`desktop build` 与部署都只消费已提交产物，不再重复构建 `sdk/embed`。工作流：

```bash
cd sdk/embed
npm run build                       # 源码改完后在本地构建一次
# 产物需手动复制进 desktop/public/embed/ 并提交：
#   desktop/public/embed/mao-chat.js          （latest 副本）
#   desktop/public/embed/mao-chat.v{version}.js（版本锁定副本）
```

`desktop/package.json` 的 `prebuild` 跑 `desktop/scripts/sync-embed-sdk.cjs`，只把 `desktop/public/embed/` 里的产物同步进 `desktop/dist/embed/`（源缺失时回退 `sdk/embed/dist/`，两者都没有则报错退出），随 `scripts/deploy-desktop.sh` 上线。CI 的 `embed-sdk` job 会重新构建 SDK 并比对 sha256，**改了 SDK 源码却漏提交产物会在 CI 挂掉**，所以提交前务必确认 `desktop/public/embed/*.js` 已更新。

浏览器兼容：SDK 产物目标为 Chromium 61（`sdk/embed/vite.config.ts` 的 `build.target: 'chrome61'`），适用旧内网电脑上的 Chromium 61–63。`marked` 的 `\p{...}` Unicode 属性转义正则在构建期改写；`src/compat.ts` 为 `Array.prototype.at` / `Object.hasOwn` / `Promise.prototype.finally` 提供缺失兜底；`crypto.randomUUID`（`core/random-id.ts`）在旧内核用 `getRandomValues` 生成 UUID，缺少 `AbortController` 时降级为不中断请求。旧内核下浮窗交互可用，flex `gap` 与 `color-mix()` 派生的视觉细节会降级；宿主页面仍建议使用现代浏览器。

上线验证与独立 MySQL 测试见仓库 [company-sso-validation.md](../../../docs/guides/company-sso-validation.md)，默认跳过的数据库测试不能算通过。

设计文档：仓库 `docs/plan/2026-09/2026-09-04-embed-sdk-technical-design.md`；评审记录：`docs/plan/2026-09/2026-09-04-embed-sdk-review.md`。
