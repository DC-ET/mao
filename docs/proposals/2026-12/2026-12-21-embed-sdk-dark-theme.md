# 提案：Embed SDK 暗色模式与主题跟随 —— `theme.mode` 三档与暗色令牌

> Embed SDK（内部系统右下角的浮窗助手）目前只有浅色一套令牌：`theme` 只接受 `primary` 一个色值，`skills/mao-cli/reference/embed-sdk.md` 明写「暗色模式暂未支持」。宿主是暗色后台时，浮窗是一整块白底，观感割裂；而令牌体系（`.mao-root` 上一组 `--mao-*` 变量 + Shadow DOM 隔离）已经齐备，补一套暗色映射 + `theme.mode` 即可，无需动任何功能逻辑。本提案给 SDK 增加 `theme.mode: 'light' | 'dark' | 'auto'`（默认 `light`，现有宿主零变化），补暗色令牌与暗色下的主色派生，`auto` 跟随 `prefers-color-scheme` 并实时响应；重建产物并更新文档。

- 状态：待评审
- 日期：2026-12-21
- 提案总览见 [docs/proposals/README.md](../README.md)
- 规模：小（约 1-1.5 人日；0 迁移；仅 `sdk/embed` + 产物 `desktop/public/embed/*` + 文档；无 backend / admin 业务改动）
- 关联：`sdk/embed/src/types.ts:7-9,59`（`MaoChatTheme` 只有 primary）、`sdk/embed/src/ui/theme.ts:105-128`、`sdk/embed/src/ui/style.css:5-34`、`sdk/embed/src/controller.ts:166-199`（`.mao-root`）、`sdk/embed/src/index.ts:50-52,43`、`skills/mao-cli/reference/embed-sdk.md:157,191-215`（文档与产物流程）

## 1. 背景与现状

| 场景 | 现状 | 证据 |
|---|---|---|
| 主题配置 | 只有 `theme.primary`；无 mode / 暗色选项 | `types.ts:7-9`、`index.ts:50-52` |
| 令牌 | 亮色一套硬编码在 `.mao-root`（`--mao-bg/panel/sunken/border/text-*`…） | `style.css:5-34` |
| 暗色 | 文档明写「暗色模式暂未支持」 | `embed-sdk.md:157` |
| 主色派生 | `deriveTheme(primary)` 按对白底的对比度压暗文字；暗底场景未考虑 | `theme.ts:105-128` |
| 挂载点 | Shadow DOM 内 `.mao-root`，可挂 `data-theme` 属性做令牌覆写 | `controller.ts:166-199` |
| 宿主使用面 | 外部宿主用 `<script>` + `MaoChat.init`；管理后台内置浮窗助手是官方宿主，当前「主题不跟随 admin」 | `embed-sdk.md:27-37`、`admin/src/composables/useEmbedChat.ts:71` |
| 产物 | SDK 源码改动必须重建并手动提交 `desktop/public/embed/mao-chat.js` 与版本副本，CI 校验 sha256 | `embed-sdk.md:191-215` |
| 现有主题测试 | `theme.spec.ts` 覆盖 `deriveTheme` / `parseColor` / `luminance` | `sdk/embed/src/ui/theme.spec.ts` |

## 2. 目标 / 非目标

**目标**

