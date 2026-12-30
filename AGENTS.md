# AGENTS.md

每次对话注入系统提示，保持极简；细节读链出文档/源码，勿在此扩写。
搭建/环境/部署：README.md、DEPLOY.md。产品/使用问答：skills/mao-cli/SKILL.md。细案：docs/plan/yyyy-MM/（2026-05/2026-05-20-technical-design.md、2026-08/2026-08-04-android-app-technical-design.md）。初版：重构不考虑存量数据与兼容。

## 部署坑
线上目录是 `/opt/mao`，不是会话工作区 `/opt/mao-data/workspace/...`（两套 git 检出）。改代码：工作区提交并推 origin/main。部署/线上 git：一律在 `/opt/mao` 跑 pull、scripts/deploy-{admin,desktop}.sh、构建、restart-backend.sh。勿混用。双域名合并为单域名：`docs/guides/single-domain-nginx-migration.md`。

## CHANGELOG
已发布说明在 `changelog/YYYY/MM.md`（新版本在当月文件顶部）。根 `CHANGELOG.md` 只是索引，不要手改，也不要改月份文件。用户/运维可见改动同任务新增 `changelog/unreleased/YYYY-MM-DD-短名.md`（只写 `###` 小节和条目，不写版本号；格式见该目录 README）；内部重构/单测/注释/无行为依赖升级可不记。打包/发版/OTA 前在 main 上跑 `./scripts/changelog-cut.sh`（并行分支不要跑；`--dry-run` 只预览）。
每次功能变更除补这条碎片外，还须同任务同步更新对应文档（README.md、DEPLOY.md 等；历史设计与 review 文档除外），并保持 mao-cli（skills/mao-cli/）同步更新。
小节：backend-ts→后端；admin→管理后台；desktop 共用 UI→前端（桌面 / Web / 安卓）；desktop/electron→桌面 Electron；android/android/app→安卓原生；agent-cli→终端 CLI（mao-agent）；skills/mao-cli→终端 CLI（mao-cli）。
`./scripts/changelog-extract.sh {version|body 0.0.x --section 后端|ota-text 0.0.x|sync-desktop}`（索引没有版本标题时自动读归档）。desktop/package.json 版本用 sync-desktop，勿手改。
mao-agent 版本号在 `agent-cli/package.json`（同步 `package-lock.json`）：带用户可见变更的 CLI 改动随任务写 `终端 CLI（mao-agent）` 碎片并跑 `node scripts/bump-agent-cli.cjs`（默认 minor，0.x；install/update 跟 main 走，不靠 tag）；CI `check-agent-cli-version` 拦未 bump；细则见 `docs/agents/agent-cli-version.md`。

## 命令
后端：`cd backend-ts && npm run {build|test|start:dev}`（tsc / Vitest / tsx）。
前端构建验证：desktop/admin 一律跑 `npm run build`（并行跑 `vue-tsc -b` 与 `vite build`，任一失败即中止且退出非 0，两者都过才进入产物校验/发布）。两端根 `tsconfig.json` 都是 `files: []` + references，`npx vue-tsc --noEmit` 一个文件都不检查（假通过，曾致构建失败漏到合并后），勿拿它替代；确有残留缓存时用 `vue-tsc -b --force`。
跑测试/构建等长输出命令必须先落盘再看：`npm test > /tmp/x.log 2>&1; echo exit=$?`，用 grep 提取摘要（Test Files|Tests|FAIL）。禁止 `tail -N` 截断——会丢掉覆盖率表格之前的 passed/failed 摘要，导致重跑浪费时间。
部署：`bash scripts/deploy-{admin,desktop}.sh`（均不接受参数，无 dry-run；暂存构建 dist.build + 原子切换发布，无需重启）。异地构建发布：`scripts/publish-artifacts.sh`（见 `docs/guides/remote-build-rsync-deploy.md`）。Electron 包：`cd desktop && npm run dist`（用户自行跑）。
安卓壳：`cd android && bash build-apk.sh`（`--dry-run` 不发布；`--version 0.0.x`）。
mao-agent：`cd agent-cli && npm ci && npm run build && npm test`；`bash scripts/agent-cli-e2e.sh`；`npm link`。
CI：backend-ts build+test、admin/desktop build、agent-cli build+test；不跑 Playwright。

