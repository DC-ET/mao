# Embed SDK 暗色模式与主题跟随技术方案

> 状态：已实施并合入 `main`（2026-12-22，`main@e89970ad`；实现 commit `17b18a20`，已通过代码 review 与全量测试回归）
> 日期：2026-12-21（设计）/ 2026-12-22（实施）
> 基线：`main@c3eb792b`（2026-12-22 复核）。行号按 `main@318e2ff5` 实测；`318e2ff5..c3eb792b` 只改过 `sdk/embed/src/ui/toolDisplay.ts` 与产物，`style.css` / `index.ts` / `theme.ts` 未变，行号仍然成立
> 来源提案：[2026-12-21-embed-sdk-dark-theme.md](../../proposals/2026-12/2026-12-21-embed-sdk-dark-theme.md)
> 范围：`sdk/embed`、产物 `desktop/public/embed/*.js`、`admin/src/composables/useEmbedChat.ts`（仅显式传主题模式）、`sdk/embed/demo`、文档与 changelog。不涉及 `backend-ts`、`android`、数据库、`shared/contracts`。

**与提案初稿的差异（均已由需求方拍板，以 §0 为准）**

1. `theme.mode` 缺省值由提案建议的 `light` 改为 **`auto`**（跟随系统）。未传 `theme` 的现有宿主，在系统处于暗色时浮窗会直接变暗——这是有意的可见行为变化，必须在文档与 changelog 中明示。
2. 管理后台内置浮窗**显式锁定 `light`**，不跟随系统（admin 当前没有暗色主题，避免「后台亮、浮窗暗」）。
3. 新增实例方法 `setThemeMode(mode)`；`auto` 仍只跟随系统 `prefers-color-scheme`，不监听宿主 DOM 主题。
4. SDK 版本升到 `0.3.5`（新增公共 API 与新的版本锁定产物），保留 `v0.3.4` 历史副本不改。
5. 开发演示页 `sdk/embed/demo` 增加 light / dark / auto 三档切换。

## 0. 决策记录（2026-12-21 与需求方逐条确认）

| # | 决策点 | 定稿 | 影响与说明 |
|---|--------|------|------------|
| 1 | `theme.mode` 缺省值 | `auto`（跟随系统） | 不传 `theme` 或只传 `primary` 的宿主，系统暗色时浮窗变暗；要固定浅色须显式传 `mode: 'light'` |
| 2 | `auto` 跟随范围 | 仅跟随系统 `prefers-color-scheme` | 不监听宿主 `<html data-theme>` / class / CSS 变量，不做 `:host-context` 类自动跟随 |
| 3 | 运行时切换 | 新增实例方法 `setThemeMode(mode)` | 仅当前实例有效，不持久化；重新 `init()` 仍按 `options.theme.mode` |
| 4 | 管理后台内置浮窗 | 显式传 `theme: { mode: 'light' }` 锁定浅色 | admin 无暗色主题；系统暗色下也不会出现「后台亮、浮窗暗」 |
| 5 | 暗色视觉基准 | 对齐 Mao 桌面端暗色档（画布 `#1c1c1e`、面板 `#26262a`、主文字 `#d0d0d4` 档） | 与现有「设计语言对齐桌面端」一致 |
| 6 | 暗色下默认主色 | 保持 `#0066cc` | 不改主色；仅通过派生函数保证它当文字/描边时对暗底可读 |
| 7 | 主色暗色派生 | 自动派生，不新增 `theme.primaryInk` 配置 | 代码量小、配置面不膨胀 |
| 8 | 对比度门槛 | WCAG AA：暗色正文文字 ≥ 4.5:1；控件边界（`--mao-border-strong`）/ 焦点环 ≥ 3:1；发丝分隔线 `--mao-border` 沿用亮色同层级、不套 3:1 | 沿用 `theme.ts` 现有 `TEXT_CONTRAST_TARGET = 4.5`；口径见 §4.4 |
| 9 | SDK 版本与产物 | `0.3.4` → `0.3.5`；提交 `mao-chat.js` 与 `mao-chat.v0.3.5.js`，保留 `v0.3.4` 归档 | 版本副本被 nginx 长缓存，历史副本不覆写 |
| 10 | 演示页 | `sdk/embed/demo` 加 light / dark / auto 三档切换控件（调 `setThemeMode`） | 既是验收工具，也是接入示例 |

## 1. 需求背景

Embed SDK（`sdk/embed`，产物 `desktop/public/embed/mao-chat.js`）是给内部 Web 系统右下角嵌入的浮窗助手。它目前只有浅色一套令牌：`theme` 只接受 `primary` 一个色值，文档明写「暗色模式暂未支持」。宿主是暗色后台时，浮窗是一整块白底，观感割裂。

SDK 的样式全部收在 Shadow DOM 内 `.mao-root` 的一组 `--mao-*` 自定义属性上，具备「加一套暗色映射 + 一个模式开关」的结构条件，不需要动任何对话、WS、页面操作、历史或附件逻辑。本方案在保持亮色档观感不变（唯一例外见 §4.5「亮色差异豁免」）的前提下补齐暗色令牌、主题模式解析（含 `auto` 实时跟随系统与运行时切换）和主色暗色派生。

### 1.1 现状证据（2026-12-21 核对代码）

| 项 | 现状 | 位置 |
|----|------|------|
| 主题配置 | `MaoChatTheme` 只有 `primary?`，无 `mode` | `sdk/embed/src/types.ts:7-9`、`:59` |
| 实例 API | `MaoChatInstance` 无主题切换方法 | `sdk/embed/src/types.ts:66-87` |
| 主题应用 | 仅当 `theme.primary` 存在时 `applyTheme(root, primary)`，无明暗属性 | `sdk/embed/src/index.ts:50-52` |
| 单实例清理 | 重复 `init` 先 `destroy()` 旧实例 | `sdk/embed/src/index.ts:41-44` |
| 令牌 | 亮色一套硬编码在 `.mao-root`（`--mao-bg/panel/sunken/border/text-*/danger/success/online/shadow` 等） | `sdk/embed/src/ui/style.css:5-34` |
| 派生量 | `color-mix` 块按 `--mao-primary` 重算 hover / soft / focus-ring；暗色下 hover 方向与 soft 亮度需重算 | `sdk/embed/src/ui/style.css:1084-1093` |
| 硬编码颜色 | `style.css` 共 73 处字面量 `#`/`rgb(a)`（令牌本身 20 余处，其余散在组件规则） | `sdk/embed/src/ui/style.css` |
| 主色派生 | `deriveTheme(primary)` 仅按对白底对比度压暗文字，暗底未考虑；`applyTheme` 只在 `primaryEdge` 非空时写变量 | `sdk/embed/src/ui/theme.ts:105-127` |
| 挂载点 | Shadow DOM 内 `.mao-root`，`mountApp` 返回 `root` 与 `cleanup`；控制器 `destroy()` 调用 `cleanupFn` 卸载并移除 host | `sdk/embed/src/controller.ts:166-198`、`:1064-1078` |
| 管理后台宿主 | `useEmbedChat.ts` 未传 `theme`；admin 自身没有暗色主题（无 `data-theme` 切换逻辑） | `admin/src/composables/useEmbedChat.ts:71-82` |
| Demo | `theme: { primary: '#4f6ef7' }` | `sdk/embed/demo/main.ts:83` |
| 版本与产物 | `package.json` 为 `0.3.4`；`desktop/public/embed/` 有 latest 与多个版本副本（当前最新为 `v0.3.4`）；CI `embed-sdk` job 重建并比对当前版本两份副本的 sha256 | `sdk/embed/package.json:3`、`.github/workflows/ci.yml:100-140` |
| 文档 | 「视觉与主题」写明「暗色模式暂未支持」；管理后台「已知限制」写明「主题不跟随 admin」；开发与发布写明产物复制流程 | `skills/mao-cli/reference/embed-sdk.md:157`、`:38`、`:191-215` |
| 现有测试 | `theme.spec.ts` 覆盖 `parseColor` / `deriveTheme` / `luminance`（亮色基线） | `sdk/embed/src/ui/theme.spec.ts` |

