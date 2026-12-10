# 中心区域双 Pane 布局：flex 尺寸链（对话列变窄的坑）

## 现象

2026-12-10 早，用户反馈「中间对话列怎么变得这么窄」：整块中央区域是白的，聊天内容只占左边约 300px 一条窄栏，右侧大片空白。同日上线的双 Pane 分屏 MVP（`2c8724b8`）之后出现。

## 根因

结构变成 `task-container(column) > center-pane-layout(flex row) > center-pane-section > center-pane > chat-panel`。

- 改版前 `CenterTabContainer` 直接挂在 column 布局的 `.task-container` 下，交叉轴默认 `stretch` → 自动占满整宽。
- 改版后 `.center-pane-section` 变成了 **row 布局的主轴项目**，但样式里只有 `display:flex / min-width:0 / overflow:hidden`，**没有 `flex` 尺寸也没有 `width`** → 宽度按内容 shrink-to-fit，聊天列被压成内容宽度。
- 同一漏项还让 `ratio` 只存在于状态和 `aria-valuenow`：分隔条拖动只改状态，两个 Pane 的宽窄纹丝不动（G6 实际未生效）。

## 修法

- `.center-pane-section` 加 `flex: 1 1 0`（单 Pane 撑满）。
- 双 Pane 模板给两个 section 绑内联 `:style="paneFlexStyle(ratio)"` / `paneFlexStyle(1 - ratio)`（`paneFlexStyle` 返回 `flex: <grow> 1 0`，左右/上下同构，内联样式压过基础规则）。

## 验证与回归

`tests/center-pane-layout-width.spec.ts`（挂在 `tests/playwright.layout.config.ts`，不连后端）：
从 `CenterPaneLayout.vue` 抽真实 `<style>` 渲染同构 DOM，断言单 Pane section 宽度 = 容器宽度、双 Pane 按 0.3/0.7 分配；另有一条源码守卫确保模板把 ratio 绑到了 flex。修复前该用例可复现 section ≈ 311px（容器 1380px）。
