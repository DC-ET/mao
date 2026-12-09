# 新建会话「工作区选择」重构设计（项目选择器）

- 状态：已实施（2026-12-06，分支 `feat/workspace-picker`）；2026-12-05 已定案 4 项（见 §9.1）
- 日期：2026-12-05
- 交互 demo：[2026-12-05-workspace-picker-demo.html](2026-12-05-workspace-picker-demo.html)（单文件、纯 mock，可直接浏览器打开；含「现状 / 新方案」对照与场景切换）
- 关联方案：
  - [../2026-09/2026-09-16-new-session-centered-composer-design.md](../2026-09/2026-09-16-new-session-centered-composer-design.md)（居中 Composer + chip + 浮层/抽屉的来源；本方案只改 chip 展开后的**内容与语义**，不改中心态布局）
  - [../2026-07/2026-07-01-cloud-workspace-project-design.md](../2026-07/2026-07-01-cloud-workspace-project-design.md)（`cloudProjectKey → {userId}/projects/{slug}` 原始设计）
  - [../2026-07/2026-07-03-cloud-workspace-git-init.md](../2026-07/2026-07-03-cloud-workspace-git-init.md)（`workspaceMode = existing | new | git` 三分支的来源）
  - [../2026-10/2026-10-29-workspace-overview-lifecycle-technical-design.md](../2026-10/2026-10-29-workspace-overview-lifecycle-technical-design.md)（工作区总览：枚举口径 / 删除守卫 / 「用于新任务」）
  - [../2026-11/2026-11-05-cloud-project-name-unicode-support-technical-design.md](../2026-11/2026-11-05-cloud-project-name-unicode-support-technical-design.md)（slug 字符集放宽，~~已废弃~~ **2026-12-09 重启**，本方案 §4.5 的 slug 规则行已被其取代）
- 本方案定位：**不改后端 API、不改请求字段、不改路径结构**。只重构「工作区 chip 展开后的面板」的信息架构、术语、校验时机与移动端形态，把后端 `initializeCloudWorkspace` 的四个分支从「用户要选的模式」降级为「项目选择器的内部实现」。

---

## 0. 名词约定

| 名词 | 含义 |
|---|---|
| 工作区（workspace） | `session.workspace`：会话工具执行的根目录。**不是实体**，DB 无表，磁盘目录 + 路径字符串互相印证 |
| 项目（project） | `{workspaceRoot}/{userId}/projects/{slug}`，同用户多会话共享；`slug` 即用户输入的「项目名」= `cloudProjectKey` = `session.project_key` |
| 临时工作区 | 项目名留空时后端自动建的 `{workspaceRoot}/{userId}/{sessionId}`，每会话独立；`project_key` 被推导成 sessionId 字符串 |
| 执行位置 | 现有 UI 的「执行模式」：`CLOUD`（服务端执行）/ `LOCAL`（委托绑定设备执行）。**建会话后不可改** |
| 面板 | 工作区 chip 展开后的容器：桌面 `el-popover`（340px）/ 移动 `el-drawer direction=btt` |

---

## 1. 背景与问题

### 1.1 现状链路

```
WorkspaceChip（chip 摘要）
  └─ 桌面 el-popover / 移动 el-drawer「工作区设置」
       ├─ 执行模式：云端 | 本地
       └─ 工作区（CLOUD）：现有 | 空白 | Git   ← 「现有」仅在 cloudProjects 非空时出现
            ├─ existing → el-select（cloudProjects，仅渲染 name）
            ├─ git      → Git 地址 + 分支
            └─ new      → 项目名输入（留空=临时工作区）
       └─ 本地目录（LOCAL）：Electron 目录选择器 / 浏览器「已有本地工作区」下拉
```