### 1.2 需要注意的存量事实

- 现有 `style.css` 有两处引用了**未定义**的 `--mao-hover`（只带 fallback，`:1166`、`:1188`），暗色下 fallback 的 `rgba(0,0,0,0.05)` 几乎不可见；本次把 `--mao-hover` 正式定义为双主题令牌。
- `:1160`（历史「新对话」）、`:1214`（标题栏按钮激活态）把 `--mao-primary` 直接当**文字色**，`:431/:1047/:1052` 当描边、`:1254/:1356/:1472/:1835` 当焦点轮廓；默认 `#0066cc` 对暗面板对比度仅 2.71:1，暗色下这些位置必须改用 `--mao-primary-ink`（暗色派生为 `#5296dc`，4.85:1）。
- `applyTheme` 目前只在 `primaryEdge` 非空时写入 `--mao-primary-edge`；模式来回切换时内联值会残留，暗色运行时要显式写回 `transparent`。

## 2. 需求描述

### 2.1 要做的（全部纳入本次交付）

1. **配置项**：`MaoChatTheme` 新增 `mode?: 'light' | 'dark' | 'auto'`，缺省 `auto`。`light` 固定浅色、`dark` 固定暗色、`auto` 按 `window.matchMedia('(prefers-color-scheme: dark)')` 解析并监听 `change` 实时切换。运行期非法 `mode` 值按 `auto` 处理（不抛错）。只传 `primary` 不传 `mode` 同样按缺省 `auto`。导出 `MaoChatThemeMode` 类型（ESM 与 `.d.ts` 可用）。
2. **渲染范围**：解析结果写到 Shadow DOM 内 `.mao-root` 的 `data-theme="light" | "dark"`，不写宿主 `document.documentElement`、不注入宿主样式。暗色覆盖浮窗全部界面：launcher、面板标题栏、消息气泡、思考行、工具卡与富视图（shell / diff / 文件 / grep / web / 搜索）、输入区（含附件 chip、引用 chip、授权下拉、确认卡、动作日志）、历史面板、追问卡、页面操作面板、页面授权切换、页面高亮层、图片 lightbox、复制按钮。
3. **暗色令牌**：`.mao-root[data-theme='dark']` 覆写同一批基础令牌，并补齐新语义令牌（hover / 填充底 / 警告 / 代码块 / 阴影 / 描边等，见 §4.4）；同时设置 `color-scheme: dark`。颜色基准对齐桌面端暗色档；对比度满足 WCAG AA（正文 ≥ 4.5:1，控件边界与焦点环 ≥ 3:1）。
4. **硬编码颜色收编**：`style.css` 的 73 处字面量按 §4.5 清单逐项处理；装饰性固定值（lightbox 遮罩与关闭按钮、launcher 渐变与红点描边、mask-image）与页面高亮描边（`:1129`）保留为固定值并在暗色下确认可读；停止按钮图标（`:909`）改用新增的 `--mao-on-danger`（暗色深墨，避免白图标压珊瑚红底仅 2.79:1）。
5. **主色暗色派生**：`deriveTheme(primary, dark = false)`；亮色分支返回值与现状逐字节一致。暗色下 `primaryInk` 对暗面板对比度不足时朝白提亮到 ≥ 4.5，`primaryEdge` 对过暗主色补 `rgba(255, 255, 255, 0.18)`，`onPrimary` 沿用按主色底对比度选白/深墨的规则。不新增 `theme.primaryInk` 配置。默认主色 `#0066cc` 暗色默认派生值固化在 CSS 暗色块（`--mao-primary-ink: #5296dc` 等），与 `deriveTheme('#0066cc', true)` 的计算结果一致，并有单测对齐。
6. **运行时切换**：`MaoChatInstance` 新增 `setThemeMode(mode: MaoChatThemeMode): void`。合法值立即生效；从 `auto` 切走时移除系统监听，切回 `auto` 时重新挂接并立即按当前系统值同步；非法值 no-op；实例已销毁后调用 no-op；只影响当前实例，不写 localStorage，重新 `init()` 仍按 `options.theme.mode`。
7. **生命周期**：`auto` 的 `change` 监听只挂在 `MediaQueryList` 上；`destroy()`、重复 `init()` 销毁旧实例时移除监听，无泄漏。不新增宿主 `document` 监听、DOM 节点或样式。
8. **管理后台**：`useEmbedChat.ts` 初始化显式传 `theme: { mode: 'light' }`，并在其本地最小类型声明里补 `theme?: { mode?: 'light' | 'dark' | 'auto' }`；admin 其余行为不变。
9. **Demo**：`sdk/embed/demo` 宿主页加 light / dark / auto 三档切换控件，调用实例 `setThemeMode`（初始化示例也展示 `theme: { mode: 'auto' }`）。
10. **产物与版本**：`sdk/embed/package.json` 版本 `0.3.4` → `0.3.5`；构建后提交 `desktop/public/embed/mao-chat.js` 与 `desktop/public/embed/mao-chat.v0.3.5.js`；`mao-chat.v0.3.4.js` 及更早版本副本保持不动；`npm run size` 仍在 200KB gzip 预算内；产物与源码同一次提交。
11. **文档与变更记录**：更新 `skills/mao-cli/reference/embed-sdk.md` 的接入示例、主题行为表（替换「暗色模式暂未支持」）、常见问题、管理后台已知限制；新增 `changelog/unreleased/2026-12-21-embed-sdk-dark-theme.md`（`### 前端（桌面 / Web / 安卓）` 小节），其中明确写出「缺省 `auto`：未传 `theme.mode` 的宿主在系统暗色下浮窗会变暗；需固定浅色请传 `mode: 'light'`」。

### 2.2 明确不做的

- 不监听宿主页面 `<html data-theme>` / 根 class / 宿主 CSS 变量，不做 `:host-context` 或 MutationObserver 自动跟随。
- 不做 admin 暗色主题，不让内置浮窗跟随 admin 或跟随系统；admin 固定 `light`。
- 不新增 `theme.primaryInk` 或其他主题配置项、不做主题构建器、不支持宿主注入自定义 `--mao-*` 变量。
- 不持久化 `setThemeMode` 的选择，不跨标签页 / 跨会话同步主题状态。
- 不改任何对话、WS、会话历史、附件、页面操作、鉴权、安全边界、版本上报逻辑。
- 不改布局、尺寸、间距、圆角、字体与交互；不添加主题切换过渡动画（切换即时生效）。
- 亮色视觉保持不变（非逐字节）：新增令牌在亮色取原字面量；精确差异只有 §4.5「亮色差异豁免」列出的两类——6 处原有 alpha 归并进同一令牌的 ≤0.06 微差，以及主色当文字/描边/焦点环改用 `--mao-primary-ink` 后对「宿主传浅主色」场景的亮色可读性修正（未传 `theme.primary` 或主色本身达标时亮色数值完全一致）。`applyTheme` 对 `primaryEdge` 为空的场景改写成显式 `transparent` 仅为避免跨模式残留，计算值与现状相同。
- 不改 `backend-ts`、`admin` 业务代码（仅 `useEmbedChat.ts` 主题参数与类型）、`android`、`shared/contracts`、数据库、部署脚本与 CI。
- 不覆盖、删除或重命名历史版本产物副本。
- 不支持 `prefers-contrast`、`forced-colors` / 高对比度模式特化；`matchMedia` 缺失时 `auto` 按浅色处理，不做更复杂降级。

