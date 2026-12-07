// 回归：中间主模块 / 右侧边栏 UI 优化（2026-12-07）源码守卫。
//
// 与 chat-a11y.test.ts 同构：这些组件没有挂载测试先例，用 readFileSync 做源码级静态断言，
// 锁死本轮修复不退化。评估文档见 docs/research/2026-12-07-center-right-ui-review.md。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')

const styleCss = read('../../style.css')
const tabBar = read('./CenterTabBar.vue')
const messageBubble = read('../chat/MessageBubble.vue')
const chatRoundList = read('../chat/ChatRoundList.vue')
const toolCallCard = read('../chat/ToolCallCard.vue')
const thinkingBlock = read('../chat/ThinkingBlock.vue')
const chatPanel = read('../chat/ChatPanel.vue')
const chatInputToolbar = read('../chat/ChatInputToolbar.vue')
const modelSelector = read('../chat/ModelSelector.vue')
const taskInspector = read('../task/TaskInspector.vue')
const gitChangeList = read('../task/GitChangeList.vue')
const gitTreeNode = read('../task/GitChangeTreeNode.vue')
const fileTree = read('../file-browser/FileTree.vue')
const fileTreeNode = read('../file-browser/FileTreeNode.vue')
const sideTaskList = read('../task/SideTaskList.vue')
const fileTreeMenu = read('../file-browser/FileTreeContextMenu.vue')
const gitMenu = read('../task/GitContextMenu.vue')
const fileManagerMenu = read('../file-browser/FileManagerContextMenu.vue')

/** 取从 startMarker 起到下一个 `}`（含）为止的片段，用于断言某条规则的声明。 */
function ruleBlock(src: string, selector: string): string {
  const at = src.indexOf(selector)
  expect(at, `未找到 ${selector}`).toBeGreaterThan(-1)
  return src.slice(at, src.indexOf('}', at))
}

describe('底座：面板语义层与标尺 token', () => {
  it('style.css 定义面板语义层，且亮/暗两套同名令牌齐全', () => {
    for (const name of [
      '--panel-bg', '--panel-surface', '--panel-hover', '--panel-selected',
      '--panel-ink', '--panel-muted', '--panel-line', '--panel-amber', '--panel-red', '--panel-green',
    ]) {
      // :root 块 + [data-theme="dark"] 块各一处
      expect(styleCss.split(name + ':').length - 1, `${name} 应有亮/暗两处定义`).toBe(2)
    }
  })

  it('阴影 / z-index / 动效 / 阅读行宽标尺存在', () => {
    for (const name of [
      '--aw-shadow-card', '--aw-shadow-menu', '--aw-shadow-scroll', '--aw-shadow-composer',
      '--aw-z-sticky', '--aw-z-popover', '--aw-z-menu', '--aw-z-overlay', '--aw-z-toast',
      '--aw-motion-fast', '--aw-motion-pop', '--aw-motion-panel',
      '--panel-row-height', '--panel-row-radius', '--panel-row-indent',
    ]) {
      expect(styleCss, `缺少 ${name}`).toContain(`${name}:`)
    }
  })

  it('统一右键菜单样式存在，且带 reduced-motion 兜底', () => {
    expect(styleCss).toContain('.mao-context-menu {')
    expect(styleCss).toContain('backdrop-filter: saturate(190%) blur(24px)')
    expect(ruleBlock(styleCss, '.mao-context-menu .context-menu-item.danger {')).toContain('--panel-red')
    const reduced = styleCss.slice(styleCss.indexOf('.mao-context-menu {'))
    expect(reduced).toContain('prefers-reduced-motion')
  })
})