| 环节 | 位置 |
|---|---|
| chip + 面板容器 | `desktop/src/components/chat/WorkspaceChip.vue:3-121`（移动抽屉 `:79-85`） |
| 表单体 | `desktop/src/components/chat/WorkspaceConfigFields.vue:3-87` |
| 三选项生成 | `WorkspaceConfigFields.vue:129-138`（`existing` 条件出现） |
| docked 布局的同款选项（**另一套文案**） | `desktop/src/components/chat/ChatInput.vue:361-370` |
| docked 布局的完整表单（带副标题） | `desktop/src/components/chat/ChatNewTaskConfigBar.vue:75-125` |
| 新建态状态源与默认值 | `desktop/src/views/task/TaskView.vue:189-199`、`:1303-1391` |
| 提交 | `desktop/src/composables/useChat.ts:491-521` → `POST /v1/sessions` |
| 后端四分支 | `backend-ts/src/session/session.service.ts:292-341` |
| slug 校验 | `backend-ts/src/harness/safety/cloud-workspace-resolver.ts:6-28` |
| 现有项目列表 | `backend-ts/src/session/session.routes.ts:284-306`（`readdirSync` `projects/`） |

### 1.2 问题清单

| # | 问题 | 证据 | 影响 |
|---|---|---|---|
| P0-1 | **「空白」名不副实且会静默复用老目录**：填了项目名的「空白」走 `ensureWorkspaceDirectory(projects/{slug})`，目录已存在即直接进入，与「现有」结果完全一致；两者唯一差别是 existing 会校验存在性、new 不会 | `session.service.ts:318-333` | 用户以为新建干净目录，实际进了含历史文件/依赖/`.mao/skills` 的老项目，可能覆盖文件 |
| P0-2 | **选择不可逆，但控件像可随时改的设置**：全仓无 `execution_mode` / `workspace` 的 UPDATE 路径，`UpdateSessionRequest` 不含这两个字段；面板标题「工作区设置」、点 X / 遮罩即生效 | `session.routes.ts:114-122`；`WorkspaceChip.vue:84` | 控件的可逆感与后果的不可逆性不匹配，用户不知道自己在做终身决定 |
| P0-3 | **所有错误都发生在点发送之后**：项目名只允许 `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$` 且禁保留字 `projects`/`sessions`，前端**零校验、无任何提示**（全仓 grep 只命中后端文案）；existing 不存在、git clone 失败同理 | `cloud-workspace-resolver.ts:6-28`；`WorkspaceConfigFields.vue:45-53` | 决策点与报错点分离；中文项目名填完一整条消息才被拒 |
| P1-4 | **抽屉高度写死** `min(60vh, 420px)`，内容仅约 200px | `WorkspaceChip.vue:82` | 半屏空白；软键盘弹出时固定高度抽屉内的输入框易被遮挡 |
| P1-5 | **无「完成」、无结果摘要** | `WorkspaceChip.vue:79-85` | 用户不确定是否保存；看不到「最终会落到哪个目录」 |
| P1-6 | **标题与内容不符 + 层级扁平**：标题「工作区设置」内含「执行模式」（工具在哪跑，不是工作区属性）；切 LOCAL 后第二段标题换成「本地目录」而面板标题不变；两行 pill 用同一个 `.mode-btn` 样式 | `WorkspaceChip.vue:84,87-102`；`WorkspaceConfigFields.vue:4,57` | 看不出「执行位置」决定第二段的含义 |
| P1-7 | **移动端「本地」是死按钮**：`localWorkspaces` 为空时 `disabled`，disabled 不触发 click，`switchMode` 里的 ElMessage 解释永不出现；`title` 在触屏无效 | `WorkspaceChip.vue:38,220-230` | 点了没反应也没有任何解释 |
| P1-8 | **已有信息被丢弃**：`cloudProjects` 已带 `path / isGit / sizeBytes / activeSessions / archivedSessions`，抽屉 `el-option` 只渲染 `p.name`；docked 栏却渲染了大小/会话数副标题 | `WorkspaceConfigFields.vue:26` vs `ChatNewTaskConfigBar.vue:88-100`；富化 `TaskView.vue:466-478` | 同一数据两套渲染，chip 版是差的那套；用户无法区分「哪个项目是空的/在用/是 Git」 |
| P1-9 | **术语三套并存**：现有/空白/Git（抽屉）vs 现有工作区/空白工作区/Git工作区（`ChatInput.vue:361-370`）vs「留空=独立」（docked）vs「留空=临时工作区」（抽屉）vs 侧栏「临时工作区」 | 同左 | 用户无法把「独立」「临时」「空白」对上 |
| P2-10 | **默认值竞态**：先同步置 `workspaceMode='new'`，等 `fetchCloudProjects()` 返回才翻成 `'existing'`；而「现有」按钮本身也是数据回来后才出现 | `TaskView.vue:1357,1361-1368`；`WorkspaceConfigFields.vue:129-138` | 手快打开面板会看到「空白」被选中后自己跳到「现有」；选项集合会变，无法形成稳定心智 |
| P2-11 | **Git 是浅克隆且不可重复**：命令为 `git clone --depth 1 [--branch x]`；URL 仅接受 HTTPS（`git@` / `http://` 直接抛错）；slug 取仓库名，同名仓库撞车；已 clone 过的仓库再走 Git 必然失败（clone 进非空目录） | `git-operation.service.ts:39`；`git-url-parser.ts:10-25`；`session.service.ts:302-317` | 「Git」三字传达不出「只有一次提交、无历史、一次性初始化」；输入框 placeholder 却写「HTTPS 或 SSH」（`WorkspaceConfigFields.vue:31`） |
| P2-12 | **两套复用路径口径不一**：总览「用于新任务」走 `reuseWorkspace` 预填绝对路径；面板「现有」走 `cloudProjectKey` + 存在性校验；`cloud-projects` 只 `readdir` `projects/` 一层，而总览还枚举临时目录 / 其他一级目录 / 飞书钉钉通道工作区 | `cloud-project.ts:122-129`；`session.routes.ts:284-306`；`workspace-overview.service.ts:79-177` | 总览看到 8 个工作区，回到面板只认 3 个，无解释 |
| P2-13 | **面板内无管理入口**：删除要走工作区总览 `DELETE /v1/files/workspace-overview`；重命名不存在（`PATCH` 只能改 `project_key` 标签，不动目录） | `file.routes.ts:641-660`；`session.routes.ts:516` | 看得见、选得到、管不了；列表随历史 clone 变长 |