1. `MaoChatTheme` 增 `mode?: 'light' | 'dark' | 'auto'`，缺省 `'light'`（现有宿主零变化）；`'dark'` 强制暗色，`'auto'` 跟随系统 `prefers-color-scheme` 且监听变化实时切换（不改 DOM 结构、不改任何业务逻辑）。
2. 在 `.mao-root[data-theme='dark']` 下提供完整暗色令牌（bg / panel / sunken / border / text 三级 / danger / success / hover / 阴影 / 代码块），数值对齐 Mao 桌面端暗色档的观感；逐项检查 `style.css` 里绕过令牌的硬编码颜色（约 73 处 `#`/`rgba`），该进令牌的进令牌（如代码块、遮罩、launcher 描边），装饰性固定值保留并确认在暗色下可读。
3. 主色派生适配暗色：`theme.primary` 在暗色下仍按 WCAG 计算 `--mao-on-primary` 与 `--mao-primary-ink`（对暗底对比度不足时朝白提亮），沿用 `theme.ts` 现有纯函数风格并补单测；默认主色 `#0066cc` 在暗底下也满足可读阈值。
4. `auto` 的监听在 `destroy()` / 重复 `init()` 时清理，无泄漏；不污染宿主 `document` 样式。
5. 文档与产物：`embed-sdk.md` 接入示例、主题行为表、常见问题更新；`sdk/embed` 测试通过；`npm run build` 后把 `mao-chat.js` / `mao-chat.v{version}.js` 同步进 `desktop/public/embed/` 并提交，`npm run size` 仍在 200KB gzip 预算内。

**非目标**

- 不做「任意跟随宿主页面 CSS 变量」的 `:host-context` hack；`auto` 只遵循系统 `prefers-color-scheme`（是否让 admin 内置浮窗跟随 admin 主题见决策点 2）。
- 不改任何对话 / WS / 页面操作 / 历史 / 附件逻辑；不改安全边界与鉴权。
- 不做主题构建器、不新增非法色值容错策略（沿用现有 `deriveTheme` 回落）。
- 不改管理后台主题体系；不强制任何宿主启用暗色（默认 `light`）。

## 3. 方案设计

- **选项与状态**：`types.ts` `MaoChatTheme` 增 `mode`；`index.ts` 在 `applyTheme` 旁调用 `applyThemeMode(root, options.theme?.mode ?? 'light')`。`applyThemeMode` 把最终明暗写到 `root.dataset.theme = 'dark' | 'light'`；`'auto'` 用 `window.matchMedia('(prefers-color-scheme: dark)')` 初值 + `addEventListener('change')` 同步属性，返回 cleanup 并接到实例 `destroy()` 与重复 `init()` 的旧实例清理链路（`index.ts:43` 已有 `window.__maoChatInstance.destroy()` 分支）。
- **令牌**：`style.css` 在 `.mao-root` 保留亮色默认值，新增 `.mao-root[data-theme='dark'] { ... }` 覆盖同一批 `--mao-*`；把组件里残留的硬编码亮色（非装饰性的）改成引用令牌；`color-mix` 派生块在暗色下按暗底重算 soft 底 / 聚焦环（必要时在暗色块覆写）。
- **主色派生**：`deriveTheme(primary, dark = false)` 增参数；暗色下计算 `onPrimary` 时与暗底（`#1c1c1e` 量级）比较亮度、`primaryInk` 在对比不足时朝白提亮到阈值（与现有 `darkenForText` 对称的 `lightenForText`）；`applyTheme(root, primary, dark)` 写变量。亮色分支保持现有函数返回值逐字节一致，用现有 `theme.spec.ts` 兜底。
- **组件核查清单**：`ChatPanel`（消息气泡 / 输入区 / 工具卡 / 错误横幅 / 思考行）、`Composer`、`HistoryPanel`、`Launcher`、`PageActionPanel`、`PageAuthSwitcher`、`PageHighlight`（页面高亮遮罩定位层）、`MessageBubble`（代码块 / 表格 / 引用块）、`QuestionCard`。只改颜色引用，不改布局、尺寸、交互。
- **入口与文档**：`embed-sdk.md` 接入示例补 `theme: { primary, mode: 'auto' }`；主题行为表把「暗色模式暂未支持」改成 `mode` 三档说明；常见问题补「宿主暗色但浮窗是白的 → 传 mode: 'auto' / 'dark'」。
- **产物**：按文档流程 `cd sdk/embed && npm test && npm run build && npm run size`，复制产物到 `desktop/public/embed/`（latest + 版本副本）并提交；CI embed-sdk job 比对 sha256。