describe('中间主模块', () => {
  it('标签栏激活态不再与栏底同色（此前亮色下 active 底色等于栏底，等于没有激活态）', () => {
    expect(ruleBlock(tabBar, '.center-tab-bar {')).toContain('background: var(--panel-bg)')
    expect(ruleBlock(tabBar, '.tab-item.active {')).toContain('background: var(--panel-surface)')
    expect(ruleBlock(tabBar, '.tab-item:hover {')).toContain('background: var(--panel-hover)')
  })

  it('标签栏具备 tablist 语义、键盘可达，关闭按钮有可访问名称', () => {
    expect(tabBar).toContain('role="tablist"')
    expect(tabBar).toContain('role="tab"')
    expect(tabBar).toContain(':aria-selected=')
    expect(tabBar).toContain('tabindex="0"')
    expect(tabBar).toContain('@keydown="onTabKeydown($event, tab)"')
    const closeTag = tabBar.slice(tabBar.indexOf('class="tab-close"'), tabBar.indexOf('>', tabBar.indexOf('class="tab-close"')))
    expect(closeTag).toContain('aria-label="关闭"')
  })

  it('页签右键菜单接入统一菜单类，并支持 Esc 关闭', () => {
    expect(tabBar).toContain('class="tab-context-menu mao-context-menu"')
    expect(tabBar).toContain("document.addEventListener('keydown', onGlobalKeydown)")
    // 旧的独立菜单样式块已移除（此前在非 scoped 块里声明裸 .context-menu-item，会全局串扰）
    expect(tabBar).not.toContain('.tab-context-menu {\n  position: fixed')
  })

  it('消息操作栏有 gap、常驻显示、6 个按钮共用底座', () => {
    const footer = ruleBlock(messageBubble, '.message-footer {')
    expect(footer).toContain('gap: 2px')
    // 常驻显示：hover 揭示会在消息下方留一片空白（实机反馈），已回退
    expect(footer).not.toContain('opacity')
    expect(messageBubble).not.toContain('.message-bubble:hover .message-footer')
    expect(messageBubble).not.toContain('@media (hover: none)')
    expect(messageBubble).toContain('.message-footer button {')
  })

  it('消息操作按钮补齐 aria-label（项目规范：无文本图标按钮必须有）', () => {
    for (const label of ['编辑消息', '添加到我的指令', '不满意此结果', 'Fork 到边路任务', '分享会话']) {
      expect(messageBubble, `缺少 aria-label="${label}"`).toContain(`aria-label="${label}"`)
    }
  })

  it('复制 / 点踩成功态不再改变按钮宽度（此前会推移整排按钮）', () => {
    expect(ruleBlock(messageBubble, '.copy-btn.copied {')).not.toContain('width: auto')
    expect(ruleBlock(messageBubble, '.dislike-btn.disliked {')).not.toContain('width: auto')
  })

  it('正文不设行宽上限（撑满面板）；行高维持 2（1.7 会让密集 markdown 挤成一坨）', () => {
    expect(ruleBlock(messageBubble, '.assistant-text {')).not.toContain('max-width')
    expect(messageBubble).not.toContain('var(--aw-measure)')
    expect(messageBubble).toContain('line-height: 2;')
    expect(messageBubble).not.toContain('var(--aw-leading-body)')
    expect(messageBubble).toContain('formatMessageTime(message.createdAt)')
    expect(ruleBlock(messageBubble, '.message-time {')).toContain('font-variant-numeric: tabular-nums')
  })

  it('用户消息时间戳贴右（与右对齐的气泡同侧）', () => {
    expect(ruleBlock(messageBubble, '.message-bubble.user .message-time-top {')).toContain('text-align: right')
  })

  it('消息区时间戳口径统一：气泡与轮次时间都用精简格式，完整时间留在 title', () => {
    expect(messageBubble).toContain('formatMessageTime(message.createdAt)')
    expect(messageBubble).toContain(':title="formatDateTime(message.createdAt)"')
    // 轮次上的「最终回复时间」此前仍是完整格式，与气泡时间同屏两种口径
    expect(chatRoundList).toContain('formatMessageTime(round.finalReply.createdAt)')
    expect(chatRoundList).toContain(':title="formatDateTime(round.finalReply.createdAt)"')
    expect(chatRoundList).not.toContain('{{ formatDateTime(round.finalReply.createdAt) }}')
  })

  it('工具卡不显示左侧状态色条（运行 / 失败由右侧图标表达）', () => {
    expect(toolCallCard).not.toContain('.tool-call-card.status-running {')
    expect(toolCallCard).not.toContain('.tool-call-card.status-error {')
    expect(toolCallCard).not.toContain('box-shadow: inset 2px 0 0')
    // 状态色条移除后，卡片根规则上的 box-shadow 过渡也已一并删除
    expect(ruleBlock(toolCallCard, '.tool-call-card {')).not.toContain('transition')
    // 成功态保持绿勾（灰勾在长会话里像「未完成」，已回退）
    expect(ruleBlock(toolCallCard, '.status-icon.success {')).toContain('--aw-success')
  })

  it('工具卡头 / 工具组头 / 思考块头键盘可达', () => {
    // 思考块图标保持 ChatDotRound（Opportunity 灯泡观感不佳，已回退）
    expect(thinkingBlock).toContain('<ChatDotRound />')
    expect(thinkingBlock).not.toContain('Opportunity')
    for (const [name, src] of [['tool-header', toolCallCard], ['thinking-header', thinkingBlock]] as const) {
      expect(src, name).toContain('role="button"')
      expect(src, name).toContain(':aria-expanded="isExpanded"')
      expect(src, name).toContain('@keydown="onHeaderKeydown"')
    }
    // 命中区从约 18px 提到与组头同口径
    expect(ruleBlock(toolCallCard, '.tool-header {')).toContain('padding: 5px')
  })

  it('「回到最新」按钮存在且走 resumeFollow（scrollToBottom 在已上滑时会早退）', () => {
    expect(chatPanel).toContain('class="scroll-bottom-btn"')
    expect(chatPanel).toContain('aria-label="回到最新"')
    expect(chatPanel).toContain('@click="resumeFollow"')
    // 按钮水平居中（此前贴右下角，与右对齐的用户气泡抢位置）
    const btn = ruleBlock(chatPanel, '.scroll-bottom-btn {')
    expect(btn).toContain('left: 50%')
    expect(btn).toContain('transform: translateX(-50%)')
    expect(btn).not.toContain('right: 20px')
    expect(chatPanel).toContain('userScrolledUp, scrollToBottom, resumeFollow')
  })

  it('输入区：上传按钮与模型选择器键盘可达，发送态按钮有可访问名称', () => {
    expect(chatInputToolbar).toContain('aria-label="上传图片或文件"')
    expect(chatInputToolbar).toContain('@keydown.enter.prevent="triggerFilePick"')
    expect(chatInputToolbar).toContain('aria-label="停止"')
    expect(chatInputToolbar).toContain('aria-label="继续"')
    expect(modelSelector).toContain('<button\n        type="button"\n        class="model-name clickable"')
    expect(modelSelector).toContain('role="listbox"')
    expect(modelSelector).toContain('role="option"')
  })
})