## 打包与发版（客户端 Releases）
版本号以 changelog 最新版本为准：打包前 `scripts/changelog-extract.sh sync-desktop`（勿手改 desktop/package.json；0.0.543 漏改致版本错位）。先跑 `./scripts/changelog-cut.sh` 汇合碎片。
- macOS：`cd desktop && npm run build && npm run dist -- --x64 --arm64`。electron-builder 26 默认把 x64 产物命名为 `Mao-<v>-mac.zip/-dmg` 且 latest-mac.yml 缺 `arch` 字段：须手工改名为 `-intel-` 并逐项补 `arch: x64/arm64`（对齐 v0.0.538 口径），否则自动更新选错包。
- 发布渠道两套、资产口径一致：① GitHub Releases——只推 tag、勿推 main（GitHub main 落后属正常），`gh release create vX.Y.Z --notes-file` 传 dmg/zip + blockmap + latest-mac.yml + APK；Windows 的 `Mao.Setup.x.exe` + `.blockmap` + `latest.yml` 由 Windows 构建机 checkout 同一 tag 补传到同一 Release。② 私有站 `/opt/mao-data/uploads/releases`——管理后台「系统 → 客户端发布」或 `mao release upload`（见 skills/mao-cli/reference/release.md），或 `scripts/publish-mac-release.sh`。
- manifest-last：先安装包 + blockmap、最后更新清单（latest-mac.yml / latest.yml / android-latest.json）；私有站后端已内置 sha512 校验与顺序保证，管理后台校验失败可补传后重试。
- APK：`build-apk.sh` versionCode 自增且必须大于目标站清单；OTA 发布须设 `MAO_PUBLIC_BASE_URL`。

## 架构
五端：backend-ts（NestJS+Fastify :9080 `/api/v1/`，`Result<T>` code=0）+ admin + desktop（Electron/Web）+ android（Capacitor 远程加载用户配置服务器，首启强制填写，仅 CLOUD）+ agent-cli（mao-agent）。生产单域：桌面 `/`、管理后台 `/admin/`、API `/api/`、上传 `/uploads/`；desktop 路由勿占用这些前缀。
领域：`src/<domain>/*.{routes,service,repository,spec}.ts`。引擎 `backend-ts/src/harness/`：AgentLoop、PromptEngine、ContextManager/CompactionService、ToolDispatcher→ToolRegistry（内置 `harness/tool/impl/`）、LlmAdapter、LocalToolExecutor（WS 委托桌面）、HarnessService、delegate/、skill/。CLOUD 服务端执行 / LOCAL Electron 执行。WS `/api/ws/stream` StreamingWsHandler。拦截器 Audit+Permission，`/v1/**` 排除 auth/ws。DB：MySQL8 + Flyway `backend-ts/db/migration/`，TS 启动执行（FLYWAY_ENABLED）。
admin：router `admin/src/router/index.ts`，视图 `views/`。desktop：useStreamWS、useChat、stores/auth|agent|session、electron/{main,preload}.cjs。Side Task：HarnessService + StreamingWsHandler + useCenterTabs/CenterTabBar。

