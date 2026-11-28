/**
 * browser-live-focus 纯函数回归（2026-11-28 多页混流修复）：焦点选举、切换迟滞、
 * 焦点页消失立即重选、非焦点移除不影响、活动表清空。
 * 本地跑 `node --test browser-live-focus.test.mjs`（与 browser-live-input.test.mjs 同模式）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFocusTracker, FOCUS_HYSTERESIS_MS } from './browser-live-focus.mjs';

test('首个活动页即焦点；无候选返回 null', () => {
  let t = 1000;
  const focus = createFocusTracker({ now: () => t });
  assert.equal(focus.current(), null);
  assert.equal(focus.mark('A'), 'A', 'mark 返回切换后的焦点');
  assert.equal(focus.current(), 'A');
});

test('迟滞窗口内保持旧焦点，窗口过后完成切换', () => {
  let t = 1000;
  const focus = createFocusTracker({ now: () => t });
  focus.mark('A'); // 首切，lastSwitchAt = 1000
  t = 1600; // 距上次切换 600ms < 1500ms
  focus.mark('B'); // B 更新（弹窗打开即重定向的高频抖动被迟滞吸收）
  assert.equal(focus.current(), 'A', '迟滞窗口内保持 A');
  t = 2600; // 距上次切换 1600ms ≥ 1500ms：任一次 current() 完成切换
  assert.equal(focus.current(), 'B');
});

test('焦点页消失立即重选（不受迟滞限制）；非焦点移除不影响焦点', () => {
  let t = 1000;
  const focus = createFocusTracker({ now: () => t });
  focus.mark('A');
  t = 1100;
  focus.mark('B'); // 迟滞内：焦点仍是 A，但 B 已在活动表
  assert.equal(focus.current(), 'A');
  focus.remove('A'); // 移除焦点页：立即重选 B（焦点没了必须选，不等迟滞）
  assert.equal(focus.current(), 'B');
  t = 1200;
  focus.mark('C'); // 迟滞内：焦点仍是 B
  focus.remove('C'); // 移除非焦点页：B 不动
  assert.equal(focus.current(), 'B');
});

test('旧页重新活动可重新当选（同样过迟滞）', () => {
  let t = 1000;
  const focus = createFocusTracker({ now: () => t });
  focus.mark('A');
  t = 3000; // 过迟滞
  focus.mark('B'); // current() 调用完成切换到 B（lastSwitchAt=3000）
  assert.equal(focus.current(), 'B');
  t = 3600; // 距切换 600ms：A 重新导航也先不切
  focus.mark('A');
  assert.equal(focus.current(), 'B');
  t = 4700; // 距切换 1700ms：切回 A
  assert.equal(focus.current(), 'A');
});

test('活动表清空返回 null（浏览器全部退出）', () => {
  const focus = createFocusTracker();
  focus.mark('A');
  focus.remove('A');
  assert.equal(focus.current(), null);
  assert.equal(focus.size(), 0);
});

test('同页重复 mark 幂等（活动时刻更新，焦点不变）', () => {
  let t = 1000;
  const focus = createFocusTracker({ now: () => t });
  focus.mark('A');
  t += 500;
  focus.mark('A');
  focus.mark('A');
  assert.equal(focus.current(), 'A');
  assert.equal(focus.size(), 1);
});

test('默认迟滞常量 1.5s', () => {
  assert.equal(FOCUS_HYSTERESIS_MS, 1500);
});