## 3. 技术选型

### 3.1 候选方案对比

| 方案 | 做法 | 结论 | 原因 |
|------|------|------|------|
| A. CSS 自定义属性 + `data-theme` 作用域覆写 + 轻量 JS 运行时（选定） | `.mao-root[data-theme='dark']` 覆写令牌；JS 只负责解析模式、挂系统监听、按明暗重算主色派生变量 | 采用 | 与现有「`.mao-root` 令牌 + Shadow DOM 隔离」架构一致；零 DOM 结构改动、零组件重渲染；包体增量只有令牌与几十行 TS |
| B. 整份暗色样式表切换 / class 前缀复制 | 把所有组件规则复制一份暗色版 | 不做 | 规则翻倍、后续改样式要同步两处，易漂移 |
| C. Vue 主题注入 / JS 逐元素改样式 | provide 主题对象或数据驱动内联色值 | 不做 | 要改每个组件与模板，回归面大，破坏「只改颜色引用」的边界 |
| D. `:host-context` / 监听宿主 DOM 自动跟随 | 让 `auto` 顺便读宿主 `<html data-theme>` | 不做 | 宿主主题约定不统一（attribute / class / color-scheme），且已被决策 2 排除；宿主自行切主题用 `setThemeMode` |

### 3.2 关键技术选型

- **主题载体**：CSS 自定义属性（已有体系）+ `.mao-root[data-theme]` 属性选择器。`data-theme` 始终写出（`light` 或 `dark`），不依赖「属性缺失即浅色」的隐式状态。
- **系统监听**：`window.matchMedia('(prefers-color-scheme: dark)')`；`addEventListener('change', …)`，不支持时回退 `addListener`（与 `desktop/src/utils/theme.ts:46-58` 同一做法）。只在 `mode === 'auto'` 期间挂监听。
- **主色派生**：复用 `theme.ts` 现有 `parseColor` / `luminance` / `contrast` 纯函数，新增 `lightenForText` 与暗色分支；不引入依赖、不改色值解析策略。
- **派生量 CSS**：沿用 `@supports (color: color-mix(...))` 块；暗色下 `--mao-primary-hover` 改为向白混合，静态回退值在暗色块给出。
- **构建**：沿用 `vite lib` IIFE + `vite-plugin-css-injected-by-js`，不新增依赖，预算 200KB gzip（当前产物 396,773 B / gzip 127,921 B，余量充足）。

## 4. 详细设计

### 4.1 公开 API 与类型

`types.ts`：

```ts
export type MaoChatThemeMode = 'light' | 'dark' | 'auto';

export interface MaoChatTheme {
  primary?: string;
  /**
   * 主题明暗。light 固定浅色；dark 固定暗色；
   * auto 跟随系统 prefers-color-scheme 并实时响应（缺省）。
   */
  mode?: MaoChatThemeMode;
}

export interface MaoChatInstance {
  // …既有方法保持不变
  /** 运行时切换主题明暗：仅当前实例有效，不持久化；非法值忽略。销毁后调用为空操作。 */
  setThemeMode(mode: MaoChatThemeMode): void;
}
```

`index.ts` 的 `export type` 补 `MaoChatTheme`、`MaoChatThemeMode`（与 `MaoChatInitOptions` 同处导出，供 TS 源码消费与 `window.MaoChat` 类型声明引用）。注意：`sdk/embed` 是 private 包，构建只产 IIFE `dist/mao-chat.js`（`vue-tsc --noEmit`，不生成 `.d.ts`；`package.json` 的 `types` 字段现无实际产物），不要把它当成可发版 ESM 包描述。

运行时输入规则（全部写死，不留歧义）：

| 入口 | 输入 | 行为 |
|------|------|------|
| `init({ theme: { mode } })` | 省略 `mode` | 按 `'auto'` |
| 同上 | `'light'` / `'dark'` / `'auto'` | 按传入值 |
| 同上 | 其他运行期值 | 按 `'auto'`，不抛错（`normalizeMode`） |
| `setThemeMode(mode)` | `'light'` / `'dark'` / `'auto'` | 立即切换；与当前相同则无操作 |
| 同上 | 其他运行期值 | no-op，保持当前模式 |
| 同上 | 实例已销毁后任意值 | no-op |

### 4.2 主题运行时（mode 解析、auto 监听、清理）

在 `sdk/embed/src/ui/theme.ts` 新增（与派生纯函数同文件，避免再拆模块）：

```ts
export interface ThemeRuntime {
  setMode(mode: MaoChatThemeMode): void;
  destroy(): void;
}

export function createThemeRuntime(root: HTMLElement, theme?: MaoChatTheme): ThemeRuntime;
```

内部状态与行为：

- **模式**：`mode = normalizeMode(theme?.mode)`；合法集合只有 `'light' | 'dark' | 'auto'`，其余一律归 `'auto'`。不持久化到 localStorage。
- **媒体查询**：`mq = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null`；`mq` 为空时 `auto` 解析为浅色且不挂监听。
- **解析**：`dark = mode === 'dark' || (mode === 'auto' && !!mq?.matches)`。
- **同步 `sync()`**：
  1. `root.dataset.theme = dark ? 'dark' : 'light'`（始终写出，写的是 Shadow DOM 内 `.mao-root`，不碰宿主 `document`）；
  2. 若 `theme?.primary` 存在，调用 `applyTheme(root, theme.primary, dark)` 重算内联派生变量（`onPrimary` / `primaryInk` / `primaryEdge`）。未传 `primary` 时不写内联变量，由 CSS 暗色块的默认派生值接管。
- **监听管理**：监听函数固定为 `() => sync()`。仅当 `mode === 'auto' && mq && !destroyed` 时挂接，否则移除；优先 `mq.addEventListener('change', fn)`，缺失时回退 `mq.addListener(fn)`（老 Safari）。同一时刻最多一个监听。
- **`setMode(next)`**：已销毁或非法值 → 直接返回；与当前相同 → 直接返回；否则更新 `mode`，先按规则挂/摘监听，再 `sync()`。
- **`destroy()`**：幂等；移除监听并置 `destroyed = true`，此后 `sync` / `setMode` 均为 no-op。
- **创建时**：立即按当前模式规则挂/不挂监听并 `sync()` 一次，保证首帧就是正确的 `data-theme`，不出现先亮后暗的闪烁。

`index.ts` 接线（替换现有 `:50-52` 的 `if (options.theme?.primary) applyTheme(...)`）：

```ts
const ui = createUiState(options);
const { cleanup, root, host } = mountApp(ui);
const themeRuntime = createThemeRuntime(root, options.theme);
const cleanupAll = () => {
  themeRuntime.destroy();
  cleanup();
};
const controller = new EmbedController(options, ui, emit, cleanupAll, host);
// …
instance.setThemeMode = (mode) => themeRuntime.setMode(mode);
```

清理链路：`instance.destroy()` → `controller.destroy()`（`controller.ts:1064-1078`）→ `cleanupFn()` 即 `cleanupAll()` → `themeRuntime.destroy()` + Vue 卸载 + host 移除；重复 `init()` 在 `index.ts:41-44` 先销毁旧实例，走同一条链路，因此监听不会叠加或泄漏。`themeRuntime.destroy()` 自身幂等，控制器已销毁保护无需改 `controller.ts`。

