/**
 * browser-live-input —— 协作输入注入核心（技术方案 2026-11-27 §5，零 npm 依赖）。
 *
 * 从 browser-live-host.mjs 抽出的可测模块：校验矩阵（§4 约束）、每 cliSession 限速桶、
 * 路由与 CDP 注入计划。host 注入 cdpCall / browsers 结构 / log 装配 applyInput；
 * 测试注入 fake 直接断言（方案 §13「直载模式」）。
 *
 * 隐私纪律（D7）：本模块与宿主的日志只允许事件计数与 CDP target id——
 * 绝不打坐标与文本内容（按键可能含密码）。
 */

export const INPUT_MAX_EVENTS = 32;
export const INPUT_MAX_TEXT = 1000;
/** 每 cliSession 事件数限速（§5.2）：客户端自限 ≤50/s（D12），这里是滥用防护 */
export const INPUT_RATE_PER_SEC = 60;
/** 触点数上限（CDP dispatchTouchEvent 同口径） */
export const INPUT_MAX_TOUCH_POINTS = 5;

/**
 * 画质档位参数表：索引即「画质」旋钮档位（0 = 高清，1 = 标清，2 = 流畅，3 = 超清），
 * 同时是 legacy `{level}` 单形态的参数源。旧索引不重排，超清仅新采集端支持。
 * 「帧率」旋钮不绑定档位——resolveQualityParams 按用户所选 fps 直接换算 intervalMs。
 * host 收 browser_live_quality / POST /quality 后重发 Page.startScreencast（CDP 支持
 * 直接覆盖参数）+ emitFrame 节流间隔改用解析结果。
 */
export const QUALITY_LEVELS = [
  { jpegQuality: 60, maxWidth: 1280, maxHeight: 720, legacyIntervalMs: 250 },
  { jpegQuality: 45, maxWidth: 960, maxHeight: 540, legacyIntervalMs: 400 },
  { jpegQuality: 30, maxWidth: 640, maxHeight: 360, legacyIntervalMs: 700 },
  { jpegQuality: 75, maxWidth: 1920, maxHeight: 1080, legacyIntervalMs: 500 },
];

/** 帧率旋钮可选档（fps）：与 contracts BrowserFpsLevel 同源，严格锁定、无输入提帧。 */
export const FPS_LEVELS = [4, 8, 12];

/**
 * 画质/帧率控制载荷解析（双形态，常开协作方案 2026-11-28）：非法返回 null（整包丢弃，静默）。
 * 优先新形态 `{ quality, fps }`（双旋钮手动档）；否则 legacy `{ level }`；
 * intervalMs：新形态 = 1000/fps，legacy = 该档 legacyIntervalMs。两形态都不合法 → null。
 */
export function resolveQualityParams(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const preset = Number.isInteger(payload.quality) && payload.quality >= 0 && payload.quality < QUALITY_LEVELS.length
    ? payload.quality
    : null;
  const fps = Number.isInteger(payload.fps) && FPS_LEVELS.includes(payload.fps) ? payload.fps : null;
  if (preset != null && fps != null) {
    const q = QUALITY_LEVELS[preset];
    return { jpegQuality: q.jpegQuality, maxWidth: q.maxWidth, maxHeight: q.maxHeight, intervalMs: Math.round(1000 / fps) };
  }
  const level = Number.isInteger(payload.level) && payload.level >= 0 && payload.level < QUALITY_LEVELS.length
    ? payload.level
    : null;
  if (level != null) {
    const q = QUALITY_LEVELS[level];
    return { jpegQuality: q.jpegQuality, maxWidth: q.maxWidth, maxHeight: q.maxHeight, intervalMs: q.legacyIntervalMs };
  }
  return null;
}

const COORD_MIN = -100;
const COORD_MAX = 100000;
const VKC_MAX = 0xffff;
const MODS_MAX = 0xff;

function isCoord(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= COORD_MIN && v <= COORD_MAX;
}

function isMods(v) {
  return v == null || (Number.isInteger(v) && v >= 0 && v <= MODS_MAX);
}

/** 触点数组校验（§16.2）：≤5 点、id ∈ [1,5] 不重复、坐标有界；touchEnd/touchCancel 允许空数组（= 全部释放）。 */
function validTouchPoints(points, type) {
  if (!Array.isArray(points) || points.length > INPUT_MAX_TOUCH_POINTS) return false;
  if ((type === 'touchStart' || type === 'touchMove') && points.length === 0) return false;
  const seen = new Set();
  for (const p of points) {
    if (!p || typeof p !== 'object') return false;
    if (!isCoord(p.x) || !isCoord(p.y)) return false;
    if (!Number.isInteger(p.id) || p.id < 1 || p.id > INPUT_MAX_TOUCH_POINTS) return false;
    if (seen.has(p.id)) return false;
    seen.add(p.id);
  }
  return true;
}