### 1.3 一句话诊断

面板把 `initializeCloudWorkspace` 的四个分支原样翻译成了四个按钮，**把后端实现细节当成了用户决策**；同时它背后压着三个事实——选择不可逆、Git 是浅克隆、「现有」只覆盖 `projects/` 一层——却一个都没告诉用户。

---

## 2. 设计原则

| 原则 | 含义 |
|---|---|
| **问用户想要的，不问后端怎么实现** | 用户的问题是「这次任务在哪个项目里做」，不是「走 existing 还是 new 分支」 |
| **一个决策一个控件** | 「选哪个项目」= 一个列表选择器；「新建」「临时」「从 Git 克隆」是列表的入口，不是并列的模式 |
| **错误出现在决策点** | 所有合法性（slug 规则、保留字、重名、Git URL、存在性）必须在面板内即时反馈，不留到发送 |
| **后果可见** | 面板内始终显示「最终会落到哪个目录」+「创建后不可更改」；Git 入口明示浅克隆 |
| **术语单源** | 全端只用「项目」「临时工作区」「执行位置」，删除「空白」「独立」「现有工作区」 |
| **不打断主路径** | 沿用 chip + 浮层/抽屉，不引入全屏向导、不改中心态 Composer 布局 |

---

## 3. 目标与非目标

### 3.1 目标

1. 把三选一模式重构为**项目选择器**（列表 + 新建 + 临时 + Git 克隆入口），后端请求字段不变。
2. 全部校验前移到面板内，规则与后端同源。
3. 面板自适应高度、有「完成」、有结果摘要、明确不可逆。
4. 统一术语；移动端隐藏不可用的「本地」而不是放死按钮。
5. 项目列表补齐会话数（数据已具备，只改渲染；大小与 Git 标记暂不展示，保持面板精简）。

### 3.2 非目标

- 不改后端 API、不新增端点、不改 `workspaceMode / cloudProjectKey / gitCloneUrl / gitBranch` 语义与路径结构。
- **不放宽 slug 字符集**：2026-11-05 的 unicode 方案已废弃，slug 规则固定为当前后端白名单 `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$` + 保留字 `projects` / `sessions`；前端只做「同规则即时校验」，不改规则。
- 不改 Git 克隆行为（保持 `--depth 1` 浅克隆，只做告知）。
- 不做项目管理 CRUD（重命名 / 归档 / 配额）；删除仍走工作区总览。
- 不改 LOCAL 链路（Electron 目录选择器、浏览器复用已有本地工作区、设备绑定）。
- 不改中心态 Composer 布局、Tips、Agent chip。
- 不做「从总览一键新建」的新入口（仅在面板内加一条指向总览的说明，见 §4.8）。