### 4.3 主色暗色派生

新增常量与函数（`ui/theme.ts`）：

```ts
const DARK_SURFACE_RGB: Rgb = [38, 38, 42];   // #26262a：暗色面板/主内容表面，作为对比度基准底
const DARK_SURFACE_LUM = luminance(DARK_SURFACE_RGB);  // ≈ 0.0197，供 contrast() 使用
const DARK_EDGE_CONTRAST_THRESHOLD = 1.6;     // 主色与暗面板对比低于此值视为「融进背景」，补浅色描边
```

`deriveTheme(primary: string, dark = false)`：

- `parseColor(primary)` 为 null → 返回 null（调用方保持默认令牌，行为同现状）。
- `onPrimary`：规则与亮色完全一致（按主色底对白/深墨的对比度取更优者），与明暗无关。
- `primaryInk`：
  - `dark = false`：现有逻辑，`contrast(lum, 1) >= 4.5 ? rgb : darkenForText(rgb)`，返回值与现状逐字节一致。
  - `dark = true`：对 `DARK_SURFACE_RGB` 的对比度 `>= 4.5` 则原样输出；否则 `lightenForText(rgb)`。
- `primaryEdge`：
  - `dark = false`：现有逻辑 `lum > 0.75 ? 'rgba(0, 0, 0, 0.14)' : null`。
  - `dark = true`：`contrast(lum, DARK_SURFACE_LUM) < DARK_EDGE_CONTRAST_THRESHOLD ? 'rgba(255, 255, 255, 0.18)' : null`。
- `lightenForText(rgb)`：最多 24 轮，每轮把三通道向白混合 12%：`c' = clamp255(c + (255 - c) * 0.12)`，直到对 `DARK_SURFACE_RGB` 对比度达到 4.5 停止；极端值循环上限兜底（接近白必然达标）。

暗色派生结果示例（供实现与单测对齐）：

| 主色 | onPrimary | primaryInk（暗色） | 对面板 `#26262a` 对比度 | primaryEdge（暗色） |
|------|-----------|--------------------|--------------------------|----------------------|
| `#0066cc`（默认） | `#fff` | `#5296dc` / `rgb(82, 150, 220)` | 4.85 | null |
| `#ffffff` | `#1d1d1f` | `rgb(255, 255, 255)` | 15.07 | null |
| `#000000` | `#fff` | `#979797` / `rgb(151, 151, 151)` | 5.16 | `rgba(255, 255, 255, 0.18)` |
| `#ffe680` | `#1d1d1f` | `rgb(255, 230, 128)` | 12.12 | null |

`applyTheme(root, primary, dark = false)`：

```ts
root.style.setProperty('--mao-primary', primary);
const derived = deriveTheme(primary, dark);
if (!derived) return;
root.style.setProperty('--mao-on-primary', derived.onPrimary);
root.style.setProperty('--mao-primary-ink', derived.primaryInk);
root.style.setProperty('--mao-primary-edge', derived.primaryEdge ?? 'transparent');
```

与现状的唯一差别：`primaryEdge` 为 null 时从「不写变量」改为「显式写 `transparent`」。计算值与 CSS 默认值 `transparent` 相同，亮色画面不变；作用是在 dark → light 切换时清掉上一次内联写入的浅色描边。宿主传 `theme.primary` 且 `mode: 'auto'` 时，系统切换会触发 `sync()` 重新 `applyTheme(root, primary, dark)`，内联派生变量随之更新。

未传 `theme.primary` 时由 CSS 暗色块提供默认主色的派生回退值，必须与 `deriveTheme('#0066cc', true)` 一致（`--mao-primary-ink: #5296dc`），由单测比对防漂移。

### 4.4 暗色令牌与对比度

令牌写在 `.mao-root[data-theme='dark'] { … }`，与 `.mao-root` 亮色块同批同名；亮色块保持现有值不动。`color-scheme` 同步：`.mao-root { color-scheme: light; }`、`.mao-root[data-theme='dark'] { color-scheme: dark; }`（让 Shadow DOM 内滚动条与原生控件跟随明暗）。`.mao-root` 里这条必须写在 `all: initial` **之后**（`all: initial` 是首条声明，会重置它之前的所有属性）。

基础令牌（暗色取值对齐桌面端暗色档）：

| 令牌 | 亮色（现状，不改） | 暗色 |
|------|--------------------|------|
| `--mao-bg` | `#ffffff` | `#1c1c1e` |
| `--mao-panel` | `#f5f5f7` | `#26262a` |
| `--mao-sunken` | `#fafafc` | `#222226` |
| `--mao-border` | `rgba(0, 0, 0, 0.09)` | `rgba(255, 255, 255, 0.10)`（结构分隔发丝线） |
| `--mao-border-strong` | `rgba(0, 0, 0, 0.18)` | `rgba(255, 255, 255, 0.40)`（合成后约 `#7d7d7f`，对面板 3.67:1） |
| `--mao-text` | `#1d1d1f` | `#d0d0d4` |
| `--mao-text-secondary` | `#6e6e73` | `#b0b0b5` |
| `--mao-text-tertiary` | `#8e8e93` | `#8e8e93` |
| `--mao-danger` | `#d70015` | `#ff6b63` |
| `--mao-danger-soft` | `rgba(215, 0, 21, 0.08)` | `rgba(248, 81, 73, 0.14)` |
| `--mao-success` | `#248a3d` | `#3fb950` |
| `--mao-online` | `#34c759` | `#34c759` |
| `--mao-shadow` | `0 16px 48px rgba(0, 0, 0, 0.14), 0 2px 8px rgba(0, 0, 0, 0.06)` | `0 16px 48px rgba(0, 0, 0, 0.50), 0 2px 8px rgba(0, 0, 0, 0.30)` |
| `--mao-shadow-launcher` | `0 6px 16px rgba(0, 0, 0, 0.16), 0 1px 4px rgba(0, 0, 0, 0.08)` | `0 6px 16px rgba(0, 0, 0, 0.45), 0 1px 4px rgba(0, 0, 0, 0.25)` |
| `--mao-shadow-launcher-hover` | `0 10px 24px rgba(0, 0, 0, 0.2), 0 2px 6px rgba(0, 0, 0, 0.1)` | `0 10px 24px rgba(0, 0, 0, 0.55), 0 2px 6px rgba(0, 0, 0, 0.30)` |
| `--mao-shadow-card` | `0 2px 8px rgba(0, 0, 0, 0.05)` | `0 2px 8px rgba(0, 0, 0, 0.25)` |
| `--mao-shadow-menu`（新增） | `0 8px 24px rgba(0, 0, 0, 0.10)` | `0 8px 24px rgba(0, 0, 0, 0.45)` |

新增语义令牌（亮色取现有字面量；个别位置归并进同一令牌后亮色 alpha 微差见 §4.5「亮色差异豁免」）：

