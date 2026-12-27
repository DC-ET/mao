# 会话深链实现自审记录（2026-12-27）

- 日期：2026-12-27
- 范围：worktree `feat/session-deep-link`（基线 `efe8f140` + 合并 `origin/main@1013d5fe`）本次会话深链实现的全部改动，对照技术方案 `docs/plan/2026-12/2026-12-26-session-deep-link-technical-design.md`（评审修订稿）与 AGENTS.md 规范逐条核对。
- 性质：计划中的子代理评审因模型配额不足未能启动，由实现者按同一提纲自行执行（38 项核对，见下）。与独立评审相比少了「第二双眼睛」，后续如另有评审以本记录为对照基线。
- 结论：无阻塞问题。1 个 P1 已在开发期修复（伪代码双重解析，§10 已记录）；顺手修复的 4 个既有跨平台缺陷另见 changelog 碎片。

## 核对清单与结果

**Electron 主进程**

1. 模块顶层执行顺序：`let mainWindow`（:56）先于冷启动 `queueDeepLink(findDeepLinkInArgv(process.argv))`（:73），无 TDZ；`flushPendingOpen` 读到的 `mainWindow` 为初始化后的 `null`。✓
2. `open-url` 早于 ready：handler 只入队 + `revealMainWindow`（内部 `if (!app.isReady()) return`），既有回归用例「second-instance 先于 ready 不建窗」继续成立（mainShell.test.cjs 42 条全过）。✓
3. `second-instance` 不带 argv：`findDeepLinkInArgv` 非数组返回 `null`，专用回归用例覆盖。✓
4. 握手竞态：渲染层「先 addListener 后 invoke」，推送若落在两者之间，`rendererReady` 仍为 false → 暂存保留 → invoke 取回，链路闭合。✓
5. 整页重载窗口期：`did-start-navigation` 按 `isMainFram && !isSameDocument` 复位；`isInPlace`（废弃参数）未使用；建窗与 `closed` 双路径复位。✓
6. 取暂存只认主窗：`event.sender !== mainWindow.webContents` 拒绝；`event` 为空同样拒绝；专用用例验证「被拒不置就绪」。✓
7. `setAsDefaultProtocolClient` 三参 devForce 分支：harness 提供 `getAppPath`，打包分支不触发；用例断言注册参数。✓

**渲染层**

8. 未登录分支：`router.push('/tasks/{id}')` → 守卫转 Login 且 `redirect=to.fullPath`，登录后 `readRedirectQuery` 回跳；回跳不依赖暂存，`finally` 清暂存语义正确（return 亦走 finally）。✓
9. 已登录分支：`navigateToSession` 与托盘同口径；返回 false（会话不存在）时 `ElMessage` 提示 + 暂存清除。✓
10. 暂存键 `mao-pending-open-session` 与提示条尝试记录 `aw-open-in-client-attempt` 无交集，登录后 Layout 重挂不会误读。✓
11. `/pip` 守卫：PiP 路由在 Layout 外，`initAppDeepLink` 与 `OpenInClientBanner` 双重不会出现。✓
12. `openInClient.ts`：`androidBrowser` 先于 `platform`（`detectClientPlatform()` 对安卓 UA 返回 null）；`S.browser_fallback_url` 用 `encodeURIComponent` 整体编码，roundtrip 验证正确。✓
13. 提示条状态机：监听 / 定时器在「成功、超时、卸载、切会话」四路都撤除；组件卸载清在途尝试记录（站内路由切换不会误判 fallback 回访）。✓
14. a11y：`role="status"`；「×」按钮带 `aria-label` + `title`（AGENTS.md 规范条目）。✓
15. 静态 import：全部随 entry chunk，`check-dynamic-imports` 守卫通过。✓

**安卓**

16. 冷启动时序：插件在 `super.onCreate` 前注册，Capacitor 7.6.8 `BridgeActivity.load()` 末尾分发启动 intent（源码已核对）；`MainActivity` 只加一行，无重复投递。✓
17. 保留事件：`notifyListeners(..., true)` 由 Bridge 保留 / 补发；`Bridge.reset()` 清监听覆盖重载间隙；多条保留按序投递、最后一条落地（方案已注明可接受）。✓
18. Java 正则与两端字面一致（Java `Pattern.matches()` 整串匹配等价 JS `^...$`）；`javac -Xlint:all` 零告警。✓
19. 包名 `cn.etarch.mao.app` 与 `capacitor.config.json` 一致。✓
20. 构建产物（`capacitor-cordova-android-plugins/` 等）全部被 gitignore，未混入提交。✓