---

## 4. 方案

### 4.1 决策模型对比

现状（问实现）：

```
执行模式？ ── 云端 ──> 工作区来源？ ── 现有 ──> 选项目（校验存在）
   │                        ├──── 空白 ──> 填项目名？（填=建/复用，不填=临时）
   │                        └──── Git ───> 填 URL + 分支（发送时才 clone）
   └── 本地 ──> 选目录
```

新方案（问目标）：

```
执行位置？ ── 云端 ──> 这次任务在哪个项目里做？
   │                        ├─ 选已有项目          → existing
   │                        ├─ 新建项目（填名字）   → new + cloudProjectKey
   │                        ├─ 不关联项目（临时）   → new + 空
   │                        └─ 从 Git 地址克隆      → git（重名时提示，由用户决定是否复用）
   └── 本地 ──> 选目录（无本地工作区时整段隐藏）
```

四个入口对应三个后端模式：`选已有 → existing`、`新建/临时 → new`、`Git → git`。**后端零改动。** Git 与已有项目重名时**不自动降级**：默认仍按 `git` 提交，面板提示重名并要求用户显式选择「复用已有项目」（切成 `existing`）或「仍然克隆」（保持 `git`，面板明确告知目录非空、后端 clone 会失败）。

### 4.2 面板结构（移动抽屉 / 桌面浮层同构）

```
┌──────────────────────────────────────────────┐
│ 工作区                                 完成  │  ← 「完成」在标题栏，不占底栏
├──────────────────────────────────────────────┤
│ 执行位置                                      │
│ ( ☁ 云端 )  ( 🖥 本地 )                       │  ← 无本地工作区时整段隐藏
│ 项目                                          │
│ ┌──────────────────────────────────────────┐ │
│ │ mao                              3 会话 │ │  ← 单行：名称 + 右侧会话数
│ │ agent-workbench-mimo             1 会话 │ │
│ │ my-app                           0 会话 │ │
│ │ 不关联项目            临时工作区          │ │  ← 临时是列表里的固定一项
│ └──────────────────────────────────────────┘ │
│ [＋ 新建项目]        [⎇ 从 Git 克隆]          │  ← 两个动作并排一行
│ ┌ 行内展开（新建项目名 / Git 地址 + 分支）──┐ │
│ └──────────────────────────────────────────┘ │
├──────────────────────────────────────────────┤
│ 将使用项目：mao              🔒 创建后不可更改 │  ← 底栏摘要两行，随内容滚动不消失
│ …/projects/mao                               │
└──────────────────────────────────────────────┘
```

要点：

- **高度自适应**：`size: auto` + `max-height: min(70vh, 520px)`，内容区滚动；不再固定 60vh。默认态（4 个项目）应一屏放下、不出现内部滚动。
- **「完成」放标题栏**（iOS sheet 惯例），不占底栏整行；点击收起面板并把摘要写回 chip；点遮罩等同「完成」（不做「取消/放弃」语义，见 §9.2）。
- **列表项单行**：名称 + 右侧「进行中会话数」，**不显示大小与 Git 标记**（数据已具备，需要时再加）；选中态用整行浅蓝底 + 名称主色，不画 radio，也不显示「上次」标签（默认选中本身已表达）。
- **「不关联项目（临时工作区）」是列表里的固定一项**，不是独立的虚线按钮——四个入口因此恒定存在，且不额外占行。
- **「新建项目」「从 Git 克隆」并排一行文字按钮**，选中后在其下方行内展开输入区。
- **搜索框仅在项目 ≥5 个时出现**（4 个以内直接列出）。
- **结果摘要压成两行**并固定在底栏：一行「将使用项目：X / 将使用临时工作区」+ 右侧「🔒 创建后不可更改」，一行路径尾段（`…/projects/mao`）。它是 P0-2 的解药；项目名非法时摘要显示「项目名待修正」且不显示非法路径。
- **面板内不再常驻「只列项目工作区…」提示**（精简优先）；跨口径复用交给工作区总览的「用于新任务」入口，见 §4.8 与 §9.2。
- **列表为空时**（无任何项目）：列表只保留「不关联项目」一项 + 两个动作按钮，入口集合不变。