| 令牌 | 亮色 | 暗色 | 用途 |
|------|------|------|------|
| `--mao-hover` | `rgba(0, 0, 0, 0.05)` | `rgba(255, 255, 255, 0.06)` | 面板按钮 / 历史 / 思考行 / 工具行 hover |
| `--mao-hover-strong` | `rgba(0, 0, 0, 0.09)` | `rgba(255, 255, 255, 0.10)` | 按钮 active、步骤条 hover |
| `--mao-fill-subtle` | `rgba(0, 0, 0, 0.045)` | `rgba(255, 255, 255, 0.055)` | 步骤条、工具代码块、diff、shell、文件、命中、网页正文底 |
| `--mao-fill-faint` | `rgba(0, 0, 0, 0.03)` | `rgba(255, 255, 255, 0.035)` | 表头、diff 间隔行 |
| `--mao-code-inline-bg` | `rgba(0, 0, 0, 0.055)` | `rgba(255, 255, 255, 0.08)` | Markdown 行内代码底 |
| `--mao-code-bg` | `#1d1d1f` | `#2c2c32` | Markdown 代码块底（暗色对齐桌面端 `--aw-surface-code`） |
| `--mao-code-text` | `#e8e8ed` | `#e8e8ed` | 代码块文字 |
| `--mao-copy-btn-bg` | `rgba(255, 255, 255, 0.75)` | `rgba(255, 255, 255, 0.14)` | 代码块复制按钮底 |
| `--mao-success-soft` | `rgba(36, 138, 61, 0.12)` | `rgba(63, 185, 80, 0.16)` | 成功徽标、diff 新增行 |
| `--mao-danger-line` | `rgba(215, 0, 21, 0.22)` | `rgba(255, 107, 99, 0.32)` | 错误气泡 / 横幅内描边 |
| `--mao-warning` | `#b25000` | `#ffb340` | 敏感风险徽标文字 |
| `--mao-warning-soft` | `rgba(255, 149, 0, 0.14)` | `rgba(255, 159, 10, 0.18)` | 敏感风险徽标底 |
| `--mao-online-ring` | `rgba(52, 199, 89, 0.18)` | `rgba(52, 199, 89, 0.28)` | 在线指示灯外环 |
| `--mao-on-danger` | `#ffffff` | `#1d1d1f` | 危险底上的前景（停止按钮图标）：亮色白字对 `#d70015` 5.38:1；暗色 `--mao-danger` `#ff6b63` 上白字仅 2.79:1（不足非文本 3:1），改深墨对 `#ff6b63` 6.04:1；hover 混合后为 `#ff817a`，深墨 6.95:1 仍达标 |

主色派生变量（暗色块静态回退 + `@supports` 覆盖）：

| 变量 | 暗色静态回退（默认主色 `#0066cc`） | `@supports color-mix` 暗色规则 |
|------|-----------------------------------|--------------------------------|
| `--mao-primary` | 继承 `#0066cc`（宿主传值由内联覆盖） | — |
| `--mao-on-primary` | `#ffffff` | 宿主传 primary 时由 JS 内联覆盖 |
| `--mao-primary-ink` | `#5296dc` | 宿主传 primary 时由 JS 内联覆盖 |
| `--mao-primary-edge` | `transparent` | 同上 |
| `--mao-primary-hover` | `#247bd3` | `color-mix(in srgb, var(--mao-primary) 86%, #fff)`（暗色向白提亮，替代亮色的向黑压暗） |
| `--mao-primary-soft` | `rgba(82, 150, 220, 0.09)` | `color-mix(in srgb, var(--mao-primary-ink) 9%, transparent)`（与亮色同公式） |
| `--mao-primary-soft-strong` | `rgba(82, 150, 220, 0.18)` | `color-mix(in srgb, var(--mao-primary-ink) 18%, transparent)` |
| `--mao-focus-ring` | `rgba(82, 150, 220, 0.22)` | `color-mix(in srgb, var(--mao-primary-ink) 22%, transparent)` |

**CSS 优先级要点**：亮色 `@supports` 块（`style.css:1085-1093`）选择器是 `.mao-root`（特异性 0,1,0），会输给暗色块 `.mao-root[data-theme='dark']`（0,2,0）的静态值。因此必须在文件末尾的 `@supports` 块里追加一条 `.mao-root[data-theme='dark'] { --mao-primary-hover; --mao-primary-soft; --mao-primary-soft-strong; --mao-focus-ring }` 的 color-mix 覆写（与暗色块同特异性、源码在后，胜出）；宿主内联 `--mao-primary-ink`（1,0,0,0）在两种模式下都优先。

**保留的装饰性固定值（不参与令牌切换，暗色下同样成立）**：launcher 高光渐变（`:78`）、未读红点白边（`:128`，位于主色按钮上）、lightbox 遮罩与关闭按钮（`:546/:565/:566/:572/:573`，黑底遮罩上的白色控件）、`mask-image` 的 `#000`（`:1286-1287`，仅做透明度遮罩）。

**对比度验收（对 `--mao-panel` `#26262a` / `--mao-bg` `#1c1c1e` 实测）**：

| 颜色 | 面板对比度 | 画布对比度 |
|------|-----------|-----------|
| `--mao-text` `#d0d0d4` | 9.80 | 11.06 |
| `--mao-text-secondary` `#b0b0b5` | 6.98 | 7.88 |
| `--mao-text-tertiary` `#8e8e93` | 4.62 | 5.22 |
| `--mao-danger` `#ff6b63` | 5.41 | 6.11 |
| `--mao-success` `#3fb950` | 5.93 | 6.70 |
| `--mao-warning` `#ffb340` | 8.45 | 9.54 |
| 默认 `--mao-primary-ink` `#5296dc` | 4.85 | 5.47 |
| `--mao-on-primary` `#ffffff` 对默认主色底 `#0066cc` | — | 5.57（对主色底） |
| `--mao-on-danger` `#1d1d1f` 对 `--mao-danger` `#ff6b63` | 6.04（对危险底） | — |

口径说明：AA 门槛适用于本次新增/修改的暗色档与暗色主色派生。亮色档现值保持不动（例如亮色第三级文字 `#8e8e93` 对白底约 3.26:1，属既有设计，不在本次改动范围）；`--mao-border` 发丝分隔线沿用亮色「安静分隔」层级，不套 3:1；承担状态识别与控件边界的 `--mao-border-strong`、焦点轮廓（`--mao-primary-ink`）、选中态主色底白字均 ≥ 3:1。hover 叠加面（`--mao-hover` / `--mao-hover-strong` 叠在面板上）内的第三级小字（`#8e8e93` 约 3.4–3.9:1）同样不套 4.5:1，属既有层级口径，后续若把 tertiary 用于长文本再提亮。

### 4.5 硬编码颜色收编清单

对 `sdk/embed/src/ui/style.css` 逐行核对（73 处字面量中，令牌定义本身保留在令牌块，以下为规则内引用）：

