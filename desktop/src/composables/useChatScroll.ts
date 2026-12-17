import { nextTick, ref, watch, type Ref } from 'vue'
import { scrollElementToMessage } from '../components/search/search-highlight'

/** 判定「用户上滑」时离底部的像素阈值（含一点容差，避免亚像素抖动） */
const NEAR_BOTTOM = 80
/**
 * 「确实到底」的容差：小于它就不再算离开底部。
 *
 * 与 NEAR_BOTTOM 分两档的原因：近底部（80px）只用来判定手势意图，而这里判的是
 * 物理上已经滚到 scrollHeight 末尾——此时用户不可能是「在看历史」，跟随必须恢复。
 * 移动端的触摸惯性滚动（fling）在抬手后还要继续派发几百毫秒 scroll，全部落在手势
 * 窗口之外；只靠窗口内的判定会让「回到最新」按钮停在一个已经贴底的视图上。
 */
const AT_BOTTOM_TOLERANCE = 2
/** scrollTop 向上移动超过该像素数才算主动上滑（容忍 1-2px 的回弹） */
const SCROLL_UP_TOLERANCE = 2
/**
 * 手势窗口：只有手势（滚轮/触摸/按键/鼠标按下）之后这段时间内派发的 scroll，
 * 才允许改变「是否跟随」。窗口外一切 scrollTop 位移都是布局产物——浏览器钳制、
 * 滚动锚定、兄弟面板挤压、内容塌陷——不得据此关闭跟随。
 */
const GESTURE_WINDOW_MS = 250
/** 两次自动定位的最小间隔：合并流式高频重排，降低与用户手势抢帧的概率 */
const FOLLOW_MIN_INTERVAL_MS = 50
/** 键盘上会滚动容器的按键（方向键 / 翻页 / 首尾 / 空格） */
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Spacebar'])
/** 其中向上翻的按键：与滚轮上滑等价，直接停止跟随 */
const SCROLL_UP_KEYS = new Set(['ArrowUp', 'PageUp', 'Home'])

/**
 * 对话区滚动控制器：主会话 / 边路任务 / 子代理共用同一套实现。
 *
 * 状态只有两个来源，不再从 scroll 事件反推意图：
 * - 用户手势（滚轮上滑、触摸下拉、键盘上翻、滚动条拖拽）→ 停止跟随；
 * - 用户手势结束时已回到近底部 → 恢复跟随；
 * - 显式动作（发送消息、点「回到最新」）→ resumeFollow()；
 * - 向上翻历史 → 记下视口顶上那一条；新内容插到它上面、以及正文随后撑高时，把 scrollTop 拉回来，停在这一页的末尾；
 * - 切回 Tab → restoreAfterActivate()：离开前正在跟随则贴底，已上滑则写回离开时的位置。
 *   基准和 scrollTop 只在仍处于这次切回时才写；onDeactivated 调用 cancelRestoreAfterActivate() 作废已排队的写回。
 *
 * 触发定位也不靠枚举事件，而是 ResizeObserver 观察容器与内容子元素的尺寸：
 * 队列面板/审批卡/软键盘压缩 clientHeight、流式文本/图片/工具卡片撑高内容，
 * 都会走到同一个 scheduleFollow()。
 */