### 4.3 UI 状态 → 请求字段映射（后端不变）

| UI 选择 | `workspaceMode` | `cloudProjectKey` | `gitCloneUrl` / `gitBranch` | 后端分支 |
|---|---|---|---|---|
| 选已有项目 | `existing` | 列表项 name | — | `session.service.ts:318-326` |
| 新建项目（填名） | `new` | 输入值 | — | `:327-333` |
| 不关联项目（临时） | `new` | `''` | — | `:334-340` |
| 从 Git 地址克隆 | `git` | — | URL / 分支 | `:302-317` |
| Git 与已有项目重名 + 用户选「复用」 | `existing` | 推导出的 slug | — | `:318-326`（**不重新 clone**，仅在用户显式选择后） |
| Git 与已有项目重名 + 用户选「仍然克隆」/ 未选 | `git` | — | URL / 分支 | `:302-317`（目录非空 → clone 失败，面板已提前告知） |
| 本地 | — | — | `workspace`（本地路径） | LOCAL 链路不变 |

### 4.4 术语统一

| 现状用词（位置） | 统一为 |
|---|---|
| 执行模式（`WorkspaceChip.vue:29,87`） | 执行位置 |
| 工作区设置（`WorkspaceChip.vue:84`） | 工作区 |
| 现有 / 空白 / Git（`WorkspaceConfigFields.vue:131-135`） | 删除；改为「项目列表（含固定项「不关联项目」）+ 并排动作「新建项目」「从 Git 克隆」」 |
| 现有工作区 / 空白工作区 / Git工作区（`ChatInput.vue:361-370`） | 同上（docked 栏同步改造） |
| 留空=独立（`ChatNewTaskConfigBar.vue`） / 留空=临时工作区（`WorkspaceConfigFields.vue:48`） | 列表固定项「不关联项目 · 临时工作区」 |
| 选择工作区（existing 下拉 placeholder） | 选择项目 |

### 4.5 校验与错误内联

| 校验 | 时机 | 反馈 |
|---|---|---|
| slug 规则 Unicode 宽口径 `/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,63}$/u`（2026-12-09 起取代本行旧 ASCII 正则，见 [../2026-11/2026-11-05-cloud-project-name-unicode-support-technical-design.md](../2026-11/2026-11-05-cloud-project-name-unicode-support-technical-design.md)）、保留字 `projects`/`sessions` | 输入时（debounce 0） | 输入框下方红字（文案与后端逐字对齐，见该方案 §4.1 文案表）；「完成」置灰 |
| 新建项目名与已有项目重名 | 输入时 | 黄字「已存在同名项目，将直接复用其中的文件」（把 P0-1 的静默复用变成显式告知） |
| existing 目标不存在 | 提交前（列表来自 `cloud-projects`，理论不会发生） | 兜底：提交时若后端报「工作区不存在」，面板保持打开并显示错误，不吞掉 |
| Git URL | 输入时 | 复用既有 `validateHttpsGitUrl` / `normalizeGitCloneInput`（`cloud-project.ts:270-318`）：SSH 自动转 HTTPS 并提示「云端克隆使用『设置 → Git 凭证』中的 Access Token」；`http://`、带账号、非 22 端口 SSH 明确报错。**placeholder 改为「Git 地址（HTTPS）」**，不再宣称支持 SSH |
| Git slug 与已有项目重名 | 输入时 | **不自动降级**。红字「已有同名项目 {slug}，直接克隆会因目录非空而失败」+ 两个必选项：「复用已有项目」（提交模式切 `existing`）/「仍然克隆」（保持 `git`，并明确告知后端会失败）。未选择时「完成」与发送置灰；改地址后选择清空 |
| Git 浅克隆 | 选中 Git 入口时常驻 | 说明行「仅克隆指定分支的最新一次提交（`--depth 1`），不含历史；需要完整历史请在会话内自行 `git fetch --unshallow`」（**不改克隆行为**） |
| 规则一致性 | — | 前端内置与后端同值的 slug 正则 + 保留字常量，并用单测锁定规则与错误文案（与 `cloud-workspace-resolver.ts:6-28` 逐字对齐），避免「前端放过、后端拒绝」。**不下沉 `@mao/contracts`**：规则已定案不再演进，为一个正则新增跨端依赖不划算 |