**契约与测试质量**

21. 三端正则字面一致；17 条对照样例在 Electron 模块上逐条复跑一致；渲染层用例 `require` 同一模块对拍。✓
22. 新增 55 条用例无恒真断言；关键路径（未登录 / 已登录 / 边路 id / 不存在 / 过期暂存 / 旧安装包 / 旧 APK / PiP）各有用例。✓
23. 护栏文件（`useDesktopShell.ts`、`useStreamWS.ts`、`navigateToSession.ts`、`sessionOpenTarget.ts`、`progress-card.ts`、`BackNavPlugin.java`、`OpenUrlPlugin.java`、`pipWindow.cjs`）全部未动。✓
24. `agent-cli/vendor/localShell.cjs` 同步：`localShell.cjs` 本体未动，`cmp` 一致（CI 步骤通过）。✓

**文档与规范**

25. 跨文档锚点按标题转锚规则逐字核对：`electron.md#会话深链…`、`android.md#打开指定会话…` 两处 MATCH。✓
26. changelog 碎片三份均只含 `###` 小节、无版本号，小节名在允许清单内。✓
27. `desktop/package.json` 的 `build.protocols` 位置合法（与 mac/win 平级）。✓
28. 新代码无 `console.log` 残留（主进程仅保留既有风格的 `console.warn`）。✓

**找茬复核（怀疑过但确认无问题）**

29. `takePendingOpen` 全局 handle 被画中画窗调用的风险 → sender 校验拦截（见 #6）。✓
30. `launchOpenInClient` 抛错（弹窗拦截等）→ `try/catch` 落失败态，用例覆盖。✓
31. 浏览器外部协议确认框本身夺焦导致「取消也判成功」→ 设计接受（方案 §7 风险表），失败态不写记忆、可重试。✓
32. 深链命中他站同号会话会静默打开 → D1 明确边界（方案 §2.2 / §7），不属于本期实现缺陷。✓
33. `resolveNpmBinDir` 的 stderr 噪声用例在 `isAbsolute` 修复后仍成立（首条绝对路径行匹配）。✓

## 本轮自审发现并已修复的问题（汇总）

| 级别 | 位置 | 问题 | 修复 |
|---|---|---|---|
| P1 | `desktop/electron/appDeepLink.cjs` | 伪代码设计缺陷：`findDeepLinkInArgv` 返回数字而 `queueDeepLink` 内部再解析一次，argv 两入口全部失效 | 返回命中原串，统一由 `queueDeepLink` 解析（开发期单测暴露，§10 已记） |
| P1 | `backend-ts/src/skill-deps/providers/lark-deps.provider.ts:212` | npm prefix 解析写死 `startsWith('/')`，Windows 上让位被跳过、整条安装链失效 | 改 `path.isAbsolute`（真实跨平台缺陷；生产宿主机为 Linux，行为不变），changelog 碎片已记 |
| P1 | `desktop/electron/localSearch.cjs` | Node 回退结果路径用反斜杠参与 minimatch，Windows 上目录限定 glob 永不命中 | 输出统一正斜杠（真实缺陷），changelog 碎片已记 |
| P2 | `desktop/electron/localShell.test.cjs` | 清理钩子 `rmSync` 与 shell 退出竞态（Windows EPERM），用例随机失败 | 清理加重试（EPERM/EBUSY/ENOTEMPTY 视为瞬态） |
| P2 | `macUpdateInstall.test.cjs`、`terminalHost.test.cjs` | chmod 造不出「不可写 / 权限位」的环境差异当回归 | 平台条件跳过并写明原因 |
| P2 | `shared-workspace-path.spec.ts`、`session-extra.spec.ts` | 断言写死 POSIX 路径形态 | 期望值用 `path.resolve`/`join` 现算，Linux 语义不变 |

## 遗留（不阻塞合并）

- 方案 §8 的真机实测项（Windows 注册表、macOS Info.plist、内置浏览器表现、安卓 fallback 行为、回前台刷新时序）仍未做，发版前需按 §2.3 在真机过一遍。
- 本机无法执行 Gradle 全量构建（缺 `android-35` 平台、keystore 在构建机），已用 `javac -Xlint:all` 定向编译替代；APK 构建按发布流程在构建机执行。