| 分组 | 位置（`style.css` 行） | 处理 |
|------|------------------------|------|
| 交互 hover / active 底 | `:239` `:240` `:632` `:1250` `:1352` `:1831` | `var(--mao-hover)` / `var(--mao-hover-strong)` |
| 步骤条 hover | `:457` | `var(--mao-hover-strong)` |
| 内容填充底 | `:401` `:1590`（表头 / diff 间隔）→ `--mao-fill-faint`；`:446` `:1418` `:1543` `:1597` `:1662` `:1685` `:1708` `:1796` → `--mao-fill-subtle` | 新增填充令牌 |
| 行内代码底 | `:390` | `var(--mao-code-inline-bg)` |
| Markdown 代码块 | `:377` `:378` | `var(--mao-code-bg)` / `var(--mao-code-text)` |
| 复制按钮底 | `:1446` | `var(--mao-copy-btn-bg)` |
| 主色当文字 / 描边 / 焦点环 | `:431` `:1047` `:1052` `:1110` `:1111` `:1160` `:1214` `:1254` `:1356` `:1472` `:1835` | 一律改 `var(--mao-primary-ink)`；主色**背景**（`:274` `:674` `:897` `:1130` `:1190`）继续用 `var(--mao-primary)` + `var(--mao-on-primary)` |
| 错误 / 成功 / 警告 / 在线 | `:351` `:612` → `--mao-danger-line`；`:1580` → `--mao-danger-soft`；`:1517` `:1572` → `--mao-success-soft`；`:1117` → `--mao-warning-soft` + `--mao-warning`；`:222` → `--mao-online-ring` | 新增状态令牌 |
| 历史面板未定义令牌与 fallback | `:1139` `:1159` `:1160` `:1166` `:1188` `:1190` `:1191` `:1212` `:1214` | `--mao-hover` 正式定义；去掉对未定义令牌的黑色 fallback；主色文字改 `--mao-primary-ink`；其余只保留令牌引用 |
| 浮层阴影 | `:965` | `var(--mao-shadow-menu)`（`--mao-shadow-card, var(--mao-shadow-menu)`） |
| 停止按钮图标 | `:909` `color: #fff` | `var(--mao-on-danger)`（新增令牌：亮色 `#ffffff` 不变，暗色 `#1d1d1f`；白字对暗色 `--mao-danger` `#ff6b63` 仅 2.79:1，低于非文本 3:1） |
| 停止按钮 hover | `:912` | `@supports` 内追加 `.mao-root[data-theme='dark'] .mao-composer__stop:hover { background: color-mix(in srgb, var(--mao-danger) 85%, #fff); }`（暗色向白混合） |
| 投递条 fallback | `:512` `var(--mao-panel, rgba(127, 127, 127, 0.1))` | 删 fallback 改为 `var(--mao-panel)`（`--mao-panel` 在 `.mao-root` 恒定定义，fallback 永不生效，视觉不变）；否则 grep 复核仍会命中该字面量 |
| 页面高亮描边 | `:1129` `border: 2px solid var(--mao-primary)` | **按设计保留**：高亮层叠在宿主页面上（不是浮窗表面），颜色随宿主传入的主色，与浮窗明暗无关，不做收编 |
| 基础令牌定义 | `:10-46` | 保持亮色值；暗色值写在 `.mao-root[data-theme='dark']` |
| 装饰性固定值 | `:78` `:128` `:546` `:565` `:566` `:572` `:573` `:1286-1287` | 保留不动，验收时目视确认 |

收编完成后 `style.css` 的组件规则不再出现字面量颜色（仅令牌块、上述固定装饰值与 `@supports` 内 color-mix 的混色参数 `#000`/`#fff` 保留）；实现完成后用 `grep -nE '#[0-9a-fA-F]{3,8}|rgba?\('` 复核逐项归类。

**亮色差异豁免（§2.2「亮色不变」的精确边界，实现与验收以此为准）**

新增令牌的亮色取值按原字面量，但下列位置原值本就互不相同，归并进同一令牌后亮色有肉眼不可辨的 alpha 微差；实现时不必额外拆令牌，按此表豁免即可：

| 位置 | 现状（亮色） | 收编后（亮色） | 差 |
|------|--------------|----------------|-----|
| `:457` 步骤条 hover | `rgba(0, 0, 0, 0.08)` | `--mao-hover-strong` `rgba(0, 0, 0, 0.09)` | +0.01 |
| `:632` 横幅重试 hover | `rgba(0, 0, 0, 0.06)` | `--mao-hover` `rgba(0, 0, 0, 0.05)` | −0.01 |
| `:612` 错误横幅内描边 | `rgba(215, 0, 21, 0.16)` | `--mao-danger-line` `rgba(215, 0, 21, 0.22)` | +0.06 |
| `:1166` 历史「新对话」hover | 未定义令牌的 fallback `rgba(0, 0, 0, 0.04)`（实际生效） | `--mao-hover` `rgba(0, 0, 0, 0.05)` | +0.01 |
| `:1572` diff 新增行底 | `rgba(36, 138, 61, 0.14)` | `--mao-success-soft` `rgba(36, 138, 61, 0.12)` | −0.02 |
| `:1580` diff 删除行底 | `rgba(215, 0, 21, 0.12)` | `--mao-danger-soft` `rgba(215, 0, 21, 0.08)` | −0.04 |
| `:431` `:1047` `:1052` `:1110` `:1111` `:1160` `:1214` `:1254` `:1356` `:1472` `:1835` | `var(--mao-primary)` 当文字 / 描边 / 焦点环 | `var(--mao-primary-ink)` | 未传 `theme.primary` 或主色本身达标（对白底 ≥ 4.5）时亮色取值不变；宿主传浅主色时亮色下变为可读的派生 ink（既有缺陷修正，不是回归） |

### 4.6 测试设计

- **`ui/theme.spec.ts`（扩充）**
  - 现有亮色用例原样通过（返回值逐字节不变的门）。
  - `deriveTheme(primary, true)`：`#0066cc` → `onPrimary #fff`、`primaryInk rgb(82, 150, 220)`、`primaryEdge null`；`#ffffff` → 深墨字 `#1d1d1f` + 白 ink（15:1 原样）+ 无描边；`#000000` → 白字 + 提亮到 `rgb(151, 151, 151)`（对 `#26262a` ≥ 4.5）+ 浅色描边；`#ffe680` → 深墨字、ink 原样；非法值 → null。
  - 不变量：任意可解析主色在 `dark=true` 下 `primaryInk` 对 `#26262a` 对比度 ≥ 4.5（含若干边界色）。
  - CSS 对齐：读取 `style.css` 文本，校验暗色块 `--mao-primary-ink` 的默认值等于 `deriveTheme('#0066cc', true)` 计算结果（防止 JS 推导与 CSS 回退漂移）。**注意两边表示形式不同**（CSS 写 `#5296dc`，JS 返回 `rgb(82, 150, 220)`），比较前须各自用 `parseColor` 归一化成 `Rgb` 再断言相等；顺带断言暗色块存在 `--mao-on-danger` 且 `--mao-primary-soft` / `--mao-focus-ring` 的静态回退与 ink `#5296dc` 配套。
- **`ui/theme-runtime.spec.ts`（新增）**
  - 用 `vi.spyOn(window, 'matchMedia')` 提供可控的 `matches` 与监听器收集器（happy-dom 原生支持 `matchMedia`）。
  - 缺省（不传 `theme`）按 `auto`：`matches=true` → `root.dataset.theme === 'dark'`，`false` → `'light'`。
  - `window.matchMedia` 缺失（返回 undefined）时：`auto` 解析为 `'light'` 且不抛错、不挂监听（验证 `typeof window.matchMedia === 'function'` 的兜底分支）。
  - `light` / `dark` 固定模式不挂 `change` 监听；`auto` 挂一个，触发 `change` 后属性实时切换。
  - `setMode('light')` 后监听被移除、系统变化不再影响属性；`setMode('auto')` 重新挂接并立即按当前系统值同步。
  - 非法 `mode`（init 与 `setMode`）行为符合 §4.1 表；`destroy()` 移除监听且幂等，销毁后 `setMode` 不生效。
  - 传 `primary` 时模式切换会重算内联 `--mao-primary-ink` / `--mao-primary-edge`（含 dark→light 清回 `transparent`）；不传时 `root.style` 不出现 `--mao-primary*` 内联值。
  - 不写 `document.documentElement` 的 `data-theme` 或样式。