export function useChatScroll(container: Ref<HTMLElement | undefined>, options: {
  loadOlder: () => Promise<boolean>
  canLoadOlder: () => boolean
  /** 搜索定位窗口：滚到底部时继续加载命中位置之后的轮次 */
  loadNewer?: () => Promise<boolean>
  canLoadNewer?: () => boolean
}) {
  const userScrolledUp = ref(false)
  let generation = 0
  /** 切回写回的代际。切走时递增，已排队的 rAF 不得再改基准或 scrollTop */
  let activateSerial = 0
  let restoring = false
  let loading = false
  let loadingNewer = false
  let programmatic = false
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let followRaf: number | undefined
  let followTimer: ReturnType<typeof setTimeout> | undefined
  let lastFollowAt = Number.NEGATIVE_INFINITY
  /** 最近一次用户手势的时间戳；初值 -Infinity 保证首帧 scroll 一律按布局处理 */
  let lastGestureAt = Number.NEGATIVE_INFINITY
  /**
   * 容器仍在文档中时记下的 scrollTop。KeepAlive 把面板移出文档后 clientHeight 变为 0，
   * 浏览器会把 scrollTop 清掉；切回时用这份记录写回，而不是读当时的 DOM。
   */
  let savedScrollTop = 0
  /** 容器已脱离文档：此后的 scrollTop 是布局清出来的，不能覆盖 savedScrollTop，也不能当作用户滑到顶 */
  let positionFrozen = false
  let resizeObserver: ResizeObserver | undefined
  let mutationObserver: MutationObserver | undefined

  // 上次 scroll 事件的 scrollTop / scrollHeight，仅用于手势窗口内的方向判定
  let lastScrollTop = -1
  let lastScrollHeight = -1
  /**
   * 上拉加载的锚点：加载前视口顶上那条。新消息插在它上面，Markdown / 图片随后把上方撑高时，
   * 按它相对视口的偏移把 scrollTop 拉回来。只补 scrollHeight 差会在正文还是空壳时就算完，
   * 视口就停在新一页的第一条。
   */
  let prependPin: { node: HTMLElement; offset: number } | null = null

  function releasePrependPin() {
    prependPin = null
  }

  function anchorViewportOffset(el: HTMLElement, node: HTMLElement): number | null {
    if (typeof el.getBoundingClientRect !== 'function' || typeof node.getBoundingClientRect !== 'function') return null
    return node.getBoundingClientRect().top - el.getBoundingClientRect().top
  }

  function pinConnected(el: HTMLElement, node: HTMLElement): boolean {
    if (node.isConnected === false) return false
    return typeof el.contains !== 'function' || el.contains(node)
  }

  /**
   * 这些节点排在轮次列表前面，上拉插入的历史不会把它往下推。
   * 锚在它们身上的话，正文撑高后视口仍停在新一页的第一条。
   */
  const PREPEND_CHROME = new Set([
    'local-target-banner',
    'history-loading',
    'older-retry-strip',
    'empty-state',
    'workspace-init-state',
    'history-error-state',
    'fork-preview-banner',
    'side-chat-loading',
    'side-chat-empty',
  ])

  function isPrependChrome(node: Element): boolean {
    const classList = (node as HTMLElement).classList
    if (!classList) return false
    for (const name of PREPEND_CHROME) {
      if (classList.contains(name)) return true
    }
    return false
  }

  /** 记下当前视口顶上的那条消息。已有锚点时不换，避免加载过程中把锚改到新一页的第一条。 */
  function pinPrependAnchor(el: HTMLElement) {
    if (prependPin) return
    if (typeof el.getBoundingClientRect !== 'function' || !el.children?.length) return
    const rootTop = el.getBoundingClientRect().top
    for (const child of Array.from(el.children)) {
      const node = child as HTMLElement
      if (isPrependChrome(node) || typeof node.getBoundingClientRect !== 'function') continue
      const rect = node.getBoundingClientRect()
      if (rect.bottom > rootTop + 1) {
        prependPin = { node, offset: rect.top - rootTop }
        return
      }
    }
  }

  /**
   * 把锚点拉回记下的视口偏移。返回 true 表示锚点仍有效（含已经对齐），
   * 调用方不得再按整段 scrollHeight 差补一次，否则上方撑高会被算两遍。
   */
  function restorePrependPin(): boolean {
    const pin = prependPin
    const el = container.value
    if (!pin || !el || disposed || positionFrozen || el.clientHeight <= 0) return false
    if (!userScrolledUp.value) {
      releasePrependPin()
      return false
    }
    if (!pinConnected(el, pin.node)) {
      releasePrependPin()
      return false
    }
    const offset = anchorViewportOffset(el, pin.node)
    if (offset == null) return false
    const delta = offset - pin.offset
    if (Math.abs(delta) <= 1) return true
    programmatic = true
    el.scrollTop += delta
    syncBaseline(el)
    if (el.clientHeight > 0) savedScrollTop = el.scrollTop
    requestAnimationFrame(() => {
      if (!disposed) programmatic = false
    })
    return true
  }

  /** 没有锚点节点时（测试桩 / 视口里还没有子元素）退回按高度差补一次。 */
  function compensateOlderLoad(el: HTMLElement, oldTop: number, oldHeight: number) {
    if (disposed || positionFrozen || !userScrolledUp.value) {
      if (!userScrolledUp.value) releasePrependPin()
      return
    }
    if (prependPin && restorePrependPin()) return
    const nextTop = oldTop + el.scrollHeight - oldHeight
    if (Math.abs(nextTop - el.scrollTop) <= 1) {
      syncBaseline(el)
      return
    }
    programmatic = true
    el.scrollTop = nextTop
    syncBaseline(el)
    if (el.clientHeight > 0) savedScrollTop = el.scrollTop
    requestAnimationFrame(() => {
      if (!disposed) programmatic = false
    })
  }

  /**
   * 用户自己滚了：接受新的阅读位置。锚点滚到视口上方说明已经回到更新的消息，放开锚点，
   * 免得之后的图片加载再把人拽回去。scrollTop 没变的 scroll 是布局产物，不能在这里吃掉撑高。
   */
  function trackPrependPinOnScroll(el: HTMLElement) {
    const pin = prependPin
    if (!pin) return
    if (!pinConnected(el, pin.node)) {
      releasePrependPin()
      return
    }
    const moved = lastScrollTop >= 0 ? el.scrollTop - lastScrollTop : 0
    if (Math.abs(moved) <= 1) return
    const offset = anchorViewportOffset(el, pin.node)
    if (offset == null || offset < -80) {
      releasePrependPin()
      return
    }
    pin.offset -= moved
  }

  function clearTimer() {
    clearTimeout(timer)
    timer = undefined
  }

  function distanceFromBottom(el: HTMLElement): number {
    return el.scrollHeight - el.scrollTop - el.clientHeight
  }

  function syncBaseline(el: HTMLElement) {
    lastScrollTop = el.scrollTop
    lastScrollHeight = el.scrollHeight
  }

  /** 只在容器有布局高度时记位置。高度为 0 说明面板已被 KeepAlive 藏起，此时的 scrollTop 不可信。 */
  function noteVisiblePosition(el: HTMLElement) {
    if (positionFrozen || el.clientHeight <= 0) return
    const layoutReset = !programmatic
      && performance.now() - lastGestureAt > GESTURE_WINDOW_MS
      && el.scrollTop === 0
      && savedScrollTop > 0
    if (layoutReset) return
    savedScrollTop = el.scrollTop
  }

  function freezePosition() {
    positionFrozen = true
    cancelScheduledFollow()
  }

  function cancelScheduledFollow() {
    if (followRaf != null) {
      cancelAnimationFrame(followRaf)
      followRaf = undefined
    }
    if (followTimer != null) {
      clearTimeout(followTimer)
      followTimer = undefined
    }
  }

  /**
   * 容器是否有可读的滚动区间：不足一屏、或只能滚一丁点时，不存在「上滑看历史」
   * 这回事，跟随标记点亮与否没有可见差别。阈值取 NEAR_BOTTOM 而不是 0，避免
   * 「内容比视口高 3px」这种实际滚不动的情形把按钮点亮后无从复位。
   */
  function hasScrollRange(el: HTMLElement): boolean {
    return el.scrollHeight - el.clientHeight > NEAR_BOTTOM
  }

  /** 停止跟随：手势上滑的唯一副作用，同时取消已经排队的定位帧 */
  function stopFollowing() {
    const el = container.value
    // 内容不足一屏：手势落在空白的滚动区间上，点了标记也永远不会再收到 scroll
    // 把它复位（图标永久残留）。此时跟随与否没有任何可见差别，直接忽略。
    if (el && el.clientHeight > 0 && !hasScrollRange(el)) return
    userScrolledUp.value = true
    cancelScheduledFollow()
  }

  /**
   * 布局变化后校准「是否还在底部」：已经在底部、或内容已不足一屏时，跟随本身
   * 没有可见差别，标记必须复位——否则「回到最新」按钮会挂在一个看得见底的视图上，
   * 而用户没有任何滚动可做（没有 scroll 事件，标记无从复位）。
   * 尺寸收缩（折叠工具卡、切换轮次上限、队列面板收起）走的就是这条路。
   */
  function reconcileFollowState() {
    if (!userScrolledUp.value || disposed || positionFrozen) return
    const el = container.value
    if (!el || el.clientHeight <= 0) return
    if (options.canLoadNewer?.()) return
    if (!hasScrollRange(el) || distanceFromBottom(el) <= AT_BOTTOM_TOLERANCE) {
      userScrolledUp.value = false
    }
  }

  /**
   * 真正写到底部；只在跟随中、且底部确实离开视口时才写。
   *
   * 判据不是「距底多少屏」：内容单帧暴涨（大工具卡 / 长 diff）时浏览器保持 scrollTop
   * 不变，距底距离会瞬间超过两屏——那恰恰是最需要跟随的场景。改为比较位置是否相对
   * 基准上移：内容在下方增长时 scrollTop 不动，只有用户真的把位置往上挪了才放弃补位。
   */
  function writeBottom() {
    const el = container.value
    if (!el || disposed || userScrolledUp.value || positionFrozen || el.clientHeight <= 0) return
    const dist = distanceFromBottom(el)
    if (dist <= 1) return
    if (lastScrollTop >= 0 && el.scrollTop < lastScrollTop - SCROLL_UP_TOLERANCE) return
    programmatic = true
    el.scrollTop = el.scrollHeight
    syncBaseline(el)
    savedScrollTop = el.scrollTop
    lastFollowAt = performance.now()
    requestAnimationFrame(() => {
      programmatic = false
    })
  }

  /** 尺寸变化的统一入口：rAF 合并 + 最小间隔，避免每帧强制布局 */
  function scheduleFollow() {
    if (disposed || userScrolledUp.value || positionFrozen) return
    if (followRaf != null || followTimer != null) return
    const wait = Math.max(0, FOLLOW_MIN_INTERVAL_MS - (performance.now() - lastFollowAt))
    if (wait === 0) {
      followRaf = requestAnimationFrame(() => {
        followRaf = undefined
        writeBottom()
      })
      return
    }
    followTimer = setTimeout(() => {
      followTimer = undefined
      scheduleFollow()
    }, wait)
  }

  function scrollToBottom() {
    const current = generation
    void nextTick(() => {
      requestAnimationFrame(() => {
        const el = container.value
        if (disposed || current !== generation || userScrolledUp.value || !el) return
        programmatic = true
        el.scrollTop = el.scrollHeight
        syncBaseline(el)
        if (el.clientHeight > 0) savedScrollTop = el.scrollTop
        lastFollowAt = performance.now()
        requestAnimationFrame(() => {
          if (current === generation) programmatic = false
        })
      })
    })
  }

  /**
   * 显式「恢复跟随」：发送消息、点「回到最新」等动作调用。
   * 与 scrollToBottom 的差别是它不信任当前的上滑状态——这些动作本身就代表
   * 用户要看最新内容，不能因为历史上一次（可能是布局引起的）误判继续停在原处。
   */
  function resumeFollow() {
    releasePrependPin()
    userScrolledUp.value = false
    positionFrozen = false
    scrollToBottom()
  }

  /** 切走页签：作废已排队、尚未写回的 restoreAfterActivate */
  function cancelRestoreAfterActivate() {
    activateSerial++
  }

  /**
   * KeepAlive 切回聊天页签。离开前正在跟随底部 → 贴到当前底部并继续跟随；
   * 离开前已上滑在看历史 → 写回离开时的 scrollTop，并保持暂停跟随。
   * 隐藏期间浏览器会清掉 scrollTop，所以读调用时记下的 savedScrollTop，不读切回瞬间的 DOM。
   * 清基准和写 scrollTop 都放在 rAF 里，并且先核对 activateSerial：切走后不得再改状态。
   */
  function restoreAfterActivate() {
    const serial = ++activateSerial
    const current = generation
    const top = savedScrollTop
    let layoutWaits = 0
    const apply = () => {
      // 卸载、切走，或被更新的会话恢复接管：冻结标记属于新的调用方，这里不能清。
      if (disposed || serial !== activateSerial || current !== generation) return
      const el = container.value
      if (!el || el.clientHeight <= 0) {
        // 仍在文档里但这一帧还没布局：再等一帧。切走后节点脱离文档，不再重试。
        if (el?.isConnected && layoutWaits++ < 4) {
          requestAnimationFrame(apply)
          return
        }
        // 容器这一帧不在，但这次恢复仍有效：解冻，避免永久卡住。
        positionFrozen = false
        return
      }
      resetScrollBaseline()
      programmatic = true
      el.scrollTop = userScrolledUp.value ? top : el.scrollHeight
      syncBaseline(el)
      savedScrollTop = el.scrollTop
      lastFollowAt = performance.now()
      positionFrozen = false
      requestAnimationFrame(() => {
        if (serial === activateSerial && current === generation) programmatic = false
      })
    }
    void nextTick(() => {
      requestAnimationFrame(apply)
    })
  }

  function beginRestore() {
    clearTimer()
    generation++
    restoring = true
    loading = true
    programmatic = false
    userScrolledUp.value = false
    lastScrollTop = -1
    lastScrollHeight = -1
    savedScrollTop = 0
    positionFrozen = false
    touchY = undefined
    releasePrependPin()
    cancelScheduledFollow()
    return generation
  }

  function settleRestore() {
    clearTimer()
    if (loading) return
    timer = setTimeout(() => {
      restoring = false
      scrollToBottom()
    }, 300)
  }

  function completeRestore(current: number) {
    if (disposed || current !== generation) return
    loading = false
    scrollToBottom()
    settleRestore()
  }

  function handleMarkdownRendered() {
    // 上拉历史的正文在这一拍才有高度。先把接缝拉回来，再决定要不要跟随底部。
    restorePrependPin()
    // 高亮/Markdown 可能晚于恢复窗口完成；尺寸变化本身由 ResizeObserver 兜底，
    // 这里只补一次调度（重复调用会被 scheduleFollow 合并）。
    scheduleFollow()
    if (restoring) settleRestore()
  }

  function markGesture() {
    lastGestureAt = performance.now()
  }

  /** 视口下方不足一屏时就补后续轮次，避免滚到截断处才看到空档 */
  function needsNewer(el: HTMLElement): boolean {
    return distanceFromBottom(el) < Math.max(NEAR_BOTTOM, el.clientHeight)
  }

  // 一次手势或定位最多自动再补几页，避免长会话在打开时把后面全部拉完
  const NEWER_FILL_PAGES = 4
  let newerChain = 0

  function requestNewer(fromUser = false) {
    if (loadingNewer || disposed || !options.loadNewer || !options.canLoadNewer?.()) return
    const el = container.value
    if (!el || el.clientHeight <= 0 || !needsNewer(el)) return
    if (!fromUser && newerChain >= NEWER_FILL_PAGES) return
    if (fromUser) newerChain = 0
    else newerChain += 1
    const anchorTop = el.scrollTop
    loadingNewer = true
    void options.loadNewer().then(async (loaded) => {
      loadingNewer = false
      if (disposed || loaded !== true) return
      await nextTick()
      const node = container.value
      // 新轮次接在列表末尾。浏览器的滚动锚定会把已经贴着旧底部的视口粘到新底部，
      // 看起来就像往下滑一下直接跳到最新。阅读历史时拉回加载前的位置。
      if (node && userScrolledUp.value && node.scrollTop > anchorTop + 1) {
        programmatic = true
        node.scrollTop = anchorTop
        syncBaseline(node)
        requestAnimationFrame(() => {
          if (!disposed) programmatic = false
        })
      }
      requestNewer(false)
    }).catch(() => {
      loadingNewer = false
    })
  }

  function handleWheel(event: WheelEvent) {
    // 双指缩放（ctrl+wheel）不是滚动，不能被当成上滑
    if (event.ctrlKey) return
    markGesture()
    if (event.deltaY < 0) stopFollowing()
    else if (event.deltaY > 0) requestNewer(true)
  }

  let touchY: number | undefined
  function handleTouchStart(event: TouchEvent) {
    markGesture()
    touchY = event.touches[0]?.clientY
  }
  function handleTouchMove(event: TouchEvent) {
    markGesture()
    const y = event.touches[0]?.clientY
    if (y != null && touchY != null && y > touchY) stopFollowing()
    touchY = y
  }

  /** 鼠标按下：覆盖中键自动滚动 / 拖拽选择等没有 wheel 事件的滚动来源 */
  function handlePointerDown() {
    markGesture()
  }

  /**
   * 键盘滚动：方向键 / PageUp / PageDown / Home / End / 空格同样会滚动容器并派发
   * scroll，但整个模块没有键位手势来源时，这些 scroll 会被当成布局产物——
   * 键盘用户既停不了跟随（视野被拽回底部），也到不了分页门槛（要求已上滑）。
   * 输入控件内的方向键不是滚动，组合键（Ctrl+Home 等）也不按滚动处理。
   */
  function handleKeyDown(event: KeyboardEvent) {
    if (!SCROLL_KEYS.has(event.key)) return
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const target = event.target as HTMLElement | null
    const tag = target?.tagName
    if (target?.isContentEditable || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
    markGesture()
    if (SCROLL_UP_KEYS.has(event.key)) stopFollowing()
    else if (event.key === 'ArrowDown' || event.key === 'PageDown' || event.key === 'End' || event.key === ' ' || event.key === 'Spacebar') {
      requestNewer(true)
    }
  }

  function handleScroll() {
    const el = container.value
    if (!el || disposed) return
    // 面板被 KeepAlive 移出文档：高度为 0，scrollTop 会被清掉，不代表滑到了顶部
    if (el.clientHeight <= 0) {
      freezePosition()
      return
    }
    if (positionFrozen) return
    // 程序写入与恢复期替换缓存产生的 scroll 不代表任何意图
    if (programmatic || (restoring && !userScrolledUp.value)) {
      syncBaseline(el)
      noteVisiblePosition(el)
      return
    }
    trackPrependPinOnScroll(el)
    // 真·贴底（与手势窗口无关）：触摸惯性滚动在抬手后仍会继续派发几百毫秒 scroll，
    // 这些事件全部落在窗口外；只靠窗口内判定会让「回到最新」按钮停在一个已经贴底的
    // 视图上，用户必须再多滑一下才消失。后面还有未加载的轮次时不恢复——那时的「到底」
    // 只是当前加载窗口的底，不是会话真正的末尾。
    if (userScrolledUp.value && distanceFromBottom(el) <= AT_BOTTOM_TOLERANCE && !options.canLoadNewer?.()) {
      userScrolledUp.value = false
    }
    // 只有手势窗口内的 scroll 才允许改变跟随状态；窗口外一律视为布局产物
    if (performance.now() - lastGestureAt <= GESTURE_WINDOW_MS) {
      const contentShrank = lastScrollHeight >= 0 && el.scrollHeight < lastScrollHeight - 2
      const contentGrew = lastScrollHeight >= 0 && el.scrollHeight > lastScrollHeight + 2
      if (lastScrollTop < 0) {
        // 无基准（容器重建 / 首帧）：按距底推断
        if (distanceFromBottom(el) >= NEAR_BOTTOM) stopFollowing()
      } else if (contentShrank) {
        // 内容塌陷（REST 回填 / roundLimit 截断）时浏览器会把 scrollTop 向下钳制，
        // 产生假的「位置上移」——必须先于方向判定排除，不能据此关闭跟随。
        if (userScrolledUp.value && distanceFromBottom(el) < NEAR_BOTTOM && !options.canLoadNewer?.()) {
          userScrolledUp.value = false
        }
      } else if (el.scrollTop < lastScrollTop - SCROLL_UP_TOLERANCE) {
        // 位置真的上移了（滚动条拖拽 / 键盘翻页），即便流式输出同时在撑高内容也要停止跟随
        stopFollowing()
      } else if (!contentGrew && distanceFromBottom(el) < NEAR_BOTTOM && !options.canLoadNewer?.()) {
        // 内容是刚接上的后续轮次时，距底变小不代表用户滑到了最新，不能据此恢复跟随
        userScrolledUp.value = false
      }
      // 后面还有未加载的轮次：离底部还有一屏就补上，并且不恢复跟随
      if (options.canLoadNewer?.() && needsNewer(el)) requestNewer(true)
    }
    syncBaseline(el)
    noteVisiblePosition(el)

    if (loading || !userScrolledUp.value || el.scrollTop > 120 || !options.canLoadOlder()) return
    // 没有手势、记下的位置还在中段，scrollTop 却是 0：这是重新插入文档时的复位，不是用户滑到顶
    if (el.scrollTop === 0 && savedScrollTop > 120 && performance.now() - lastGestureAt > GESTURE_WINDOW_MS) return
    const current = generation
    const oldHeight = el.scrollHeight
    const oldTop = el.scrollTop
    pinPrependAnchor(el)
    void options.loadOlder().then(async loaded => {
      await nextTick()
      if (!loaded || disposed || current !== generation || !userScrolledUp.value || container.value !== el) {
        // 人已经离开历史阅读才放开。失败或重复触发的空返回留着锚点，正文晚到仍能拉回。
        if (current === generation && !userScrolledUp.value) releasePrependPin()
        return
      }
      compensateOlderLoad(el, oldTop, oldHeight)
    })
  }

  function cancelRestore() {
    generation++
    clearTimer()
    restoring = false
    loading = false
    programmatic = false
    lastScrollTop = -1
    lastScrollHeight = -1
    savedScrollTop = 0
    positionFrozen = false
    releasePrependPin()
    cancelScheduledFollow()
  }

  /** 容器重建（中心态 → 会话态）后重新开始度量，避免拿旧容器的 scrollTop 当基准 */
  function resetScrollBaseline() {
    lastScrollTop = -1
    lastScrollHeight = -1
  }

  function scrollToMessage(messageId: string) {
    // 定位到某条历史消息 = 用户要看那一屏，后续内容增长不得把视野拽回底部
    if (messageId !== '') stopFollowing()
    const current = generation
    void nextTick(() => {
      if (disposed || current !== generation) return
      programmatic = true
      scrollElementToMessage(container.value, messageId)
      requestAnimationFrame(() => {
        if (current === generation) programmatic = false
      })
    })
  }

  // --- 尺寸观察：容器（clientHeight）+ 内容直接子元素（内容高度）---
  function observeTargets() {
    if (!resizeObserver) return
    const el = container.value
    if (!el) return
    resizeObserver.disconnect()
    resizeObserver.observe(el)
    for (const child of Array.from(el.children ?? [])) resizeObserver.observe(child)
  }

  function bindObservers() {
    unbindObservers()
    const el = container.value
    // 测试环境（node）没有 ResizeObserver / MutationObserver，静默降级为显式触发
    if (!el || typeof ResizeObserver === 'undefined') return
    resizeObserver = new ResizeObserver(() => {
      const el = container.value
      if (!el || el.clientHeight <= 0) {
        freezePosition()
        return
      }
      // 仍冻着：等 restoreAfterActivate 先写回阅读位置，避免这一帧把人拽到底
      if (positionFrozen) return
      restorePrependPin()
      reconcileFollowState()
      scheduleFollow()
    })
    observeTargets()
    if (typeof MutationObserver !== 'undefined') {
      mutationObserver = new MutationObserver(() => {
        // 子元素增删（新轮次 / 折叠块替换）后重新登记观察目标
        observeTargets()
        restorePrependPin()
        reconcileFollowState()
        scheduleFollow()
      })
      mutationObserver.observe(el, { childList: true })
    }
  }

  function unbindObservers() {
    resizeObserver?.disconnect()
    mutationObserver?.disconnect()
    resizeObserver = undefined
    mutationObserver = undefined
  }

  watch(container, () => {
    releasePrependPin()
    bindObservers()
    resetScrollBaseline()
  }, { flush: 'post', immediate: true })

  function dispose() {
    disposed = true
    activateSerial++
    unbindObservers()
    cancelRestore()
    cancelScheduledFollow()
  }

  return { userScrolledUp, scrollToBottom, resumeFollow, restoreAfterActivate, cancelRestoreAfterActivate, pauseFollow: stopFollowing, prefetchNewer: () => requestNewer(true), scrollToMessage, beginRestore, completeRestore,
    handleMarkdownRendered, handleWheel, handleTouchStart, handleTouchMove, handlePointerDown, handleKeyDown, handleScroll,
    cancelRestore, resetScrollBaseline, scheduleFollow, dispose }
}