## 4. 改动面（预估）

| 文件 | 改动 | 量级 |
|---|---|---|
| `sdk/embed/src/types.ts` | `MaoChatTheme.mode` | ~5 行 |
| `sdk/embed/src/index.ts` | `applyThemeMode` 调用与清理接线 | ~15 行 |
| `sdk/embed/src/ui/theme.ts` | `deriveTheme` 暗色参数、`applyThemeMode`、`lightenForText` | ~60 行 |
| `sdk/embed/src/ui/style.css` | 暗色令牌块 + 硬编码颜色收编 | ~80-120 行 |
| `sdk/embed/src/ui/*.vue`（如需要） | 仅颜色引用替换（如有硬编码） | 少量 |
| `sdk/embed/src/ui/theme.spec.ts` 等 | 暗色派生、mode 属性切换、auto 监听与清理 | ~80 行 |
| `desktop/public/embed/mao-chat*.js` | 重建产物（入 git） | 产物 |
| `skills/mao-cli/reference/embed-sdk.md` | 接入示例 / 主题行为 / FAQ | ~20 行 |
| `changelog/unreleased/`（实现时） | 用户可见变化碎片 | 少量 |

不涉及 backend-ts / admin / android / 数据库迁移 / 契约包。

## 5. 验收与测试

| 场景 | 期望 |
|---|---|
| 不传 `theme` 或只传 `primary` | 与现状完全一致（亮色），现有断言全绿 |
| `theme: { mode: 'dark' }` | 浮窗（launcher / 面板 / 气泡 / 输入区 / 工具卡 / 代码块 / 历史面板 / 页面操作面板 / 高亮层）全部走暗色令牌，文字与背景对比度达标 |
| `theme: { mode: 'auto' }`，系统切换深浅 | 浮窗随 `prefers-color-scheme` 实时切换，无需刷新；销毁实例后监听已移除 |
| `theme: { mode: 'dark', primary: '#ffffff' }` / 深主色 | 主色文字 / 描边按暗底对比度派生，不出现白字白底或低对比 |
| 尺寸 / 预算 | `npm run size` 在 200KB gzip 内；仅颜色变量改动，无布局差异 |
| 回归 | `sdk/embed` 全部单测与 `npm run build` 通过；admin 内置浮窗（不传 mode）行为不变；文档更新；产物已提交且 CI sha256 校验一致 |

## 6. 风险与回退

| 风险 | 对策 |
|---|---|
| 暗色下遗漏硬编码亮色（局部白块） | 逐项核查 `style.css` 的 `#`/`rgba` 并改令牌；按组件核查清单走查；验收逐个面板检查 |
| `auto` 监听泄漏 / 多次 init | `applyThemeMode` 返回 cleanup，挂到实例销毁与重复 init 的旧实例清理分支；单测覆盖 |
| 主色派生改变亮色结果 | 亮色分支保持函数返回值不变（新增参数默认 false），现有 `theme.spec.ts` 为门 |
| 只改 CSS 却忘记重建产物导致 CI 失败 | 文档流程写明 build + 复制 + 提交；实现时把产物变更纳入同一提交 |
| 回退 | 纯增量：默认 `mode: 'light'` 时暗色块不生效；移除暗色块与选项即回现状 |

## 7. 待决策点

1. **`auto` 是否作为缺省**？建议缺省 `light`（零回归）；文档里把 `auto` 作为推荐写清、由宿主显式选择。
2. **管理后台内置浮窗助手是否跟随 admin 主题**（admin 主题切换时把 mode 传给 SDK）？建议本期不做，二期单独评估（当前文档已标注「主题不跟随 admin」）。
3. **主色暗色派生**：实现「提亮到阈值」还是允许宿主额外传 `primaryInk`？建议前者（不增加配置面），后续有需求再加。