### 4.6 不可逆告知（解 P0-2）

- 结果摘要块固定在底栏（与「完成」同区，不随内容滚动），其中固定一行：「会话创建后工作区不可更改」。
- chip 上的摘要文案沿用 `cloudWorkspaceIndicator`（`cloud-project.ts:405-427`），但把「临时工作区」与项目名区分清楚。

### 4.7 移动端 / 桌面端差异

| 项 | 移动（≤768px / Capacitor） | 桌面 |
|---|---|---|
| 容器 | 底部抽屉，`size: auto`，`max-height: min(70vh, 520px)` | `el-popover` 340px → 360px |
| 执行位置 | `localWorkspaces` 为空时**整段隐藏**（替代死按钮） | 同左（浏览器端无本地工作区也隐藏） |
| 控件尺寸 | 沿用现有 `isMobile` 大号控件（40px） | small（24px） |
| 搜索框 | 列表 ≥5 项时显示 | 同左 |
| 键盘 | 抽屉内输入框聚焦时内容区滚动，不被键盘遮挡（配合 auto 高度） | — |

### 4.8 与工作区总览的口径对齐（解 P2-12）

- 面板只列 `projects/` 下的项目（`cloud-projects` 端点口径），与总览的枚举口径不同（总览还有临时目录 / 其他一级目录 / 飞书钉钉通道工作区，见 `workspace-overview.service.ts:79-177`）。
- **面板内不再常驻「只列项目工作区…」提示**（精简优先）；跨口径复用统一交给总览的「用于新任务」入口，不改 `newTaskWorkspacePrefill` 语义（`cloud-project.ts:122-129`）。
- 面板检测到显式预填工作区时，摘要显示「已指定工作区（来自总览）」并禁用列表选择，避免两套口径打架。是否需要常驻一行口径提示见 §9.2。

---

## 5. 交互流程

### 5.1 主路径（继续在老项目里干活）

1. 新建会话 → chip 显示上次项目摘要 → 点开面板。
2. 列表默认选中「上次使用的项目」（现状是异步翻成 `existing` 但下拉未选中任何项，见 §5.6）。
3. 输入任务 → 发送 → `existing` + `cloudProjectKey`（行为与现状一致）。

### 5.2 新建项目

1. 点「＋ 新建项目」→ 行内输入框展开（不弹二级页）。
2. 输入 `my-app` → 即时校验通过 → 摘要显示「将新建项目 my-app」；若已存在 → 黄字提示复用。
3. 「完成」→ chip 显示 `my-app`。

### 5.3 临时任务

在列表里点「不关联项目 · 临时工作区」→ 摘要显示「将使用临时工作区」+ 路径 `…/{sessionId}` → 发送走 `new` + 空 key。

### 5.4 从 Git 克隆

1. 点「从 Git 地址克隆」→ URL + 分支（可选）。
2. 粘贴 `git@github.com:foo/bar.git` → 自动转 HTTPS + 提示；slug 预览 `bar`。
3. 若 `bar` 已在列表 → **不自动降级**：提示重名并要求用户选「复用已有项目」（切 `existing`）或「仍然克隆」（保持 `git`，明确告知目录非空会失败）；未选时不可提交。
4. 发送时后端同步 clone（120s 超时），失败信息在会话内以错误卡呈现（现状行为不变）。

### 5.5 本地

与现状一致：Electron 目录选择器 / 浏览器「已有本地工作区」下拉；无本地工作区时整段隐藏。

### 5.6 默认值与加载态（解 P2-10）

