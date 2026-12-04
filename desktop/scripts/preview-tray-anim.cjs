'use strict'

/**
 * 托盘书写动画本地预览：不用打包/部署，浏览器里按真实帧间隔循环播放菜单栏帧。
 * 运行：node scripts/preview-tray-anim.cjs [输出.html] [对比帧目录] [对比帧间隔ms]
 * 对比目录放另一套 tray-icon-mac-run-N@2x.png（如改前的旧资产），新旧并排各按自己的节奏播。
 * 当前帧数/帧间隔读 electron/tray.cjs，和菜单栏实际播放一致；帧取 @2x 放大看细节。
 * 想看真实菜单栏：npm run dev:electron 起开发壳后，DevTools 里调
 * window.electronAPI.desktopTrayActivity(true) 即开始书写，false 停。
 */

const fs = require('fs')
const os = require('os')
const path = require('path')

const assetsDir = path.join(__dirname, '..', 'electron', 'assets')
const traySrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'tray.cjs'), 'utf8')
const count = Number(/RUN_FRAME_COUNT = (\d+)/.exec(traySrc)?.[1])
const ms = Number(/RUN_FRAME_MS = (\d+)/.exec(traySrc)?.[1])
if (!count || !ms) throw new Error('读不到 tray.cjs 的 RUN_FRAME_COUNT / RUN_FRAME_MS')

function framesFrom(dir, limit) {
  const list = []
  for (let i = 0; i < limit; i++) {
    const file = path.join(dir, `tray-icon-mac-run-${i}@2x.png`)
    if (!fs.existsSync(file)) break
    list.push('data:image/png;base64,' + fs.readFileSync(file).toString('base64'))
  }
  if (list.length === 0) throw new Error(`目录里没有书写帧: ${dir}`)
  return list
}

const current = framesFrom(assetsDir, count)
if (current.length !== count) throw new Error(`资产帧数 ${current.length} 与 tray.cjs 的 ${count} 不一致，先跑 gen-tray-icons.cjs`)
const compareDir = process.argv[3]
const compare = compareDir ? framesFrom(compareDir, 64) : null
const compareMs = Number(process.argv[4]) || 175
const out = process.argv[2] || path.join(os.tmpdir(), 'tray-anim-preview.html')

const strips = [
  { label: `当前资产 · ${current.length} 帧 × ${ms}ms（一圈 ${(current.length * ms) / 1000}s）`, frames: current, ms },
  ...(compare ? [{ label: `对比 · ${compare.length} 帧 × ${compareMs}ms（一圈 ${(compare.length * compareMs) / 1000}s）`, frames: compare, ms: compareMs }] : []),
]

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>托盘书写动画预览</title>
<style>
  body { font: 14px/1.6 -apple-system, "PingFang SC", sans-serif; margin: 24px; background: #fafafa; color: #222; }
  h1 { font-size: 18px; } h2 { font-size: 14px; margin: 18px 0 6px; font-weight: 600; }
  .controls { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; margin: 12px 0; }
  .controls input[type=range] { width: 260px; }
  .bar, .zoom { background: #3a5a4a; border-radius: 6px; display: flex; align-items: center; }
  .bar { height: 26px; padding: 0 10px; gap: 14px; }
  .bar img { height: 22px; width: 22px; }
  .bar .neighbor { color: rgba(255,255,255,.85); font-size: 13px; }
  .zoom { margin-top: 6px; padding: 8px 10px; }
  .zoom img { height: 88px; width: 88px; image-rendering: pixelated; }
  body.light .bar, body.light .zoom { background: #ececec; }
  body.light .bar .neighbor { color: rgba(0,0,0,.75); }
  .frame { font-variant-numeric: tabular-nums; color: #666; margin-left: 8px; }
  .hint { color: #666; font-size: 13px; }
  code { background: #eee; padding: 1px 5px; border-radius: 4px; }
</style>
</head>
<body>
<h1>托盘书写动画预览（菜单栏真实节奏）</h1>
<p class="hint">上排小图是菜单栏实际尺寸（22pt），下排放大 4 倍看笔尖/墨迹。想看真实菜单栏：<code>npm run dev:electron</code> 后在 DevTools 调 <code>window.electronAPI.desktopTrayActivity(true)</code>。</p>
<div class="controls">
  <button id="play">暂停</button>
  <label>速度 <select id="speed"><option value="0.25">0.25×</option><option value="0.5">0.5×</option><option value="1" selected>1×</option><option value="2">2×</option></select></label>
  <label>进度 <input id="scrub" type="range" min="0" max="999" value="0"></label>
  <button id="bg">切换菜单栏深浅</button>
</div>
${strips.map((s, i) => `
<h2>${s.label}<span class="frame" id="f${i}"></span></h2>
<div class="bar"><span class="neighbor">★</span><img id="b${i}" alt="菜单栏尺寸"><span class="neighbor">有道</span><span class="neighbor">◔</span><span class="neighbor">▣</span></div>
<div class="zoom"><img id="z${i}" alt="放大 4 倍"></div>
`).join('')}
<script>
const STRIPS = ${JSON.stringify(strips.map((s) => ({ frames: s.frames, ms: s.ms })))};
const state = STRIPS.map(() => ({ phase: 0, idx: -1 }));
let playing = true, speed = 1, last = performance.now();
const $ = (id) => document.getElementById(id);
function render() {
  STRIPS.forEach((s, i) => {
    const idx = Math.floor(state[i].phase * s.frames.length) % s.frames.length;
    if (idx !== state[i].idx) {
      state[i].idx = idx;
      $('b' + i).src = s.frames[idx];
      $('z' + i).src = s.frames[idx];
      $('f' + i).textContent = 'frame ' + idx + '/' + (s.frames.length - 1);
    }
  });
}
function tick(now) {
  const dt = now - last; last = now;
  if (playing) STRIPS.forEach((s, i) => { state[i].phase = (state[i].phase + (dt * speed) / (s.ms * s.frames.length)) % 1; });
  render();
  requestAnimationFrame(tick);
}
$('play').onclick = () => { playing = !playing; $('play').textContent = playing ? '暂停' : '播放'; };
$('speed').onchange = (e) => { speed = Number(e.target.value); };
$('scrub').oninput = (e) => { const p = Number(e.target.value) / 1000; state.forEach((s) => { s.phase = p; s.idx = -1; }); render(); };
$('bg').onclick = () => document.body.classList.toggle('light');
render();
requestAnimationFrame(tick);
</script>
</body>
</html>
`

fs.writeFileSync(out, html)
console.log(`preview: ${out}`)
console.log(`current: ${current.length} frames x ${ms}ms${compare ? `; compare: ${compare.length} frames x ${compareMs}ms (${compareDir})` : ''}`)