/**
 * 校验一整批（§4 约束，后端与 sidecar 双侧同矩阵）：非法返回 null（整批丢弃，静默——
 * 洪泛防护优先于可观测性）。合法返回规整后的 { targetId, events }。
 */
export function validInputBatch(data) {
  if (!data || typeof data !== 'object') return null;
  const events = data.events;
  if (!Array.isArray(events) || events.length === 0 || events.length > INPUT_MAX_EVENTS) return null;
  let targetId = data.targetId;
  if (targetId == null) targetId = null;
  else if (typeof targetId !== 'string' || targetId.length > 128) return null;
  for (const e of events) {
    if (!e || typeof e !== 'object') return null;
    switch (e.type) {
      case 'mouseMoved':
        if (!isCoord(e.x) || !isCoord(e.y)) return null;
        break;
      case 'mousePressed':
      case 'mouseReleased':
        if (!isCoord(e.x) || !isCoord(e.y)) return null;
        if (e.button !== 'left' && e.button !== 'right' && e.button !== 'middle') return null;
        if (!Number.isInteger(e.clickCount) || e.clickCount < 1 || e.clickCount > 3) return null;
        if (!isMods(e.modifiers)) return null;
        break;
      case 'mouseWheel':
        if (!isCoord(e.x) || !isCoord(e.y)) return null;
        if (!Number.isFinite(e.deltaX) || Math.abs(e.deltaX) > COORD_MAX) return null;
        if (!Number.isFinite(e.deltaY) || Math.abs(e.deltaY) > COORD_MAX) return null;
        if (!isMods(e.modifiers)) return null;
        break;
      case 'keyDown':
      case 'keyUp':
        if (typeof e.key !== 'string' || e.key.length > 64) return null;
        if (typeof e.code !== 'string' || e.code.length > 64) return null;
        if (!Number.isInteger(e.windowsVirtualKeyCode)
          || e.windowsVirtualKeyCode < 0 || e.windowsVirtualKeyCode > VKC_MAX) return null;
        if (!isMods(e.modifiers)) return null;
        break;
      case 'char':
      case 'insertText':
        if (typeof e.text !== 'string' || e.text.length === 0 || e.text.length > INPUT_MAX_TEXT) return null;
        break;
      case 'touchStart':
      case 'touchMove':
      case 'touchEnd':
      case 'touchCancel':
        if (!validTouchPoints(e.points, e.type)) return null;
        if (!isMods(e.modifiers)) return null;
        break;
      case 'reload':
        // 无参数导航命令（刷新当前页）：无坐标/按键/文本可校验，显式放行；未知类型仍走 default 拒绝。
        break;
      default:
        return null;
    }
  }
  return { targetId, events };
}

/**
 * 每 cliSession 令牌桶（§5.2）：取走 n 个令牌，桶不足整批拒绝（批原子性——
 * 不部分注入，避免半批事件造成 mousedown 无 mouseup 的按压卡死）。
 */
export function createInputRateLimiter({
  ratePerSecond = INPUT_RATE_PER_SEC,
  burst = INPUT_RATE_PER_SEC,
  now = Date.now,
} = {}) {
  const buckets = new Map();
  return {
    allow(key, n) {
      const t = now();
      const b = buckets.get(key) ?? { tokens: burst, last: t };
      b.tokens = Math.min(burst, b.tokens + ((t - b.last) / 1000) * ratePerSecond);
      b.last = t;
      if (b.tokens < n) {
        buckets.set(key, b);
        return false;
      }
      b.tokens -= n;
      buckets.set(key, b);
      return true;
    },
    clear(key) { buckets.delete(key); },
  };
}

/**
 * 事件 → CDP 注入计划（纯映射，无副作用）：mouse 系走 Input.dispatchMouseEvent
 * （pressed/released/wheel 携带 modifiers，D10），keyDown/keyUp 走 rawKeyDown/keyUp，
 * char 走 dispatchKeyEvent type=char，insertText 走 Input.insertText，
 * touch 系走 Input.dispatchTouchEvent（§16.2：touchPoints 与契约同形）。
 */