- **既有 UI 测试**：全部保持通过（无 DOM 结构与文案改动）。
- **手工验收**：`cd sdk/embed && npm run dev`，用 demo 三档切换 + 系统深浅切换，按 §2.1 第 2 条的组件清单逐个面板走查；重点看暗色下代码块、diff、页面高亮、授权下拉、历史面板激活行、停止按钮图标（深墨压珊瑚红底，不能是白图标）与白色/深色主色测试（demo 可临时改 `theme.primary`）。

## 5. 实现步骤

按以下顺序落地，每步结束跑一次对应验证再进入下一步：

1. **类型与派生纯函数**
   - `types.ts`：加 `MaoChatThemeMode`、`MaoChatTheme.mode`、`MaoChatInstance.setThemeMode`。
   - `ui/theme.ts`：加暗色常量、`lightenForText`、`deriveTheme(primary, dark = false)`、`applyTheme(root, primary, dark = false)`（含 `primaryEdge` 显式写 `transparent`）。
   - `ui/theme.spec.ts`：补 §4.6 的暗色派生用例与 CSS 回退值对齐用例。
   - 验证：`cd sdk/embed && npm test`（现有亮色断言全绿是第一步门禁）。
2. **主题运行时与接线**
   - `ui/theme.ts`：加 `createThemeRuntime`（解析、监听、`setMode`、`destroy`）。
   - `index.ts`：删除 `:50-52` 的旧 `applyTheme` 分支；创建 runtime、组合 `cleanupAll`、挂 `setThemeMode`、导出新类型。
   - 新增 `ui/theme-runtime.spec.ts`，覆盖 §4.6 全部行为。
   - 验证：`cd sdk/embed && npm test`。
3. **样式令牌与收编**
   - `style.css`：加 `color-scheme`（写在 `all: initial` 之后）、`.mao-root[data-theme='dark']` 暗色块（基础令牌 + 新语义令牌含 `--mao-on-danger` + 主色静态回退）、`@supports` 块末尾追加暗色 color-mix 覆写、按 §4.5 清单收编硬编码颜色（含 `:909` 停止按钮改 `var(--mao-on-danger)`、`:512` 去掉 fallback；`:1129` 高亮描边保留；亮色 alpha 微差按 §4.5 豁免表，不额外拆令牌）。
   - 验证：`grep -nE '#[0-9a-fA-F]{3,8}|rgba?\('` 复核只剩令牌块、固定装饰值与 `@supports` 内 color-mix 混色参数；进入第 4 步后在 demo 目视走查。
4. **宿主与 demo**
   - `admin/src/composables/useEmbedChat.ts`：本地类型补 `theme?: { mode?: 'light' | 'dark' | 'auto' }`，`init` 显式传 `theme: { mode: 'light' }`。
   - `sdk/embed/demo/main.ts` / `demo/index.html`：加 light / dark / auto 三档控件，切换时调用实例 `setThemeMode`；初始化示例写 `theme: { mode: 'auto' }`（如需验证主色派生可保留现有 `primary: '#4f6ef7'`）。
   - 验证：`cd admin && npm run build`（vue-tsc + vite build）；`cd sdk/embed && npm run dev` 手工走查 §2.1 第 2 条组件清单与系统深浅切换。
5. **文档、版本与产物**
   - `skills/mao-cli/reference/embed-sdk.md`：接入示例补 `theme: { mode: 'auto' }`；「视觉与主题」行改写三档语义、缺省 `auto`、暗色令牌与主色派生；「管理后台浮窗助手」已知限制改为「admin 显式锁定浅色」；常见问题补「宿主暗色但浮窗是白的 → 检查是否传了 `mode: 'light'`，或旧版产物未部署」。
   - 新增 `changelog/unreleased/2026-12-21-embed-sdk-dark-theme.md`（`### 前端（桌面 / Web / 安卓）`）：写清 `theme.mode` 三档、**缺省 auto 的行为变化**、`setThemeMode`、暗色令牌、SDK 0.3.5、admin 固定浅色。
   - `sdk/embed/package.json`：`version` 改 `0.3.5`。
   - 构建并同步产物：
     ```bash
     cd sdk/embed && npm test && npm run build && npm run size
     cp dist/mao-chat.js ../../desktop/public/embed/mao-chat.js
     cp dist/mao-chat.js ../../desktop/public/embed/mao-chat.v0.3.5.js
     ```
     不触碰 `mao-chat.v0.3.4.js` 及更早归档。
6. **最终验证与提交**
   - 本地复现 CI 校验：`sha256sum` 比对 `sdk/embed/dist/mao-chat.js`、`desktop/public/embed/mao-chat.js`、`desktop/public/embed/mao-chat.v0.3.5.js` 三者一致。
   - `cd sdk/embed && npm test > /tmp/x.log 2>&1; echo exit=$?` 与 `npm run build`、`npm run size`、`cd admin && npm run build` 全绿。
   - 源码、产物、文档、changelog 放同一次提交；本次不做发布/部署（除非用户另行要求）。

## 6. 落地清单

### 6.1 文件改动清单

| 文件 | 动作 | 内容 |
|------|------|------|
| `sdk/embed/src/types.ts` | 修改 | `MaoChatThemeMode`、`MaoChatTheme.mode`、`MaoChatInstance.setThemeMode` |
| `sdk/embed/src/index.ts` | 修改 | 新类型导出、`createThemeRuntime` 接线、组合 cleanup、`setThemeMode` 实例方法 |
| `sdk/embed/src/ui/theme.ts` | 修改 | 暗色常量、`lightenForText`、`deriveTheme(primary, dark)`、`applyTheme(root, primary, dark)`、`createThemeRuntime` |
| `sdk/embed/src/ui/style.css` | 修改 | `color-scheme`、暗色令牌块、新语义令牌、`@supports` 暗色覆写、73 处硬编码收编 |
| `sdk/embed/src/ui/theme.spec.ts` | 修改 | 暗色派生、边界主色、对比度不变量、CSS 默认回退对齐 |
| `sdk/embed/src/ui/theme-runtime.spec.ts` | 新增 | 缺省 auto、监听增删、`setMode`、`destroy`、主色重算、不碰宿主 document |
| `sdk/embed/demo/main.ts`、`sdk/embed/demo/index.html` | 修改 | light / dark / auto 切换控件（调 `setThemeMode`），初始化示例带 `theme.mode` |
| `sdk/embed/package.json` | 修改 | 版本 `0.3.4` → `0.3.5` |
| `desktop/public/embed/mao-chat.js` | 重建 | latest 产物，与源码一致 |
| `desktop/public/embed/mao-chat.v0.3.5.js` | 新增 | 版本锁定副本 |
| `admin/src/composables/useEmbedChat.ts` | 修改 | 本地类型补 `theme`，初始化显式 `theme: { mode: 'light' }` |
| `skills/mao-cli/reference/embed-sdk.md` | 修改 | 接入示例、主题行为表、FAQ、管理后台已知限制 |
| `changelog/unreleased/2026-12-21-embed-sdk-dark-theme.md` | 新增 | 用户可见变化碎片（含缺省 auto 行为变化） |

明确不改：`desktop/public/embed/mao-chat.v0.3.4.js` 及更早版本副本、`README.md`（示例未传 `theme`，缺省 `auto` 与新行为一致）、`backend-ts`、`android`、`shared/contracts`、数据库、部署脚本、CI 配置。

### 6.2 验证命令与通过标准