## 规范
写技术方案最重要的是写清楚「做什么、不做什么」。
后端 TS Node22+ Nest11 Fastify；表列 snake_case，BIGINT 自增，created_at/updated_at。
前端 Vue3 `<script setup>`，Pinia `defineStore`，严格 TS，无 ESLint/Prettier，靠 vue-tsc。
桌面端新增/修改图标按钮（无可见文本）必须带 aria-label 或 title，文案与按钮实际行为一致（既有范本：TopNav、StickyRoundQuestion）。
IM 入站消息（飞书 / 钉钉群聊）落库文本带「【群内最近消息】/【引用的消息】/【用户消息】发送人：」段落包装，展示层统一走 `stripPromptSectionsForDisplay`（桌面 `utils/promptSections.ts`、后端 `session/util/prompt-sections.ts`），不要在单个组件里另写剥离。新增用户消息展示位（气泡 / 预览 / 通知 / 轨迹）必须接这一层，勿直接渲染 `message.content`。
新增或重命名内置工具时，同步补齐 `backend-ts/src/session/util/tool-result-summarizer.ts` 的结果摘要、`desktop/src/utils/toolDisplay.ts` 的中文名称与参数预览，并添加成功/失败及缺失参数的回归测试，勿只注册工具而遗漏展示。工具结果含随机 id / 图片附件 / 传输字段时，还必须同步 `backend-ts/src/harness/core/no-progress-notice.ts` 的按工具归一化与 `VOLATILE_RESULT_KEYS`（漏补→漏报，误删语义字段→误杀），并补用例。
新增 LLM 调用场景时三处同改：`shared/contracts/src/usage.ts` 加 `LlmCallScene` 联合成员、`backend-ts/src/usage/llm-call-context.ts` 的 `LLM_CALL_SCENES` 加映射、desktop/admin `src/utils/llmCallLabels.ts` 的 `Record<LlmCallScene,string>` 加中文。漏改任一端 tsc 即报错（汉化表靠 Record 穷尽、后端靠 `as const satisfies`），勿绕过硬改类型。
跨端枚举一律走 `@mao/contracts`：类型下沉契约，前端汉化表用 `Record<契约联合, 文案>` 声明以吃编译期穷尽；禁止在前端 api 层内联手写联合类型与后端并行。已收口：`LlmCallScene`（usage.ts）、`SignalCompareMode`/`SignalWatcherStatus`（signal.ts）、`AgentFeaturedTool`（agent.ts）。
安卓 Java 在 `android/android/app/`；专用 UI/路由/OTA 写 desktop 并用 `android-capacitor` / `Capacitor.isNativePlatform()` 守卫，勿影响 Web/Electron。不做 LOCAL、工具审批、系统推送、移动端布局重构（例外：≤768px 左侧任务栏为抽屉）、上架商店、改后端/admin。keystore 严禁入 git（`MAO_KEYSTORE_*` 或 `/opt/mao/keystore/keystore-credentials.env`）。前端发版=部署 desktop/dist（刷新/`version.json`）；仅原生壳变更才 `build-apk.sh`。

## 改哪
REST `backend-ts/src/<domain>/`；迁移 `backend-ts/db/migration/V0xx__*.sql`；内置工具 `harness/tool/impl/`；技能 `harness/skill/`（外部默认 `/opt/mao/data/skills`）；循环 `harness/core/`；流 StreamingWsHandler + useStreamWS；权限 `@RequirePermission`；admin 页 views+router；desktop UI components/views；安卓壳 MainActivity.java、capacitor.config.json；OTA AppUpdatePlugin.java + useVersionCheck.ts；mao-agent `agent-cli/`；mao-cli `skills/mao-cli/`。

## 测试
`cd backend-ts && npm test`；`cd agent-cli && npm test`；根 `npm test` Playwright（`tests/playwright.config.ts`，`tests/{admin,desktop}.spec.ts`，勿依赖固定用例数）。E2E 首次先 `bash scripts/e2e-setup.sh`（建 mao_e2e 库+迁移+种子+生成 backend-ts/.env.e2e，勿提交）；global-setup（tests/global-setup.ts）自动拉起隔离后端 :9180 + 两个 dev server，端口占用则复用；勿连线上 9080；运行期目录（runtime/users/workspace/uploads）经 .env.e2e 重定向到 backend-ts/.e2e-data/，严禁触生产 /opt/mao-data。E2E：admin 用 `login()`（admin/admin123）；settings-cards/integration 需 `MAO_ADMIN_PASS=admin123`；桌面未认证弹登录；主题用 `page.addInitScript` 设 localStorage（Vite 下 `evaluate` 不可靠）；断言 `toContainText`/`toBeVisible`；分页默认第一页。