export function inputDispatchPlan(e) {
  if (e.type === 'mouseMoved' || e.type === 'mousePressed' || e.type === 'mouseReleased' || e.type === 'mouseWheel') {
    const params = { type: e.type, x: e.x, y: e.y };
    if (e.type === 'mousePressed' || e.type === 'mouseReleased') {
      params.button = e.button;
      params.clickCount = e.clickCount;
    }
    if (e.type === 'mouseWheel') {
      params.deltaX = e.deltaX;
      params.deltaY = e.deltaY;
    }
    if (e.modifiers != null) params.modifiers = e.modifiers;
    return { method: 'Input.dispatchMouseEvent', params };
  }
  if (e.type === 'keyDown' || e.type === 'keyUp') {
    const params = {
      type: e.type === 'keyDown' ? 'rawKeyDown' : 'keyUp',
      key: e.key,
      code: e.code,
      windowsVirtualKeyCode: e.windowsVirtualKeyCode,
    };
    if (e.modifiers != null) params.modifiers = e.modifiers;
    return { method: 'Input.dispatchKeyEvent', params };
  }
  if (e.type === 'char') {
    return { method: 'Input.dispatchKeyEvent', params: { type: 'char', text: e.text } };
  }
  if (e.type === 'touchStart' || e.type === 'touchMove' || e.type === 'touchEnd' || e.type === 'touchCancel') {
    const params = {
      type: e.type,
      touchPoints: e.points.map((p) => ({ x: p.x, y: p.y, id: p.id })),
    };
    if (e.modifiers != null) params.modifiers = e.modifiers;
    return { method: 'Input.dispatchTouchEvent', params };
  }
  if (e.type === 'reload') {
    // 浏览器级刷新：不能用 F5/Ctrl+R 按键模拟（Input.dispatchKeyEvent 只进页面渲染器，
    // 到不了浏览器进程的刷新命令），必须走 Page.reload（与 Puppeteer/Playwright 的 reload 同路）。
    // ignoreCache:false = 普通刷新（允许缓存校验）；Page 域在该 page session 已随 screencast 可用。
    return { method: 'Page.reload', params: { ignoreCache: false } };
  }
  return { method: 'Input.insertText', params: { text: e.text } };
}

/**
 * 组装 applyInput(data)（§5.2 注入流程）：
 * 1. 校验（§4 约束）→ 2. 路由（优先 targetId 全局命中，否则最近出帧页）→
 * 3. 每 cliSession 限速 → 4. 逐事件注入 CDP。
 * （定向提帧率已随常开协作方案删除：帧率严格锁定为用户所选档，输入不再影响采集节拍。）
 *
 * deps：
 * - browsers：Map<cliSession, { pages: Map<targetId, { sessionId, ... }> }>（host 结构）
 * - getLastActiveFrame()：{ cliSession, targetId } | null（Page.screencastFrame 处维护）
 * - cdpCall(entry, method, params, sessionId)
 * - rateLimiter：createInputRateLimiter 实例（跨批持有）
 * - log：只允许计数级日志（D7 隐私纪律）
 * 返回注入的事件数（非法/限速/无路由返回 0）。
 */
export function createInputApplier({
  browsers,
  getLastActiveFrame,
  cdpCall,
  rateLimiter,
  log = () => {},
} = {}) {
  return function applyInput(data) {
    const batch = validInputBatch(data);
    if (!batch) return 0;
    let cliSession = null;
    let page = null;
    if (batch.targetId) {
      for (const [cs, entry] of browsers) {
        const p = entry?.pages?.get?.(batch.targetId);
        if (p) { cliSession = cs; page = p; break; }
      }
    }
    if (!page) {
      const last = getLastActiveFrame?.() ?? null;
      if (last && browsers.has(last.cliSession)) {
        const p = browsers.get(last.cliSession)?.pages?.get(last.targetId);
        if (p) { cliSession = last.cliSession; page = p; }
      }
    }
    if (!page) return 0;
    if (rateLimiter && !rateLimiter.allow(String(cliSession), batch.events.length)) {
      log(`input rate-limited cliSession=${cliSession} events=${batch.events.length}`);
      return 0;
    }
    const entry = browsers.get(cliSession);
    for (const e of batch.events) {
      const plan = inputDispatchPlan(e);
      cdpCall(entry, plan.method, plan.params, page.sessionId);
    }
    log(`input cliSession=${cliSession} target=${batch.targetId ?? 'auto'} events=${batch.events.length}`);
    return batch.events.length;
  };
}
