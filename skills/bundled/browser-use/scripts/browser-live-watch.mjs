/**
 * 浏览器直播观看槽（按需推流技术方案 docs/plan/2026-11/2026-11-28-browser-live-on-demand-
 * streaming-technical-design.md §3 B 层 / §6.2）：独立于录制槽的第二个 consumer 槽，
 * 由两条链路的开关双源驱动——CLOUD 的 browser_live_suspend 帧、LOCAL 的 POST /watch。
 * 置/释走同一对 addConsumer/removeConsumer（与 recorder 槽同范式），幂等（重复置/释 no-op）。
 * 抽成零副作用模块：host.mjs 闭包不可直载，槽位逻辑单独 node --test（2026-11-28 方案 §9.2）。
 */

/**
 * @param {object} deps
 * @param {() => void} deps.addConsumer  consumers += 1 并重算采集开关
 * @param {() => void} deps.removeConsumer  consumers -= 1 并重算采集开关
 * @param {((...parts: unknown[]) => void)=} deps.log  host.log（挂起史观测口径，方案 §6.2.4）
 * @param {((reason: string) => void)=} deps.onHold  观看恢复边沿（0→1）回调：录制槽常驻时
 *   screencast 不会因 consumers 变化而重启，CDP 又只在画面变化时出帧——静态页面会让新观众
 *   永远停在「直播已连接，等待画面…」。host 在此强制重采一帧（2026-12-03 会话 3661）。
 */
export function createWatchSlot({ addConsumer, removeConsumer, log, onHold }) {
  let held = false;
  return {
    get held() { return held; },
    /** 持有观看槽（观看恢复）：已持有时 no-op。 */
    hold(reason) {
      if (held) return false;
      held = true;
      log?.(`watch slot hold (${reason})`);
      addConsumer();
      onHold?.(reason);
      return true;
    },
    /** 释放观看槽（零观看挂起）：未持有时 no-op。录制槽独立计数，释放不影响录制续采。 */
    release(reason) {
      if (!held) return false;
      held = false;
      log?.(`watch slot release (${reason})`);
      removeConsumer();
      return true;
    },
  };
}

/**
 * SSE consumer 槽桥（方案 §4.4「SSE 连接不再自动 addConsumer」+ 评审 P1-2 的旧 hub 兼容）：
 * 「旧 hub + 新 sidecar」象限下旧 hub 永不发 /watch——裸删 SSE 自动持槽会让 LOCAL 直播全灭。
 * 因此默认仍自动持槽（今天行为）；首个 /watch 请求到达即证明 hub 已升级，此后释放全部
 * SSE 槽且不再自动持有，采集改由观看槽独占驱动（新 hub 的 started/SSE 重连对账会补发
 * watch=true，观看中不断流）。
 *
 * @param {object} deps
 * @param {() => void} deps.addConsumer
 * @param {() => void} deps.removeConsumer
 */
export function createSseConsumerBridge({ addConsumer, removeConsumer }) {
  const releases = new Set();
  let driven = false;
  return {
    /** /live 新连接：未升级模式（尚未收到过 /watch）自动持槽；返回断开时的释放函数。 */
    attach() {
      let held = !driven;
      if (held) addConsumer();
      const release = () => {
        if (!held) return;
        held = false;
        removeConsumer();
      };
      releases.add(release);
      return () => {
        release();
        releases.delete(release);
      };
    },
    /** 升级翻转：释放全部 SSE 槽并停止自动持有（幂等）。 */
    watchDriven() {
      if (driven) return;
      driven = true;
      for (const release of [...releases]) release();
    },
    get driven() { return driven; },
  };
}

/**
 * 重连补发 started 的候选选取（2026-11-29 挂起断连修复）：
 * runner WS 瞬断 >5s 后端即合成 runner_exit 并清空 browserLiveStates；重连后 started
 * 原本靠「下一帧 / 新 page attach」补发——零观看挂起中既无帧也无 attach，状态永久空窗
 * （客户端订阅只收 absent：chip 灰点、Tab 死态，而浏览器与 Agent 轮询其实都活着）。
 * connected 回执时若仍有活浏览器，就立刻按本函数选出的条目补发 started。
 * 选取口径：跳过 stopping（收尾中）；跳过 !alive（CDP 已断，2s 轮询会广播 browser_exit
 * 兜底，不为将死浏览器发幽灵 started）；pageUrl 取该浏览器最近 attach 的页面（Map 有序），
 * 无页面时空串（与 attach 路径一致，客户端 ingest 容忍宽高 0 / 页面空串）。
 * @param {Map<string, {alive?: boolean, stopping?: boolean, pages?: Map<string, {url?: string}>}>} browsers
 * @returns {{cliSession: string, pageUrl: string} | null}
 */
export function pickStartedReannounce(browsers) {
  for (const [cliSession, entry] of browsers) {
    if (entry?.stopping) continue;
    if (entry?.alive === false) continue;
    let pageUrl = '';
    for (const page of entry?.pages?.values() ?? []) {
      if (page?.url) pageUrl = page.url;
    }
    return { cliSession, pageUrl };
  }
  return null;
}