| 检查 | 命令 | 通过标准 |
|------|------|----------|
| SDK 单测 | `cd sdk/embed && npm test > /tmp/embed-test.log 2>&1; echo exit=$?` | exit=0；亮色旧用例全绿；新增暗色/运行时用例全绿 |
| SDK 构建 | `cd sdk/embed && npm run build` | vue-tsc 与 vite build 通过 |
| 体积预算 | `cd sdk/embed && npm run size` | `dist/mao-chat.js` gzip ≤ 200KB |
| 产物一致 | `sha256sum sdk/embed/dist/mao-chat.js desktop/public/embed/mao-chat.js desktop/public/embed/mao-chat.v0.3.5.js` | 三个哈希相同（等价 CI `embed-sdk` job） |
| admin 构建 | `cd admin && npm run build` | 通过（本地类型声明兼容 `theme`） |
| 硬编码复核 | 见 §4.5 的 `grep -nE` 复核命令 | 仅令牌块 `:5-…`、§4.4 固定装饰值与 `@supports` 内 color-mix 的 `#000`/`#fff` 混色参数；组件规则无字面量颜色（`:512` fallback 已删、`:909` 已令牌化；`:1129` 的非字面量 `var(--mao-primary)` 按设计保留） |
| 手工走查 | `cd sdk/embed && npm run dev` + 系统深浅切换 + demo 三档 | §7 验收表逐项通过 |

### 6.3 上线注意

- **产物随 desktop 部署**：`desktop` 构建的 `prebuild`（`desktop/scripts/sync-embed-sdk.cjs`）只同步 `desktop/public/embed/` 已提交产物，上线只需常规部署 desktop（含 `/embed/`）；本次无后端、无数据库迁移。
- **admin 需同步部署，推荐先 admin 再 desktop（或同批）**：`useEmbedChat.ts` 的显式 `mode: 'light'` 改动要重新构建部署 admin 才生效。旧 SDK 不识别 `theme.mode`（忽略未知字段，也不会误触发主色派生），所以先部署 admin 完全安全；若 desktop 先上而 admin 未部署，窗口内 admin 浮窗在系统暗色下会短暂跟随变暗，admin 部署后即恢复固定浅色。
- **版本副本**：`mao-chat.v0.3.5.js` 为新增文件，nginx 长缓存安全；`mao-chat.js` 为 latest，刷新即取新内容。已通过版本 URL 锁定 `v0.3.4` 的宿主行为不变。

### 6.4 回退

- 暗色纯增量：`mode: 'light'` 时暗色块不生效；宿主传 `mode: 'light'` 即可回到现状观感。
- 整体回退：revert 本次提交并重新部署 desktop/admin；`mao-chat.v0.3.4.js` 原样保留，锁定版本 URL 的宿主不受影响。

## 7. 验收标准

| 场景 | 期望 |
|------|------|
| 不传 `theme`，系统浅色 | 与现状一致的浅色（默认 `auto` 解析为 light）；差异仅 §4.5「亮色差异豁免」所列 alpha ≤0.06 微差 |
| 不传 `theme`，系统暗色 | 浮窗全部件走暗色令牌，文字与背景对比度满足 §4.4 AA 表；不出现局部白块 |
| `theme: { mode: 'light' }`，系统暗色 | 固定浅色，与现状一致 |
| `theme: { mode: 'dark' }`，系统浅色 | 固定暗色 |
| `theme: { mode: 'auto' }`，系统切换深浅 | 实时切换，无需刷新；DOM 结构与布局不变；不写宿主 `document` |
| `setThemeMode('dark' / 'light' / 'auto')` | 立即生效；切离 `auto` 后系统切换不再影响；切回 `auto` 立即按当前系统值同步；非法值 no-op；销毁后 no-op |
| `theme: { mode: 'dark', primary: '#ffffff' }` / `#000000` / 默认蓝 | 主色前景/文字/描边按暗底对比度派生，无白字白底或低对比；`#ffffff` 有深墨前景，`#000000` 有浅色描边，`#0066cc` 的 ink 为 `#5296dc` |
| 暗色下逐组件检查 | launcher、面板、消息气泡、思考行、工具卡与富视图、输入区、历史面板、页面操作面板/授权下拉/确认卡/高亮层、追问卡、lightbox、复制按钮均正确；代码块/diff/表格/引用可读 |
| 暗色下停止按钮 | 图标用 `--mao-on-danger` 深墨压 `--mao-danger` 珊瑚红底（6.04:1），hover 仍达标；不是白图标压红底（2.79:1） |
| `destroy()` / 重复 `init()` | `auto` 监听移除，无泄漏、无重复监听；新实例按自己的 `theme.mode` 生效 |
| 管理后台内置浮窗 | 任何系统设置下固定浅色（显式 `mode: 'light'`） |
| 构建与预算 | `sdk/embed` 单测与 `npm run build` 通过；`npm run size` ≤ 200KB gzip；admin 构建通过 |
| 产物与发布 | `mao-chat.js` 与 `mao-chat.v0.3.5.js` 已提交且与源码构建 sha256 一致；`v0.3.4` 未改动 |
| 文档 | `embed-sdk.md` 三档说明、示例、FAQ、admin 限制更新；changelog 碎片写明缺省 `auto` 的行为变化 |

## 8. 风险与对策

| 风险 | 对策 |
|------|------|
| 缺省 `auto` 使用户未预期的浮窗变暗（相对旧版行为变化） | 已在决策 1 确认；文档与 changelog 明示「需固定浅色传 `mode: 'light'`」；admin 显式锁 light；旧版宿主若仍要旧观感只需加一行配置 |
| 暗色下遗漏硬编码亮色（局部白块） | §4.5 逐行清单收编 + grep 复核 + demo 按 §7 组件清单逐项走查 |
| 内联派生变量跨模式残留（如浅色描边没清掉） | `applyTheme` 对 `primaryEdge=null` 显式写 `transparent`；runtime 在模式切换/系统变化时重算；单测覆盖 dark→light |
| `auto` 监听泄漏 / 多次 init 叠加 | 监听归 `createThemeRuntime` 独占且同时最多一个；随 `cleanupAll` 进控制器销毁链路；`theme-runtime.spec.ts` 断言监听增删与销毁幂等 |
| 亮色回归 | `deriveTheme` 亮色分支返回值逐字节不变（默认 `dark=false`），现有 `theme.spec.ts` 为门禁；新增令牌亮色取原字面量；`applyTheme` 唯一差别是显式 `transparent`（计算值相同）；已知且接受的亮色微差与主色 ink 修正见 §4.5「亮色差异豁免」，验收不得按「逐字节不变」卡 |
| 暗色危险底白字对比不足 | 暗色 `--mao-danger` `#ff6b63` 配白字仅 2.79:1（< 3:1）：新增 `--mao-on-danger`（暗色 `#1d1d1f`，6.04:1），`:909` 停止按钮图标改用它；验收表有专项条目 |
| 暗色对比度不达标 | 令牌值已按 §4.4 预算（面板/画布双基准）；单测对派生 ink 断言 ≥4.5；实现后逐项复核表中数值 |
| CSS 特异性导致暗色 color-mix 被静态值压住 | `@supports` 块末尾显式追加 `.mao-root[data-theme='dark']` 覆写（同特异性、后置）；分别验证支持/不支持 `color-mix` 的回退 |
| 忘记重建产物导致 CI 失败 | 实现步骤 5 固化复制命令；提交前本地跑 `sha256sum` 三方比对；产物与源码同一提交 |
| 覆写版本副本破坏归档 | 仅新增 `mao-chat.v0.3.5.js`，`v0.3.4` 及更早文件不动 |
| 部署窗口 admin 浮窗短暂跟随系统 | 旧 SDK 忽略未知 `theme.mode`，先 admin 后 desktop 也安全；按 §6.3 顺序尽快完成两次部署 |
