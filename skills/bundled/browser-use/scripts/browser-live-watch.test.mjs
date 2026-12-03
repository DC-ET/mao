import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWatchSlot, createSseConsumerBridge, pickStartedReannounce } from './browser-live-watch.mjs';

/** fake consumers 计数：与 host.mjs 的 addConsumer/removeConsumer 同口径（可负数即 bug）。 */
function rig() {
  let consumers = 0;
  const events = [];
  const slot = createWatchSlot({
    addConsumer: () => { consumers += 1; events.push(['add', consumers]); },
    removeConsumer: () => { consumers -= 1; events.push(['remove', consumers]); },
    log: (...parts) => events.push(['log', parts.join(' ')]),
  });
  return { slot, consumers: () => consumers, events };
}

test('hold/release 幂等：重复置/释只动一次计数（方案 §9.2）', () => {
  const { slot, consumers } = rig();
  assert.equal(slot.held, false);
  assert.equal(slot.hold('resume'), true);
  assert.equal(slot.hold('resume-again'), false, '重复持有 no-op');
  assert.equal(slot.held, true);
  assert.equal(consumers(), 1);
  assert.equal(slot.release('suspend'), true);
  assert.equal(slot.release('suspend-again'), false, '重复释放 no-op');
  assert.equal(slot.held, false);
  assert.equal(consumers(), 0);
});

test('onHold 边沿：仅 0→1 触发（观看恢复重采），重复 hold 不重复触发', () => {
  let consumers = 0;
  const holds = [];
  const slot = createWatchSlot({
    addConsumer: () => { consumers += 1; },
    removeConsumer: () => { consumers -= 1; },
    onHold: (reason) => holds.push(reason),
  });
  assert.equal(slot.hold('resume'), true);
  assert.deepEqual(holds, ['resume']);
  assert.equal(slot.hold('hub_watch'), false, '已持有：不重复触发');
  assert.deepEqual(holds, ['resume']);
  slot.release('suspend');
  slot.hold('resume');
  assert.deepEqual(holds, ['resume', 'resume'], '释放后再次恢复：重新触发');
  assert.equal(consumers, 1, 'consumer 计数与 hold/release 一致');
});

test('onHold 可选：不传的旧调用方照常 hold（不影响既有轻量用例）', () => {
  const slot = createWatchSlot({ addConsumer: () => {}, removeConsumer: () => {} });
  assert.equal(slot.hold('resume'), true);
  assert.equal(slot.release('suspend'), true);
});

test('双源驱动同一槽：suspend 帧（CLOUD）与 /watch（LOCAL）交替置/释保持账目一致', () => {
  const { slot, consumers } = rig();
  // CLOUD resume
  slot.hold('resume');
  assert.equal(consumers(), 1);
  // LOCAL 重复 watch=true：幂等
  assert.equal(slot.hold('hub_watch'), false);
  assert.equal(consumers(), 1);
  // CLOUD suspend
  slot.release('suspend');
  assert.equal(consumers(), 0);
  // LOCAL unwatch=false 重复释放：幂等
  assert.equal(slot.release('hub_unwatch'), false);
  assert.equal(consumers(), 0);
  // LOCAL 再开
  slot.hold('hub_watch');
  assert.equal(consumers(), 1);
  assert.equal(slot.held, true);
});

test('录制槽在场时释放观看槽不归零 consumers（录制优先，方案目标 4）', () => {
  let consumers = 1; // recorder 槽先占一个
  const slot = createWatchSlot({
    addConsumer: () => { consumers += 1; },
    removeConsumer: () => { consumers -= 1; },
  });
  slot.hold('resume');
  assert.equal(consumers, 2);
  slot.release('suspend');
  assert.equal(consumers, 1, '录制槽仍在，采集不因观看槽释放而停止');
});

test('log 记录置/释原因（host.log 挂起史观测口径，方案 §6.2.4）', () => {
  const { slot, events } = rig();
  slot.hold('resume');
  slot.release('suspend');
  const logs = events.filter(([kind]) => kind === 'log').map(([, text]) => text);
  assert.deepEqual(logs, ['watch slot hold (resume)', 'watch slot release (suspend)']);
});

// ---------- SSE 槽桥（方案 §4.4「SSE 不再自动计 consumer」+ 评审 P1-2 旧 hub 兼容） ----------