describe('右侧边栏', () => {
  it('页签改分段控件 + tablist 语义，且页签栏常驻（不再只有一个页签时整条隐藏）', () => {
    expect(taskInspector).toContain('class="inspector-tabs" role="tablist"')
    expect(taskInspector).toContain('role="tab"')
    expect(taskInspector).toContain('@keydown="onTabKeydown"')
    expect(ruleBlock(taskInspector, '.inspector-tab.active {')).toContain('background: var(--panel-surface)')
    expect(taskInspector).not.toContain('const showTabBar')
  })

  it('状态徽标与上下文徽标共用同一套盒度量（并排时不能大小不一）', () => {
    const shared = ruleBlock(taskInspector, '.phase-badge,\n.context-badge {')
    for (const decl of [
      'height: 24px',
      'padding: 0 10px',
      'border-radius: var(--aw-radius-pill)',
      'font-size: var(--aw-text-caption)',
      'font-family: inherit',
    ]) {
      expect(shared, decl).toContain(decl)
    }
    // 各自不再单独声明字号 / 内边距 / 圆角 / 字体（此前只改了状态徽标，导致两枚大小不一）
    const ctx = ruleBlock(taskInspector, '.context-badge {\n  color: var(--aw-ink-muted-48);')
    for (const decl of ['font-size', 'padding', 'border-radius', 'font-family']) {
      expect(ctx, `上下文徽标不应再单独声明 ${decl}`).not.toContain(decl)
    }
    expect(taskInspector).toContain('.phase-badge::before')
    // 运行态只有模板里的呼吸点，不叠一个 ::before 圆点
    expect(ruleBlock(taskInspector, '.phase-badge.running::before {')).toContain('display: none')
    // 空闲态仍可见（此前 idle 整块 display:none）
    expect(taskInspector).not.toContain('.phase-badge.idle {\n  display: none')
  })

  it('侧栏一步提交先弹确认（此前裸 ✓ 直接提交全部改动）', () => {
    expect(taskInspector).toContain('@commit="confirmSidebarCommit"')
    expect(taskInspector).toContain('async function confirmSidebarCommit()')
    expect(taskInspector).toContain('ElMessageBox.confirm')
  })

  it('拖拽把手保持原有几何（竖条骑在面板左边界上），最小宽度提到 200', () => {
    const handle = ruleBlock(taskInspector, '.resize-handle {')
    // 改成 left:0 + flex-start 后，触屏下 6px 竖条会整根落在面板内侧，非常显眼（已回退）
    expect(handle).toContain('left: -8px')
    expect(handle).toContain('width: 16px')
    expect(handle).toContain('justify-content: center')
    expect(taskInspector).toContain('const MIN_WIDTH = 200')
    // 最小宽度必须对初始渲染生效：此前只在拖拽时 clamp，安卓上打开时仍很窄、一拖动突然变宽
    expect(taskInspector).toContain('minWidth: `${MIN_WIDTH}px`')
    expect(styleCss).toContain('--aw-inspector-width: 200px')
  })

  it('两个树键盘可达、容器有 tree 角色', () => {
    for (const [name, src] of [['FileTreeNode', fileTreeNode], ['GitChangeTreeNode', gitTreeNode]] as const) {
      expect(src, name).toContain('role="treeitem"')
      expect(src, name).toContain('tabindex="0"')
      expect(src, name).toContain('@keydown="onRowKeydown"')
      expect(src, name).toContain(':aria-expanded=')
    }
    expect(fileTree).toContain('role="tree"')
    expect(gitChangeList).toContain('role="tree"')
  })

  it('两个树行度量统一，长文件名行内截断（此前靠隐藏的横向滚动兜底，会被面板右缘裁掉）', () => {
    for (const [name, src, sel] of [
      ['FileTreeNode', fileTreeNode, '.node-name {'],
      ['GitChangeTreeNode', gitTreeNode, '.git-node-name {'],
    ] as const) {
      const block = ruleBlock(src, sel)
      expect(block, name).toContain('text-overflow: ellipsis')
      expect(block, name).toContain('min-width: 0')
    }
    expect(ruleBlock(fileTree, '.file-tree-inner {')).toContain('width: 100%')
    expect(ruleBlock(gitChangeList, '.git-tree-inner {')).toContain('width: 100%')
    // 缩进常量两棵树一致
    expect(fileTreeNode).toContain('const ROW_INDENT = 12')
    expect(gitTreeNode).toContain('const ROW_INDENT = 12')
    // Git 树 hover 不再与文件树「选中态」同色
    expect(ruleBlock(gitTreeNode, '.git-node-row:hover {')).toContain('background: var(--panel-hover)')
  })

  it('Git 变更树的 +N -N 右对齐 + 等宽数字，状态字母方块放大并有中文说明', () => {
    const lines = ruleBlock(gitTreeNode, '.git-lines {')
    expect(lines).toContain('margin-left: auto')
    expect(lines).toContain('font-variant-numeric: tabular-nums')
    expect(ruleBlock(gitTreeNode, '.git-type {')).toContain('width: 16px')
    expect(gitTreeNode).toContain('function typeDesc(')
  })

  it('Git 错误态与加载态可区分（此前同为灰字）', () => {
    expect(ruleBlock(gitChangeList, '.git-state.git-error {')).toContain('--panel-red')
  })

  it('边路任务行键盘可达', () => {
    expect(sideTaskList).toContain('role="button"')
    expect(sideTaskList).toContain('@keydown="onRowKeydown($event, task)"')
  })

  it('三套旧右键菜单统一到 .mao-context-menu，并补 role / Esc / danger', () => {
    for (const [name, src] of [
      ['FileTreeContextMenu', fileTreeMenu],
      ['GitContextMenu', gitMenu],
      ['FileManagerContextMenu', fileManagerMenu],
    ] as const) {
      expect(src, name).toContain('mao-context-menu')
      expect(src, name).toContain('role="menu"')
      expect(src, name).toContain('role="menuitem"')
      expect(src, name).toContain("document.addEventListener('keydown', onGlobalKeydown)")
      expect(src, name).toContain('context-menu-item danger')
      // 自带样式块已删（此前靠全局 .context-menu-item 隐式跨文件生效）
      expect(src, name).not.toContain('<style>')
    }
  })
})