- 面板第二段在 `cloudProjects` 未就绪时显示骨架（3 行占位），不渲染「空白」这类会跳变的选项。
- 就绪后：默认选中「上次使用的项目」（`cloudProjectKeyForNewTask(lastViewedSession)`，`cloud-project.ts:100-114`）；无上次项目则默认「不关联项目（临时工作区）」——**不再默认落在会静默复用的「新建项目」上**。
- `fetchCloudProjects` 结果建议在 `stores/session/list.ts` 内缓存（当前每次新建都重新请求，`list.ts:590-597`），避免面板打开时的二次等待；`enrichCloudProjectsWithOverview` 失败仍静默回落纯目录名（`TaskView.vue:466-478`），但列表要显示「—」而不是隐藏副标题。

---

## 6. 组件与改动清单

| 文件 | 改动 |
|---|---|
| `desktop/src/components/chat/WorkspaceConfigFields.vue` | 重写为「执行位置 + 项目选择器」表单体；删除三选一；列表项补会话数（不补大小 / Git 标记）；「不关联项目」并入列表、「新建项目」「从 Git 克隆」并排一行；`isMobile` 尺寸逻辑沿用 |
| `desktop/src/components/chat/WorkspaceChip.vue` | 抽屉 `size: auto` + max-height；标题改「工作区」+「完成」；执行位置段在无本地工作区时隐藏（删死按钮）；`displayLabel` 术语对齐 |
| 新增 `desktop/src/components/chat/ProjectPicker.vue` | 项目列表 + 搜索 + 四个入口 + 结果摘要块（供浮层与抽屉共用，避免两套渲染） |
| `desktop/src/components/chat/ChatInput.vue:361-370` | 删除重复的 `workspaceModeOptions`（术语与选项统一到 `ProjectPicker`） |
| `desktop/src/components/chat/ChatNewTaskConfigBar.vue` | docked 栏复用 `ProjectPicker`（消除「两套渲染、chip 版更差」） |
| `desktop/src/views/task/TaskView.vue:1303-1391` | 默认值改为「上次项目 → 临时」；`cloudProjects` 就绪前不写 `workspaceMode`；`fetchCloudProjects` 缓存 |
| `desktop/src/utils/cloud-project.ts` | 术语与摘要文案；新增 `validateProjectSlug`（前端内置，规则与错误文案对齐后端）；Git slug 重名判定 |
| 新增单测（`cloud-project.test.ts`） | 锁定 slug 正则 / 保留字 / 错误文案与 `cloud-workspace-resolver.ts:6-28` 一致；锁定重名与 Git 冲突分支 |
| `desktop/src/components/chat/GitCloneUrlField.vue` | placeholder 改「Git 地址（HTTPS）」；冲突/浅克隆提示由 `ProjectPicker` 承载 |

后端接口、迁移、路径结构、slug 规则、clone 参数：**零改动**。

---

## 7. 分期实施

| 期 | 内容 | 收益 |
|---|---|---|
| **P0（半天～1 天，不动信息架构）** | ① 抽屉 `size: auto` + 「完成」② 项目名内联校验（前端内置规则 + 单测）③ 现有列表补副标题 + Git 标记 ④ 移动端无本地工作区时隐藏「本地」⑤ 术语统一（执行位置 / 项目 / 临时工作区）⑥ 默认值竞态：数据就绪前骨架 | 消掉 P0-3、P1-4~P1-9、P2-10 |
| **P1（2～3 天）** | 项目选择器重构（`ProjectPicker`）、底栏结果摘要、不可逆告知、四个入口、docked 栏复用、默认选中上次项目 | 消掉 P0-1、P0-2、P1-8 的根因 |
| **P2（按需）** | Git 重名提示 + 用户二选一、浅克隆说明、与总览口径对齐文案、`fetchCloudProjects` 缓存 | 消掉 P2-11、P2-12 |

---

## 8. 验收标准

