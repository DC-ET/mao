/**
 * browser-live-focus —— 直播焦点页选举（2026-11-28 反馈修复，零 npm 依赖）。
 *
 * 问题：sidecar auto-attach 浏览器内全部 page target 并各自开 screencast，所有页面的
 * 帧混流下发；后台页（动画 / 轮询 / 广告）持续 repaint 会把画面从 Agent 正在操作的
 * 页面上抢走，直播画面在多个页面间来回闪切。
 *
 * 方案：全局只有「焦点页」推流（跨 cliSession 单流，与「用户看到最近活跃的画面」的
 * 设计意图一致）。焦点按操作驱动选举——新开页（attach）、URL 变化（agent 导航）、
 * 协作输入路由都算活动信号；帧产生不算（动画页无法与真实操作区分）。切换带迟滞，
 * 防止弹窗打开即重定向之类的高频抖动。
 */
export const FOCUS_HYSTERESIS_MS = 1500;

/**
 * createFocusTracker：焦点选举（key 由宿主拼，建议 `${cliSession}\t${targetId}`）。
 * mark / remove 全部 O(1)；current() 重算焦点（调用方在活动信号后同步 screencast）。
 */
export function createFocusTracker({ hysteresisMs = FOCUS_HYSTERESIS_MS, now = Date.now } = {}) {
  /** key -> 最近活动时刻 */
  const activity = new Map();
  let current = null;
  let lastSwitchAt = 0;

  function elect() {
    if (activity.size === 0) {
      current = null;
      return current;
    }
    // 候选 = 活动最新的页
    let candidate = null;
    let candidateAt = -Infinity;
    for (const [key, at] of activity) {
      if (at > candidateAt) { candidate = key; candidateAt = at; }
    }
    if (candidate === current) return current;
    // 迟滞：焦点切换须距上次切换 ≥ hysteresisMs——切换窗口内保持现状，过后任一次
    // current() 调用（活动信号后的 sync）即完成切换
    if (current != null && now() - lastSwitchAt < hysteresisMs) return current;
    current = candidate;
    lastSwitchAt = now();
    return current;
  }

  return {
    /** 活动信号（attach / 导航 / 输入路由）。 */
    mark(key, at) {
      activity.set(key, at ?? now());
      return elect();
    },
    /** 页 / 浏览器消失：焦点被移除时立即重选（不受迟滞限制——焦点没了必须选）。 */
    remove(key) {
      activity.delete(key);
      if (current === key) {
        current = null;
        lastSwitchAt = 0;
      }
      return elect();
    },
    /** 当前焦点（含迟滞判定；无候选返回 null）。 */
    current: elect,
    /** 测试 / 调试：活动表大小。 */
    size: () => activity.size,
  };
}