function rigBridge() {
  let consumers = 0;
  const bridge = createSseConsumerBridge({
    addConsumer: () => { consumers += 1; },
    removeConsumer: () => { consumers -= 1; },
  });
  return { bridge, consumers: () => consumers };
}

test('SSE 槽桥：旧 hub 模式（未收到 /watch）连接自动持槽、断开释放（今天行为）', () => {
  const { bridge, consumers } = rigBridge();
  const detach1 = bridge.attach();
  assert.equal(consumers(), 1);
  const detach2 = bridge.attach();
  assert.equal(consumers(), 2, '第二条 SSE 连接同样自动持槽');
  detach1();
  assert.equal(consumers(), 1);
  detach2();
  assert.equal(consumers(), 0);
  detach1();
  assert.equal(consumers(), 0, '重复释放幂等');
  assert.equal(bridge.driven, false);
});

test('SSE 槽桥：首个 /watch 请求后释放全部 SSE 槽且不再自动持有（hub 升级证明，方案 §4.4）', () => {
  const { bridge, consumers } = rigBridge();
  const detach1 = bridge.attach();
  const detach2 = bridge.attach();
  assert.equal(consumers(), 2);

  bridge.watchDriven();
  assert.equal(consumers(), 0, '升级瞬间释放全部 SSE 槽');
  assert.equal(bridge.driven, true);

  detach1();
  detach2();
  assert.equal(consumers(), 0, '释放幂等');

  const detach3 = bridge.attach();
  assert.equal(consumers(), 0, '升级后新 SSE 连接不再自动持槽（采集由观看槽驱动）');
  detach3();
  assert.equal(consumers(), 0);
  bridge.watchDriven();
  assert.equal(bridge.driven, true, '翻转幂等');
});

test('SSE 槽桥 + 观看槽接力：watch=true 先持槽再释放桥槽，consumers 不经过 0', () => {
  let consumers = 0;
  const trace = [];
  const bridge = createSseConsumerBridge({
    addConsumer: () => { consumers += 1; trace.push(consumers); },
    removeConsumer: () => { consumers -= 1; trace.push(consumers); },
  });
  const slot = createWatchSlot({
    addConsumer: () => { consumers += 1; trace.push(consumers); },
    removeConsumer: () => { consumers -= 1; trace.push(consumers); },
  });
  const detach = bridge.attach(); // SSE 自动持槽 → 1
  assert.equal(consumers, 1);
  // hub watch=true 的顺序（host.mjs /watch 路由）：hold → watchDriven
  slot.hold('hub_watch');
  bridge.watchDriven();
  detach();
  assert.equal(consumers, 1, '观看槽接管，采集不经历 0');
  assert.deepEqual(trace, [1, 2, 1]);
});

// ---------- pickStartedReannounce（2026-11-29 挂起断连修复） ----------

test('pickStartedReannounce：取首个活浏览器与其最近 attach 页面 url', () => {
  const browsers = new Map([
    ['default', {
      alive: true,
      pages: new Map([
        ['t1', { url: 'https://a.example/login' }],
        ['t2', { url: 'https://a.example/home' }],
      ]),
    }],
  ]);
  assert.deepEqual(pickStartedReannounce(browsers), {
    cliSession: 'default',
    pageUrl: 'https://a.example/home',
  });
});

test('pickStartedReannounce：跳过 stopping 与 CDP 已断条目（不为将死浏览器发幽灵 started）', () => {
  const browsers = new Map([
    ['stopping-one', { alive: true, stopping: true, pages: new Map([['t', { url: 'https://x' }]]) }],
    ['dead-one', { alive: false, pages: new Map([['t', { url: 'https://y' }]]) }],
    ['default', { alive: true, pages: new Map([['t', { url: 'https://z' }]]) }],
  ]);
  assert.deepEqual(pickStartedReannounce(browsers), { cliSession: 'default', pageUrl: 'https://z' });
});

test('pickStartedReannounce：无页面 url / 无活浏览器 → 空串页与 null', () => {
  const withEmptyPages = new Map([['default', { alive: true, pages: new Map() }]]);
  assert.deepEqual(pickStartedReannounce(withEmptyPages), { cliSession: 'default', pageUrl: '' });
  const malformed = new Map([['default', { alive: true }]]);
  assert.deepEqual(pickStartedReannounce(malformed), { cliSession: 'default', pageUrl: '' });
  assert.equal(pickStartedReannounce(new Map()), null);
});