- [ ] 面板内不再出现「现有 / 空白 / Git」三选一；四个入口恒定出现（与是否有项目无关）。
- [ ] 填非法项目名（中文、超长、`-` 开头、保留字 `projects`）时，面板内即时红字，「完成」不可点；**不出现「填完消息发送才报错」**。
- [ ] 填入与已有项目同名的名字时，面板明确提示「将复用已有项目」。
- [ ] 打开面板时默认选中上次使用的项目；无项目时默认「不关联项目（临时工作区）」；数据未就绪时显示骨架，不出现选项跳变。
- [ ] Git 地址与已有项目重名时：**不自动改变提交模式**，面板提示重名并要求用户在「复用已有项目 / 仍然克隆」间选择；未选择不可提交；选「仍然克隆」时明确告知后端会失败；改地址后选择清空。
- [ ] Git 入口常驻浅克隆说明（`--depth 1`，不含历史）。
- [ ] 面板高度随内容变化（内容少时不留半屏空白）；软键盘弹出时输入框与标题栏「完成」可见。
- [ ] 底栏两行摘要（结果 + 路径尾段 + 「创建后不可更改」）在内容滚动时始终可见；「完成」在标题栏；项目名非法时摘要不显示非法路径。
- [ ] 列表项单行；「不关联项目」是列表固定项；「新建项目」「从 Git 克隆」并排一行；项目 <5 个时不显示搜索框；默认态一屏放下无内部滚动。
- [ ] 项目列表只显示会话数（不显示大小 / Git 标记）；富化失败时显示「—」。
- [ ] 移动端无本地工作区时看不到「本地」入口。
- [ ] 术语全端一致：执行位置 / 项目 / 临时工作区；仓库内搜不到「空白工作区」「留空=独立」。
- [ ] 请求体与现状等价：`existing`/`new`/`git` 三种 `workspaceMode` 与 `cloudProjectKey` / `gitCloneUrl` / `gitBranch` 组合不变；后端无改动。
- [ ] 已有会话（带 `sessionId`）与 docked 布局无回归；LOCAL 目录选择 / 浏览器复用本地工作区无回归。
- [ ] `npm run build`（desktop）通过；补 Playwright：新建会话打开面板 → 非法项目名被拦 → 选已有项目发送成功。

---

## 9. 开放问题

### 9.1 已定案（2026-12-05）

1. **默认选中「上次使用的项目」**（不是「临时工作区」）；无上次项目 / 无项目时落「不关联项目（临时工作区）」。
2. **Git 与已有项目重名不自动降级**：提示重名，由用户自己决定是否复用；未选择不可提交。
3. **不改克隆行为**：保持 `--depth 1` 浅克隆，只做告知，不做完整克隆。
4. **2026-11-05「云端项目名支持中文」方案已废弃**：slug 规则维持当前后端 ASCII 白名单，前端只做同规则即时校验；不为此下沉 `@mao/contracts`。

### 9.2 待定

1. **面板是否需要常驻一行「只列项目工作区」口径提示？** 精简版已去掉；跨口径复用交给总览「用于新任务」。若实测仍有用户困惑，可改为仅在列表为空或用户从总览进入时显示。
2. **「完成」是否需要「取消」语义？** 现状是即时生效（每次点击都 emit）。建议保持即时生效 + 「完成」仅收起，避免引入「改了没保存」的心智；但要确认产品是否希望「取消」能回滚。
3. **是否把项目重命名/删除入口搬进面板？** 目前删除在总览、重命名不存在。面板加「管理」跳总览是低成本选项，但会模糊「新建会话面板」的职责。
4. **「同名但想重新克隆」怎么满足？** 后端 slug 取自 URL，无法指定目录名；若用户确实需要「同名不同内容」，需要后端支持自定义 slug（超出本方案「后端零改动」范围，另立方案）。

---

## 10. 与既有文档关系

| 文档 | 关系 |
|---|---|
| `2026-09-16-new-session-centered-composer-design.md` | 沿用其 chip + 浮层/抽屉形态与「配置不打断」原则；本方案只换面板内容 |
| `2026-07-01-cloud-workspace-project-design.md` / `2026-07-03-cloud-workspace-git-init.md` | 字段与三分支语义不变；本方案改的是「怎么问」，不是「后端怎么做」 |
| `2026-10-29-workspace-overview-lifecycle-technical-design.md` | 口径对齐（面板只列 `projects/`），不改动总览 |
| `2026-11-05-cloud-project-name-unicode-support-technical-design.md` | **已废弃**（slug 字符集不放宽）；本方案不依赖它 |
| AGENTS.md 规范 | 前端 Vue3 `<script setup>` + 严格 TS；图标按钮带 `aria-label`；改动限 desktop 共用 UI，不碰安卓专用逻辑；实施见 `changelog/unreleased/2026-12-06-workspace-picker-panel.md` |
