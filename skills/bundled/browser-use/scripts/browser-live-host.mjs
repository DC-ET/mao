#!/usr/bin/env node
/**
 * browser-live-host —— browser-use 技能的直播采集 sidecar（零 npm 依赖，需 Node >= 22）。
 *
 * 职责（技术方案 docs/plan/2026-11/2026-11-20-browser-live-pip-technical-design.md v2 D2/D3）：
 * 1. 监视 <live-dir>/cdp/<cliSession>.port，旁路接入 playwright-cli daemon 拉起的浏览器 CDP 端口；
 * 2. 对每个页面 Target.setAutoAttach + Page.startScreencast 采帧（JPEG，逐帧 ack，按页限速）；
 * 3. 帧出口：
 *    - local：本机 HTTP/SSE server（Electron 主进程消费，POST /stop 停止、POST /input 协作输入、
 *      POST /watch 观看槽开关）；
 *    - cloud：WS client 连后端 /api/ws/stream（runner_auth 握手，browser_live_stop /
 *      browser_live_input 下行，协作输入见 2026-11-27 方案；browser_live_suspend 按需推流
 *      见 2026-11-28 方案）。
 * 4. 按需推流（2026-11-28 方案 §3 B 层）：watchSlot 观看槽独立于录制槽，零观看时停采
 *    （CLOUD suspend 帧驱动 / LOCAL POST /watch 驱动）；录制开启视为恒有观众。
 *
 * 生命周期：CDP 连续判死 / 收到 stop / 空闲租约到期 → 清理退出；stop 与空闲会先 Browser.close
 * 杀浏览器。SIGTERM/SIGINT 与崩溃护栏同样先 doStop 再退（方案 §3.1：--idle-timeout=0 之后
 * 任何代码可达的出口都不得留下无人管的 Chrome；SIGKILL 做不到，靠下次 open 前端口探测换新）。
 * 本进程由 wrapper 经 node spawn(detached:true) 拉起——自成进程组，逃逸 shell 工具的整组 SIGKILL。
 */
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, watch, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRecorder } from './browser-live-recorder.mjs';
import { encodeBrowserFrameBinary } from './browser-frame-binary.mjs';
import { isFramePayloadAllowed } from './browser-live-frame-policy.mjs';
import { QUALITY_LEVELS, createInputApplier, createInputRateLimiter, resolveQualityParams } from './browser-live-input.mjs';
import { createFocusTracker } from './browser-live-focus.mjs';
import { createWatchSlot, createSseConsumerBridge, pickStartedReannounce } from './browser-live-watch.mjs';
import { buildRunnerWsUrl } from './browser-live-url.mjs';

// ---------- 参数 ----------
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) out[a.slice(2, eq)] = a.slice(eq + 1);
      else { out[a.slice(2)] = argv[i + 1]; i++; }
    }
  }
  return out;
}
const args = parseArgs(process.argv.slice(2));
const LIVE_DIR = path.resolve(args['live-dir'] ?? '.');
const MODE = args.mode === 'cloud' ? 'cloud' : 'local';
const MAO_SESSION_ID = String(args.session ?? '');
const CDP_DIR = path.join(LIVE_DIR, 'cdp');
const HOST_PID = path.join(LIVE_DIR, 'host.pid');
const HOST_READY = path.join(LIVE_DIR, 'host.ready');
const LIVE_JSON = path.join(LIVE_DIR, 'live.json');

const IDLE_LEASE_MS = 30 * 60 * 1000;         // 租约空闲上限（方案 2026-12-14 §3.1/D2）：无命令且无协作输入 30 分钟 → doStop
const IDLE_LEASE_TICK_MS = 30 * 1000;         // 租约巡检周期：mtime 读取便宜，30s 粒度足够
const CONNECT_WAIT_MS = 10 * 60 * 1000;       // 从未连上任何 CDP 端口的最长等待
const DEAD_PROBES = 3;                        // CDP 连续判死探测次数（1s 间隔）
const RUNNER_TOKEN_FILE = 'runner.token';     // wrapper 每条命令落盘的现签 shell JWT（§3.6/D11）
const RUNNER_RETRY_BASE_MS = 2000;            // runner 断线重试：指数退避 2s→5min 封顶，无限次直到空闲到期或收到停止
const RUNNER_RETRY_CAP_MS = 5 * 60 * 1000;

// ---------- 租约纯函数（host.mjs 闭包不可直载，抽出来 node --test 可测） ----------
/** 空闲租约到期判定：lastActivity 距 now 超过阈值。文件被清（mtime 缺失）时调用方按当前时间兜底，这里只算数。 */
function leaseExpired(lastActivityMs, nowMs, thresholdMs) {
  return Number.isFinite(lastActivityMs) && nowMs - lastActivityMs >= thresholdMs;
}
/** runner 断线重试的指数退避（attempts 从 0 计）：2s 翻倍至 5min 封顶。 */
function runnerRetryDelayMs(attempts, baseMs = RUNNER_RETRY_BASE_MS, capMs = RUNNER_RETRY_CAP_MS) {
  return Math.min(baseMs * 2 ** Math.max(0, attempts), capMs);
}

for (const d of [LIVE_DIR, CDP_DIR, path.join(LIVE_DIR, 'logs')]) mkdirSync(d, { recursive: true });

function log(...parts) {
  try {
    appendFileSync(path.join(LIVE_DIR, 'logs', 'host.log'),
      `[${new Date().toISOString()}] ${parts.join(' ')}\n`);
  } catch { /* 日志失败不影响采集 */ }
}
function writeJson(file, obj, mode = 0o644) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj), { mode });
  try {
    renameSync(tmp, file);
  } catch {
    try { rmSync(file, { force: true }); renameSync(tmp, file); } catch { /* 写失败下次重试 */ }
  }
}

// ---------- 退出清理 ----------
let exitTimer = null;
function exitSoon(delayMs, reason) {
  if (exitTimer) return;
  exitTimer = setTimeout(() => {
    log('exit', reason);
    cleanupFiles();
    process.exit(0);
  }, delayMs);
  exitTimer.unref?.();
}
function cancelExit() {
  if (exitTimer) { clearTimeout(exitTimer); exitTimer = null; }
}
function cleanupFiles() {
  // 归属检查：host.pid 已易主（新实例接管同一运行时目录）时不碰共享文件——
  // 旧实例的延迟退出清理（SIGTERM 后 300ms）会删掉新实例刚写的 live.json
  try {
    const raw = readFileSync(HOST_PID, 'utf8').trim();
    if (raw && Number(raw) !== process.pid) return;
  } catch { /* pid 文件已不在：按无主处理，继续清理 */ }
  // 只清自己的身份文件；cdp/*.port 故意保留——sidecar 超时/异常退出后浏览器可能还活着，
  // wrapper 下一条命令探测端口成功即可复用同一端口重启 sidecar 无缝续播（崩溃恢复路径）
  for (const f of [HOST_PID, HOST_READY, LIVE_JSON]) { try { rmSync(f, { force: true }); } catch { /* ignore */ } }
}
const exitNow = (reason) => { doStop(reason); };

process.on('SIGTERM', () => { log('SIGTERM'); exitNow('session_end'); });
process.on('SIGINT', () => { log('SIGINT'); exitNow('session_end'); });
// 进程级崩溃护栏（审计 2026-11-28 问题 16）：长命进程缺最后一道兜底时，任何回调内的
// 意外抛错都是静默消失（host.log 只有启动行，无死因）。租约方案 §3.1：出口统一 doStop——
// 崩溃路径也先尽力关浏览器（closeBrowserAndStop 内部全吞异常），不留 --idle-timeout=0 的
// 无人管 Chrome；doStop 的 1.8s 延迟退出窗足够让 close 与广播落盘。
process.on('uncaughtException', (e) => {
  try { log('uncaught:', e?.stack ?? String(e)); } catch { /* 日志失败不影响退出 */ }
  doStop('uncaught');
});
process.on('unhandledRejection', (e) => {
  try { log('unhandled:', e?.stack ?? String(e)); } catch { /* ignore */ }
  doStop('unhandled');
});

// ---------- 浏览器租约时钟（方案 2026-12-14 §3.1/D2） ----------
// 只认两类活动刷新「最后活动时间」：wrapper 执行 CLI（activity mtime）与协作输入。
// 不认画面帧——动画页、视频、转圈会一直出帧，拿来续租约会永远关不掉。
// 粒度是 Mao 会话级（liveDir 级）：一份 activity、一个 sidecar，到期关掉本会话全部 CLI 浏览器。
const ACTIVITY_FILE = path.join(LIVE_DIR, 'activity');
function touchActivity() {
  try { utimesSync(ACTIVITY_FILE, new Date(), new Date()); } catch {
    try { writeFileSync(ACTIVITY_FILE, ''); } catch { /* 续租失败下次再试 */ }
  }
}
touchActivity(); // 启动即续租：sidecar 刚起，浏览器刚被命令打开
let leaseTimer = setInterval(() => {
  let lastMs = Date.now();
  try { lastMs = statSync(ACTIVITY_FILE).mtimeMs; } catch { /* 文件被清：按当前时间，等下一轮 wrapper 续租 */ }
  // 协作输入已实时 touchActivity；这里兜底 wrapper 路径（mtime）与跨进程时钟。
  if (leaseExpired(lastMs, Date.now(), IDLE_LEASE_MS)) {
    log(`lease expired idle=${Math.round((Date.now() - lastMs) / 1000)}s`);
    clearInterval(leaseTimer);
    leaseTimer = null;
    doStop('idle');
  }
}, IDLE_LEASE_TICK_MS);
leaseTimer.unref?.();

// ---------- 双宿竞争：spawner（wrapper 的 node -e）已写入 host.pid；发现他人存活则退出 ----------
setTimeout(() => {
  try {
    const raw = readFileSync(HOST_PID, 'utf8').trim();
    const pid = Number(raw);
    if (raw && pid !== process.pid) {
      try { process.kill(pid, 0); log('another host alive pid=', pid, '-> exit'); process.exit(0); } catch { /* 已死，接管 */ }
    }
  } catch { /* 无 pid 文件，接管 */ }
  writeFileSync(HOST_PID, String(process.pid));
  writeFileSync(HOST_READY, new Date().toISOString());
  log(`host started mode=${MODE} liveDir=${LIVE_DIR} session=${MAO_SESSION_ID} pid=${process.pid} node=${process.version}`);
}, 150).unref?.();

// ---------- CDP 接入 ----------
/** cliSession -> { port, ws, alive, pages: Map<targetId, {sessionId, url, lastSent, castOn}>, deadTicks } */
const browsers = new Map();
let connectEver = false;
let seq = 0;
/** started 事件闩锁：attach（R1 解耦）或首帧二选一先到者发射，emitStopped 复位。 */
let startedEmitted = false;
/** 录制时间轴闩锁：只在首帧启动（录制只录帧，与 started 解耦后不再共用 startedEmitted）。 */
let recorderStarted = false;

/**
 * started 发射（R1，方案 §12.1）：与首帧解耦——首个 page attach 即发射（宽高 0/缺省，
 * 客户端 ingest 已容忍），零观看挂起从开播起 chip 也能点亮；与既有首帧发射共用闩锁，
 * 重连后 startedEmitted 复位由首帧路径补发（恢复链路不变）。
 */
function ensureStartedEmitted(cliSession, pageUrl, width, height) {
  if (startedEmitted) return;
  startedEmitted = true;
  // control: true（D6 能力协商）：声明本 sidecar 支持协作输入注入；manualQuality: true：声明
  // 支持「画质+帧率」双旋钮手动档（常开协作方案 2026-11-28）。旧客户端收到多余字段自然忽略
  lastStartedEvt = { type: 'browser_live_started', data: { width, height, pageUrl, cliSession, control: true, manualQuality: true } };
  emit(lastStartedEvt);
}

function cdpCall(entry, method, params, sessionId) {
  const id = entry.nextId++;
  const frame = sessionId ? { id, method, params, sessionId } : { id, method, params };
  // 登记方法名供 onmessage 响应分支记错误日志（审计问题 13：此前 pending 从不填充，
  // startScreencast 失败时 castOn 账面为真、实际无帧、零日志——静默失联只能盲猜）
  entry.pending?.set(id, method);
  try { entry.ws.send(JSON.stringify(frame)); } catch { /* 连接死亡由 onclose 处理 */ }
}

async function probeCdp(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    return await res.json();
  } catch { return null; }
}

function connectBrowser(cliSession, port) {
  if (browsers.has(cliSession)) return;
  // 租约方案（评审 P2-3）：doStop 已请求（1.8s 退出窗）时不再收编新浏览器——cancelExit
  // 会撤销退出定时器 + stopRequested 闩锁吞掉后续 doStop，进程带着新浏览器永生、显式
  // 停止也杀不掉。拒绝收编；sidecar 退出后下一条命令的 wrapper 会自愈重启。
  if (stopRequested) return;
  cancelExit(); // 浏览器重新可用（崩溃恢复 / 重开）：撤销挂起的自杀定时器
  const entry = { port, ws: null, alive: false, pages: new Map(), deadTicks: 0, stopping: false, nextId: 1 };
  browsers.set(cliSession, entry);
  void (async () => {
    const ver = await probeCdp(port);
    if (!ver?.webSocketDebuggerUrl || !browsers.has(cliSession)) {
      browsers.delete(cliSession);
      return;
    }
    connectEver = true;
    let ws;
    // 构造防御与 CLOUD 路径对齐（审计问题 16）：畸形 webSocketDebuggerUrl 直接抛错
    // 会变 unhandledRejection 杀进程；这里删条目交给 2s 轮询重试
    try { ws = new WebSocket(ver.webSocketDebuggerUrl); } catch (e) {
      log('cdp ws create failed:', e?.message);
      browsers.delete(cliSession);
      return;
    }
    entry.ws = ws;
    const pending = new Map();
    entry.pending = pending;
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        // 命令回执：只记错误（方法名级，不含参数内容，D7 纪律），fire-and-forget 无 resolve
        const method = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) log(`cdp ${method} error: ${msg.error.message ?? JSON.stringify(msg.error).slice(0, 200)}`);
        return;
      }
      handleCdpEvent(cliSession, msg);
    };
    ws.onopen = () => {
      entry.alive = true;
      entry.deadTicks = 0;
      log(`cdp connected cliSession=${cliSession} port=${port}`);
      // 浏览器级自动 attach：当前与未来的 page target 全部接管（CLI 新开 tab 无需重扫）
      cdpCall(entry, 'Target.setAutoAttach', {
        autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
      });
      // targetInfo 变更事件（URL 跟踪/活动信号）只有开了 discover 才会推送：不开时
      // Target.targetInfoChanged 永不送达，page.url 永远停在 attach 时的 about:blank，
      // 直播帧 meta 与 Tab 标题一直显示 "blank"（2026-11-30 会话 1351 实测）
      cdpCall(entry, 'Target.setDiscoverTargets', { discover: true });
      onConsumerCountChanged();
    };
    ws.onclose = () => {
      entry.alive = false;
      log(`cdp closed cliSession=${cliSession}`);
      scheduleDeadProbe(cliSession);
    };
    ws.onerror = () => { /* onclose 会跟进 */ };
  })();
}

function handleCdpEvent(cliSession, msg) {
  const entry = browsers.get(cliSession);
  if (!entry) return;
  if (msg.method === 'Target.attachedToTarget') {
    const { sessionId, targetInfo } = msg.params ?? {};
    if (targetInfo?.type !== 'page') return; // 只采页面（过滤 service_worker / browser 等）
    entry.pages.set(targetInfo.targetId, { sessionId, url: targetInfo.url ?? '', lastSent: 0, castOn: false });
    // started 与首帧解耦（R1，按需推流方案 §12.1）：零观看挂起从开播起 chip 也能点亮；
    // 宽高在 attach 时未知置 0（客户端 ingest 容忍，帧 meta 到达后自然校准）
    ensureStartedEmitted(cliSession, targetInfo.url ?? '', 0, 0);
    // 新开页（agent 弹窗 / 新 Tab）是活动信号：焦点跟随（2026-11-28——多页混流抢画面修复）
    focus.mark(focusKey(cliSession, targetInfo.targetId));
    // 录制槽重新武装（零观众也录）：录制槽只在进程启动持有一次，首场 settle 后释放；
    // 浏览器在同一 host 进程内被关掉又重开时，若没人补回，consumers 恒 0 → 不开
    // screencast → 没有帧 → 录制永远不会重新开始（2026-11-30 会话 1351：第二场既无
    // 直播也无回放）。页面 attach 即浏览器可用，按需重新持槽。
    // 条件带 !recorderStarted：截断/写失败停录时闩锁不复位（本场不再重录），此时补槽会
    // 变成「持槽但永不录制」的白烧采集（审查 P1-1）；settle/重连会复位闩锁，正常续录。
    if (recorder?.canRecord() && !recorderStarted) holdRecorderSlot();
    syncAllScreencasts();
  } else if (msg.method === 'Target.targetInfoChanged') {
    const info = msg.params?.targetInfo;
    if (info?.type === 'page' && entry.pages.has(info.targetId)) {
      const page = entry.pages.get(info.targetId);
      const nextUrl = info.url ?? '';
      if (page.url !== nextUrl) {
        // 只跟踪 URL（直播帧 meta / Tab 标题用）。不在这里 mark 焦点：开启 target 发现后
        // 该分支首次真实生效，而后台页重定向（OAuth 回跳 / 自动刷新跳转）会把画面从
        // Agent 正在操作的页抢走——新页/新 Tab 的焦点跟随由 Target.attachedToTarget
        // 负责，已足够。
        page.url = nextUrl;
      }
    }
  } else if (msg.method === 'Target.detachedFromTarget') {
    const targetId = [...entry.pages.entries()].find(([, p]) => p.sessionId === msg.params?.sessionId)?.[0];
    if (targetId) {
      entry.pages.delete(targetId);
      focus.remove(focusKey(cliSession, targetId));
      syncAllScreencasts();
    }
  } else if (msg.method === 'Page.screencastFrame') {
    const p = msg.params ?? {};
    // 注意两个 id 不同：msg.sessionId 是页面的扁平化 CDP 会话；p.sessionId 是 screencast
    // 采集会话 id（ack 的 params 用后者，命令信封用前者）。必须逐帧 ack，否则 CDP 不再
    // 出帧（POC P2）；被限速丢弃的帧也要 ack。
    const flatSid = msg.sessionId;
    cdpCall(entry, 'Page.screencastFrameAck', { sessionId: p.sessionId }, flatSid);
    const found = [...entry.pages.entries()].find(([, pg]) => pg.sessionId === flatSid);
    if (!found || !isFramePayloadAllowed(p.data)) return;
    const [targetId, page] = found;
    // 焦点单流守卫 + 旁路切换 resync（P0，审计 2026-11-28 问题 1）：迟滞过期后的切换
    // 几乎总是发生在这个高频 current() 调用点（旧焦点页 4-10fps 出帧，活动信号反而稀疏）。
    // 若切换在此完成却不伴随 screencast resync，旧页 cast 仍开但帧全被守卫丢弃、
    // 新页 cast 从未 start——双断流，画面永久定格。lastSyncedFocus 与 elect 结果对账，
    // 任何调用点完成切换都会在下一帧触发 syncAllScreencasts 补齐升降级。
    const current = focus.current();
    if (current !== lastSyncedFocus) syncAllScreencasts();
    if (current !== focusKey(cliSession, targetId)) return;
    const now = Date.now();
    // 最近出帧页：协作输入的回退路由目标（§5.2）
    lastActiveFrame = { cliSession, targetId };
    // 帧节流（常开协作方案 2026-11-28）：严格锁定为用户所选「画质+帧率」档的 intervalMs，
    // 输入活跃不再提帧（定向提帧率 §5.3 已随方案删除）。
    // 档位（qualityParams）由客户端 browser_live_quality / POST /quality 驱动
    if (now - page.lastSent < qualityParams.intervalMs) return;
    page.lastSent = now;
    // metadata 子集随帧下发（§4 BrowserFrameMeta）：协作坐标映射依据。CDP metadata 是
    // 可选字段且 deviceWidth/Height 可为 0（隐藏/最小化页面）——无效时不带 meta，
    // 客户端沿用上一个已知 meta（三级降级见方案 §7.2）
    const m = p.metadata ?? {};
    const deviceWidth = Number(m.deviceWidth ?? 0);
    const deviceHeight = Number(m.deviceHeight ?? 0);
    const frameMeta = deviceWidth > 0 && deviceHeight > 0
      ? {
          targetId,
          deviceWidth,
          deviceHeight,
          pageScaleFactor: Number(m.pageScaleFactor ?? 1) || 1,
          scrollOffsetX: Number(m.scrollOffsetX ?? 0),
          scrollOffsetY: Number(m.scrollOffsetY ?? 0),
          offsetLeft: Number(m.offsetLeft ?? 0),
          offsetTop: Number(m.offsetTop ?? 0),
        }
      : null;
    // width/height 修正为 deviceWidth/deviceHeight（CDP ScreencastFrameMetadata 无
    // width/height 字段，旧实现恒为 0；方案 §7.2 复审项）
    emitFrame(cliSession, page.url, p.data, deviceWidth, deviceHeight, frameMeta);
  }
}

/** 端口文件出现/内容变更 → 重连；文件消失 → 认为浏览器已死（close 语义），直接判死清理 */
let portWatcher = null;
function scanPortFiles() {
  let names = [];
  try { names = readdirSync(CDP_DIR).filter((n) => n.endsWith('.port')); } catch { /* 目录缺失 */ }
  const seen = new Set();
  for (const name of names) {
    const cliSession = name.slice(0, -5);
    seen.add(cliSession);
    let port;
    try {
      port = Number(readFileSync(path.join(CDP_DIR, name), 'utf8').trim());
    } catch { continue; /* 读失败下次再扫 */ }
    if (!Number.isInteger(port) || port <= 0) continue;
    if (browsers.has(cliSession)) {
      const entry = browsers.get(cliSession);
      if (port === entry.port) continue;
      // 内容变更（审计问题 9）：wrapper 判死重挑端口重启了浏览器。旧端口已死才切换——
      // 探活成功说明两浏览器并存（少见），维持现连接不动。kill 后下一轮扫描自然接新端口
      void probeCdp(entry.port).then((ver) => {
        if (!ver && browsers.get(cliSession) === entry) killBrowserEntry(cliSession, 'browser_restart');
      });
      continue;
    }
    connectBrowser(cliSession, port);
  }
  // 端口文件被删（wrapper 判死重挑端口 / 会话清理）：断开对应接入
  for (const cliSession of [...browsers.keys()]) {
    if (!seen.has(cliSession)) killBrowserEntry(cliSession, 'browser_exit');
  }
}
function startPortWatcher() {
  scanPortFiles();
  try {
    portWatcher = watch(CDP_DIR, { persistent: false }, () => scanPortFiles());
    // error 事件（macOS/Windows 目录被删——会话级联清理 rmSync 含 .mao-browser）：
    // 无监听会 throw 进 uncaughtException 护栏 exitSoon，跳过 emitStopped 终态广播；
    // 关掉监听交给 2s 轮询兜底（killBrowserEntry('browser_exit') 带广播），行为与
    // 修复前等价但保留低延迟监听（审查 🟡4）
    portWatcher.on('error', (e) => {
      try { portWatcher?.close(); } catch { /* ignore */ }
      portWatcher = null;
      log('fs.watch error, fallback to polling:', e?.code ?? e?.message);
    });
  } catch (e) {
    // 真正的 fs.watch 不可用（目录不存在/ENOSYS 等）：记死因后依赖 2s 轮询兜底。
    // 此前 import 漏了 watch，ReferenceError 被 catch 吞成「环境不支持」——低延迟
    // 文件监听从未生效过（审计问题 8）
    log('fs.watch unavailable, fallback to polling:', e?.code ?? e?.message);
  }
  const poll = setInterval(scanPortFiles, 2000);
  poll.unref?.();
}

/** 删端口文件前的归属校验（审计问题 9）：文件已指向别的端口 = wrapper 换端口重启的
 * 新浏览器所有，删了会把新浏览器孤儿化；内容仍是本条目端口才删。 */
function removePortFileIfOwns(cliSession, entry) {
  try {
    const file = path.join(CDP_DIR, `${cliSession}.port`);
    const filePort = Number(readFileSync(file, 'utf8').trim());
    if (Number.isInteger(filePort) && filePort > 0 && filePort !== entry.port) return;
    rmSync(file, { force: true });
  } catch { /* 无文件即无需删 */ }
}

function killBrowserEntry(cliSession, reason) {
  const entry = browsers.get(cliSession);
  if (!entry) return;
  // 焦点表先清该浏览器全部页（焦点页被移除时 tracker 立即重选），再摘浏览器
  for (const targetId of entry.pages.keys()) focus.remove(focusKey(cliSession, targetId));
  browsers.delete(cliSession);
  syncAllScreencasts();
  // 租约方案 §3.1/评审 P1-2：--idle-timeout=0 之后本进程是浏览器唯一的看管者，任何
  // 判死/摘除路径都要先尽力补发 Browser.close——典型场景：deleteSession rmSync 掉
  // .mao-browser → CDP 目录 ENOENT → 全部条目按 browser_exit 摘除，若不补发，
  // Chrome 永久存活无人管。浏览器已死时 CDP 调用无害失败。
  if (!stopRequested && entry.alive) {
    try { entry.ws?.send(JSON.stringify({ id: 999_001, method: 'Browser.close', params: {} })); } catch { /* ignore */ }
  }
  try { entry.ws?.close(); } catch { /* ignore */ }
  removePortFileIfOwns(cliSession, entry);
  if (reason) emitStopped(reason, cliSession);
  if (browsers.size === 0) exitSoon(2000, 'no_live_browser');
}

/** CDP onclose 后连续探测：浏览器退出（close/kill）与瞬时断连区分开 */
function scheduleDeadProbe(cliSession) {
  const tick = async () => {
    const entry = browsers.get(cliSession);
    if (!entry) return;
    if (entry.alive || entry.stopping) return;
    const ver = await probeCdp(entry.port);
    if (ver) { connectBrowserRetry(cliSession, entry.port); return; }
    entry.deadTicks += 1;
    if (entry.deadTicks >= DEAD_PROBES) killBrowserEntry(cliSession, 'browser_exit');
    else setTimeout(tick, 1000).unref?.();
  };
  setTimeout(tick, 1000).unref?.();
}
function connectBrowserRetry(cliSession, port) {
  // 端口仍在但连接断了（瞬时）：重建接入
  browsers.delete(cliSession);
  connectBrowser(cliSession, port);
}

// ---------- 采集开关：焦点单流 + 有消费者才推帧 ----------
/**
 * 焦点页选举（2026-11-28）：auto-attach 会拿到浏览器内全部 page target，若全部开
 * screencast，后台页（动画 / 轮询 / 广告）持续 repaint 会把画面从 Agent 正在操作的
 * 页面上抢走、来回闪切。改为全局只有焦点页（最近被新开 / 导航 / 注入输入的页）推流，
 * 其余页 stop——帧产生不算活动信号（动画无法与真实操作区分）。
 */
const focus = createFocusTracker();
const focusKey = (cliSession, targetId) => `${cliSession}\t${targetId}`;
/** 上次 sync 时的焦点 key：帧守卫（最高频 current() 调用点）据此发现「切换已旁路完成
 *  但未 resync」并补救——见 screencastFrame 分支注释（审计 P0 问题 1）。 */
let lastSyncedFocus = null;
let consumers = 0;
function onConsumerCountChanged() {
  for (const [cliSession, entry] of browsers) {
    if (!entry.alive) continue;
    for (const targetId of entry.pages.keys()) syncScreencast(cliSession, entry, targetId);
    log(`consumer=${consumers} cliSession=${cliSession} pages=${entry.pages.size}`);
  }
  // 放在循环后：syncScreencast 内的 current() 也可能完成切换，取终值对账
  lastSyncedFocus = focus.current();
}
function syncAllScreencasts() {
  for (const [cliSession, entry] of browsers) {
    for (const targetId of entry.pages.keys()) syncScreencast(cliSession, entry, targetId);
  }
  // 放在循环后：取选举终值（循环内的 current() 同样可能完成迟滞切换）
  lastSyncedFocus = focus.current();
}
/**
 * 画质/帧率参数（常开协作方案 2026-11-28）：客户端 browser_live_quality / POST /quality
 * 驱动，默认高清 4fps（= legacy level 0）。挂起（零观看）期间只更新本状态，
 * 恢复采集时 syncScreencast 按新参数 startScreencast——无需额外同步（§12.9 同语义）。
 */
let qualityParams = resolveQualityParams({ level: 0 });

/** startScreencast 参数（质量档位统一出口：syncScreencast / applyQuality / 观看恢复重采共用）。 */
function castArgs() {
  return {
    format: 'jpeg',
    quality: qualityParams.jpegQuality,
    maxWidth: qualityParams.maxWidth,
    maxHeight: qualityParams.maxHeight,
  };
}

/**
 * @param {boolean=} forceRestart 采集已在跑时是否 stop+start 强制重采一帧（观看恢复边沿用）。
 * @returns {boolean} 是否真的执行了强制重采。
 */
function syncScreencast(cliSession, entry, targetId, forceRestart = false) {
  const page = entry.pages.get(targetId);
  if (!page) return false;
  const want = consumers > 0 && focus.current() === focusKey(cliSession, targetId);
  if (want && !page.castOn) {
    page.castOn = true;
    cdpCall(entry, 'Page.startScreencast', castArgs(), page.sessionId);
  } else if (!want && page.castOn) {
    page.castOn = false;
    cdpCall(entry, 'Page.stopScreencast', {}, page.sessionId);
  } else if (want && page.castOn && forceRestart) {
    // CDP 只在画面变化时出帧，静态页在采集常开时永远没有新帧；stop+start 让 Chrome
    // 立刻按当前画面产出一帧（与 applyQuality 换档同一手法）。lastSent 清零保证这一帧
    // 不被帧节流吃掉——它是观看恢复后的第一帧，必须送达。
    page.lastSent = 0;
    cdpCall(entry, 'Page.stopScreencast', {}, page.sessionId);
    cdpCall(entry, 'Page.startScreencast', castArgs(), page.sessionId);
    return true;
  }
  return false;
}

/**
 * 观看恢复边沿强制重采（2026-12-03 会话 3661）：CLOUD 录制槽常驻使 consumers 恒 ≥ 1，
 * screencast 不会因观看者加入而重启；此时若页面静止（Agent 在等 LLM / 跑命令），新观众
 * 只能看到「直播已连接，等待画面…」。对焦点页做一次 stop+start，立即补当前画面。
 */
function restartFocusedScreencast(reason) {
  const target = focus.current();
  if (target == null) return;
  let restarted = 0;
  for (const [cliSession, entry] of browsers) {
    if (!entry.alive) continue;
    for (const targetId of entry.pages.keys()) {
      if (focusKey(cliSession, targetId) !== target) continue;
      if (syncScreencast(cliSession, entry, targetId, true)) restarted += 1;
    }
  }
  if (restarted > 0) log(`screencast restart (${reason}) x${restarted}`);
}

/**
 * 画质/帧率切换（常开协作方案 2026-11-28）：载荷双形态（`{quality,fps}` 新形态 /
 * `{level}` legacy），resolveQualityParams 解析。非法整包静默丢弃；同参数幂等。
 * 换档 = 换 JPEG 质量/分辨率（重发 startScreencast 生效）+ 帧节流间隔（emitFrame 处直读）。
 */
function applyQuality(data) {
  const params = resolveQualityParams(data);
  if (params == null
    || (params.jpegQuality === qualityParams.jpegQuality && params.intervalMs === qualityParams.intervalMs
      && params.maxWidth === qualityParams.maxWidth)) return;
  qualityParams = params;
  log(`quality -> q${params.jpegQuality} ${params.maxWidth}x${params.maxHeight} ${Math.round(1000 / params.intervalMs)}fps`);
  // 对已在推流的页重发采集参数（stop+start 双保险，避免 startScreencast 对活跃流被忽略）
  for (const [cliSession, entry] of browsers) {
    if (!entry.alive) continue;
    for (const targetId of entry.pages.keys()) {
      const page = entry.pages.get(targetId);
      if (!page?.castOn) continue;
      cdpCall(entry, 'Page.stopScreencast', {}, page.sessionId);
      cdpCall(entry, 'Page.startScreencast', castArgs(), page.sessionId);
    }
  }
}
function addConsumer() {
  consumers += 1;
  onConsumerCountChanged();
}
function removeConsumer() {
  consumers = Math.max(0, consumers - 1);
  onConsumerCountChanged();
}

// ---------- 回放录制（技术方案 2026-11-22 §3）：开关经 env 注入，未注入 = 不录 ----------
// 录制 tee 在 emitFrame/emitStopped 处同步调用；开启时自持一个 consumer 槽，
// 零观众时画面照采（§3.3）。单场上限 env 可调，超限截断停录本场、直播不受影响。
// 槽位随「是否真的在录」持有/释放（审计问题 14）：截断/写失败停录后不再白占槽——
// 否则零观众时 cast 继续按帧率编码 JPEG 纯耗 CPU 到 2h 上限。
const RECORDER_ENABLED = process.env.MAO_BROWSER_LIVE_RECORD === '1';
const RECORD_MAX_MB_RAW = Number(process.env.MAO_BROWSER_LIVE_RECORD_MAX_MB ?? 300);
let recorderSlotHeld = false;
function holdRecorderSlot() {
  if (!recorderSlotHeld) { recorderSlotHeld = true; addConsumer(); }
}
function releaseRecorderSlot() {
  if (recorderSlotHeld) { recorderSlotHeld = false; removeConsumer(); }
}
const recorder = RECORDER_ENABLED
  ? createRecorder({
      liveDir: LIVE_DIR,
      sessionId: MAO_SESSION_ID,
      enabled: true,
      // env 非法（非数字/<=0）回退默认 300，避免 NaN 让单场上限闸门静默失效
      maxBytes: (Number.isFinite(RECORD_MAX_MB_RAW) && RECORD_MAX_MB_RAW > 0 ? RECORD_MAX_MB_RAW : 300) * 1024 * 1024,
      log,
      onActiveChange: (active) => (active ? holdRecorderSlot() : releaseRecorderSlot()),
    })
  : null;
if (recorder) {
  holdRecorderSlot();
  log('browser-live recorder enabled');
}

// ---------- 观看槽（按需推流方案 §3 B 层 / §6.2.1）：独立于录制槽，双源驱动 ----------
// CLOUD：browser_live_suspend 帧（后端零观看迟滞 8s → suspend=true，恢复立即），连接时按
// 回执 watchGate 协商——旧后端（无字段）恒持有观看槽（今天行为）；LOCAL：POST /watch（hub
// 聚合 Tab OR PiP 观看态，迟滞 8s 在 hub）。置/释走同一对 addConsumer/removeConsumer；
// 录制槽独立计数，观看槽释放不影响录制续采。
const watchSlot = createWatchSlot({
  addConsumer,
  removeConsumer,
  log,
  // 观看恢复边沿（0→1）：录制槽常驻让 screencast 一直是开的，CDP 静态页不出帧——
  // 强制重采一帧，避免新观众永久停在「直播已连接，等待画面…」（2026-12-03 会话 3661）
  onHold: (reason) => restartFocusedScreencast(reason),
});
// SSE 槽桥（方案 §4.4 / 评审 P1-2）：默认自动持槽（旧 hub 恒采兼容），首个 /watch 请求
// 证明 hub 已升级后释放并停止自动持有，采集由观看槽独占驱动
const sseConsumerBridge = createSseConsumerBridge({ addConsumer, removeConsumer });

// ---------- 协作输入（技术方案 2026-11-27 §5） ----------
// 最近出帧页：协作输入的回退路由目标（targetId 未命中时用），Page.screencastFrame 处维护
let lastActiveFrame = null;
const inputRateLimiter = createInputRateLimiter();
const applyInput = createInputApplier({
  browsers,
  getLastActiveFrame: () => lastActiveFrame,
  cdpCall,
  rateLimiter: inputRateLimiter,
  log,
  // 协作输入天然路由到焦点页（meta.targetId / lastActiveFrame 都来自焦点帧流），
  // 无需额外焦点回调；客户端 stale meta 指向已降级页属瞬态，可接受
});

// ---------- 事件出口 ----------
/** 最近一次 started 事件（审计问题 11）：LOCAL 新 SSE 消费者逐连接重放——桌面崩溃/
 *  重启后重连只见帧不见 started 的话，hub/renderer 的 isLive 永远无法置真。 */
let lastStartedEvt = null;
function emitFrame(cliSession, pageUrl, jpegB64, width, height, meta) {
  // CDP 出帧即 base64（方案 2026-11-28 §6.1）：入口一次性解码为字节，之后所有路径
  // （录制直写、CLOUD 二进制）都用字节；仅 LOCAL SSE / 未协商的旧后端两条 JSON 路径
  // 在出口处再编码一次（唯一允许的 base64 编解码点）
  const jpegBytes = Buffer.from(jpegB64, 'base64');
  const data = { seq: ++seq, ts: Date.now(), width, height, pageUrl, cliSession };
  if (meta) data.meta = meta;
  // 录制时间轴只在首帧启动（R1：started 已解耦到 attach，录制闩锁独立——否则 attach 先发
  // started 会让首帧错过 recorder.onStarted，整场录制没有 startedAt）
  if (!recorderStarted) {
    recorderStarted = true;
    recorder?.onStarted({ ts: data.ts });
  }
  ensureStartedEmitted(cliSession, pageUrl, width, height);
  // 录制 tee 在直播出口之前：录制节流/超限只影响落盘，不影响 emit（§3.4）；字节直写
  recorder?.onFrame({ ...data, jpegBytes });
  // 帧走专用分发（方案 §6.1 sink 包装层）：按出口形态决定 JSON/binary（emit 只管控制/状态事件）
  emitFrameEvent(data, jpegBytes);
}
function emitStopped(reason, cliSession) {
  // host 进程会被 wrapper 复用（cancelExit 撤销自毁窗），不复位闩锁的话
  // 下一场直播只发帧不发 started，前端 isLive 无法重新置真（永远显示已结束）
  recorder?.onStopped(reason);
  startedEmitted = false;
  recorderStarted = false;
  lastStartedEvt = null;
  emit({ type: 'browser_live_stopped', data: { reason, ...(cliSession ? { cliSession } : {}) } });
}
function emit(evt) {
  for (const sink of sinks) sink(evt);
}
/** 帧专用分发：sink 收到 { kind:'frame', sessionId, meta, jpegBytes }，按出口能力决定形态（方案 §6.1）。 */
function emitFrameEvent(data, jpegBytes) {
  const msg = { kind: 'frame', sessionId: Number(MAO_SESSION_ID), meta: data, jpegBytes, cliSession: data.cliSession };
  for (const sink of sinks) sink(msg);
}

// ---------- 出口一：LOCAL SSE server ----------
const sinks = new Set();
function startLocalServer() {
  const token = randomBytes(16).toString('hex');
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.searchParams.get('token') !== token) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === 'POST' && url.pathname === '/stop') {
      res.writeHead(200).end();
      doStop('user_stop');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/input') {
      // 协作输入（技术方案 2026-11-27 §5.1）：Electron 主进程直连。批体积上限防洪泛——
      // 契约上限 32 事件 × 1000 字符（JSON 转义后可超 64K 字符），256K 上限覆盖矩阵
      // 不产生 LOCAL/CLOUD 分支（评审 P2-5）；非法批静默丢弃（返回 200 与 CLOUD 口径
      // 一致——洪泛防护优先于可观测性）。旧 sidecar 无此路由 → 404，客户端按 unsupported 降级。
      // 用户在页面上操作 = 续租（租约方案 §3.1）：先 touch 再应用。
      touchActivity();
      let body = '';
      let oversized = false;
      req.setEncoding('utf8');
      req.on('data', (c) => {
        if (body.length > 256 * 1024) { oversized = true; return; }
        body += c;
      });
      req.on('end', () => {
        if (!oversized) {
          try { applyInput(JSON.parse(body)); } catch { /* 坏 JSON 静默 */ }
        }
        res.writeHead(200).end();
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/quality') {
      // 协作画质反馈（§16.1）：低频控制帧 fire-and-forget，非法 level 静默丢弃（与 /input 口径
      // 一致：洪泛防护优先于可观测性）。旧客户端不感知本路由，新客户端打旧 sidecar 得 404 后
      // 自然丢弃（无回执语义，丢了等下一次档位变化重报）。体积上限 4KB（合法帧 <30 字节），
      // data 回调内封顶停累积（与 /input 同防洪水姿势，评审 P2-1）。
      let body = '';
      let oversized = false;
      req.setEncoding('utf8');
      req.on('data', (c) => {
        if (body.length > 4096) { oversized = true; return; }
        body += c;
      });
      req.on('end', () => {
        if (!oversized) {
          try { applyQuality(JSON.parse(body)); } catch { /* 坏 JSON 静默 */ }
        }
        res.writeHead(200).end();
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/watch') {
      // 观看槽开关（按需推流方案 §4.4）：hub 聚合观看态（Tab OR PiP）驱动，迟滞 8s 在 hub。
      // 体积上限 4KB（合法载荷 <30 字节，与 /quality 同防洪水姿势）；非法载荷静默丢弃
      //（洪泛防护优先于可观测性）。旧 hub 不感知本路由；sidecar 重启后 hub 经 started
      // 对账补发 watch=true（R3）。
      let body = '';
      let oversized = false;
      req.setEncoding('utf8');
      req.on('data', (c) => {
        if (body.length > 4096) { oversized = true; return; }
        body += c;
      });
      req.on('end', () => {
        if (!oversized) {
          try {
            const parsed = JSON.parse(body);
            if (parsed?.watch === true) {
              // 先持观看槽再释放 SSE 槽（评审 P1-2）：consumers 不经过 0，避免一次无谓的停采/重启
              watchSlot.hold('hub_watch');
              sseConsumerBridge.watchDriven();
            } else if (parsed?.watch === false) {
              sseConsumerBridge.watchDriven();
              watchSlot.release('hub_unwatch');
            }
          } catch { /* 坏 JSON 静默 */ }
        }
        res.writeHead(200).end();
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/live') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(':live\n\n');
      // 背压（审计问题 15）：消费端（Electron 主进程）事件循环卡死时 socket 不读，
      // 4-12fps × 最大 2 MiB/帧持续 write 会把内存堆到数百 MB。直播语义允许丢帧：
      // write 返回 false 后丢帧，drain 恢复——绝不无界堆积
      let stalled = false;
      res.on('drain', () => { stalled = false; });
      const client = (msg) => {
        if (stalled) return;
        try {
          if (msg.kind === 'frame') {
            // LOCAL 传输层格式与字段一字不变（方案 §6.1/§4.2）：SSE 是文本协议且走
            // 127.0.0.1 回环，jpeg 在此出口处 base64 编码一次（唯一编解码点）
            const payload = { ...msg.meta, jpeg: msg.jpegBytes.toString('base64') };
            stalled = !res.write(`event: browser_frame\ndata: ${JSON.stringify(payload)}\n\n`);
          } else {
            stalled = !res.write(`event: ${msg.type}\ndata: ${JSON.stringify(msg.data ?? {})}\n\n`);
          }
        } catch { /* ignore */ }
      };
      sinks.add(client);
      // SSE 槽桥（方案 §4.4 / 评审 P1-2）：旧 hub 模式自动持槽（恒采兼容）；hub 升级
      //（首个 /watch 到达）后由桥统一释放，采集改由观看槽独占驱动
      const detachSseConsumer = sseConsumerBridge.attach();
      // 新消费者补发最近 started（审计问题 11）：错过 started 的连接 isLive 永远置不真。
      // 帧是瞬态不补（下一帧 ~250ms 内到达）。带 replay: true（审查 🟡3）：重连不是
      // 新一场——无标记会被客户端按完整重置处理，清 frame/lastSeq 闪「等待」占位、
      // 还会复活 inputUnsupported（部分抵消问题 35）；带标记走校准分支，直播中不丢帧
      if (lastStartedEvt) client({ type: lastStartedEvt.type, data: { ...lastStartedEvt.data, replay: true } });
      // close 只登记一次（req 与 res 的 close 在同一连接上会先后触发）
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        sinks.delete(client);
        detachSseConsumer();
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }
    res.writeHead(404).end();
  });
  // 仅绑回环
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    // caps: ['input','watch']（D6 能力协商）：LOCAL 客户端探测协作输入能力；'watch' = 观看槽
    // 模式（按需推流方案 §4.4）——旧 sidecar 无此 cap → hub 不发 POST、视作恒观看（恒采降级）
    writeJson(LIVE_JSON, { httpPort: port, token, pid: process.pid, mode: 'local', caps: ['input', 'watch'] }, 0o600);
    log(`sse server on 127.0.0.1:${port}`);
  });
}

// ---------- 出口二：CLOUD WS client（{contextPath}/ws/stream + runner_auth） ----------
function startCloudClient() {
  const base = (process.env.MAO_BASE_URL ?? '').replace(/\/+$/, '');
  if (!base || !MAO_SESSION_ID) {
    log('cloud mode missing MAO_BASE_URL/session -> exit');
    exitSoon(100, 'config_missing');
    return;
  }
  // MAO_BASE_URL 可能已是站点根、.../api 或 .../api/v1：统一归一再拼 WS 路径，
  // 避免新部署（site.baseUrl 留空回落带 /api 的 upload.baseUrl）拼出 /api/api/ws/stream。
  const wsUrl = buildRunnerWsUrl(base);
  // runner token（§3.6/D11）：wrapper 每条命令现签落盘 runner.token（shell JWT 2h TTL）。
  // 租约模式下 sidecar 寿命超过单条 token，必须每次建连前重读最新值——否则 token 过期后
  // 任意一次断线重连都会被后端拒（Invalid runner token → runner_exit → 浏览器被关），
  // 30 分钟租约承诺不成立。文件缺失回落进程 env（兼容旧 wrapper）。
  const readRunnerToken = () => {
    try {
      const raw = readFileSync(path.join(LIVE_DIR, RUNNER_TOKEN_FILE), 'utf8').trim();
      if (raw) return raw;
    } catch { /* 文件不存在 / 读取失败：回落 env */ }
    return process.env.MAO_TOKEN ?? '';
  };
  let attempts = 0;
  const connect = () => {
    const token = readRunnerToken();
    if (!token) {
      log('cloud mode missing MAO_TOKEN -> exit');
      exitSoon(300, 'config_missing');
      return;
    }
    let ws;
    try { ws = new WebSocket(wsUrl); } catch (e) {
      // 构造失败（URL 畸形等）不可重试恢复：留 doStop 收口浏览器后退出
      log('ws create failed', e?.message);
      doStop('runner_exit');
      return;
    }
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'runner_auth', token, sessionId: Number(MAO_SESSION_ID) }));
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'connected' && msg.data?.runner === true) {
        attempts = 0;
        // 瞬断重连：后端断开超 5s 会合成 runner_exit、前端已置「已结束」，
        // 复位闩锁让下一帧补发 started，直播状态才能恢复。录制闩锁一并复位（评审 P3-7）：
        // 重连后首帧重新 onStarted 结算旧场开新 liveId——维持改动前的「WS 重连拆场」行为
        startedEmitted = false;
        recorderStarted = false;
        sinks.add((evt) => {
          try {
            if (evt.kind === 'frame') {
              // meta JSON + 二进制帧按 seq 配对（同连接先 meta 后 binary，WS 保序）
              ws.send(JSON.stringify({ type: 'browser_frame_meta', data: evt.meta }));
              ws.send(encodeBrowserFrameBinary(evt.meta.seq, evt.sessionId, evt.jpegBytes));
              return;
            }
            ws.send(JSON.stringify(evt));
          } catch { /* ignore */ }
        });
        // 重连补发 started（2026-11-29 挂起断连修复）：零观看挂起中无帧可采，只靠
        // 「下一帧补发」会让后端直播状态永久空窗（客户端订阅只收 absent）。仍有活浏览器
        // 就立即补发（宽高 0 / attach 路径同口径；sinks 已挂上，emit 能直送本连接）
        const reannounce = pickStartedReannounce(browsers);
        if (reannounce) ensureStartedEmitted(reannounce.cliSession, reannounce.pageUrl, 0, 0);
        // 槽模式：连接后默认不持有 consumer 槽，等 browser_live_suspend 驱动
        //（后端在 connected 时按当前观看态立即对齐一次，§12.2 R2）
        log('runner connected to backend');
      } else if (msg.type === 'browser_live_suspend') {
        // 观看槽开关（按需推流方案 §4.2）：suspend=true 释放（零观看停采，后端迟滞 8s）、
        // false 持有（恢复立即）。旧 sidecar 无本分支 → 未知帧静默忽略（无破坏无收益）；
        // 置/释幂等（watchSlot 内部守卫）
        if (msg.data?.suspend === true) watchSlot.release('suspend');
        else if (msg.data?.suspend === false) watchSlot.hold('resume');
      } else if (msg.type === 'browser_live_stop') {
        doStop(String(msg.data?.reason ?? 'user_stop'));
      } else if (msg.type === 'browser_live_input') {
        // 协作输入（技术方案 2026-11-27 §5.1）：后端已做属主校验与限速，
        // sidecar 再校验/限速/路由后注入 CDP。用户在页面上操作 = 续租（§3.1）
        touchActivity();
        applyInput(msg.data);
      } else if (msg.type === 'browser_live_quality') {
        // 协作画质反馈（§16.1）：后端已做属主校验与限速，sidecar 校验档位后切采集参数
        applyQuality(msg.data);
      } else if (msg.type === 'error') {
        // 后端拒绝（含 runner token 过期）：不再直接自杀（§3.6/D11）——关连接走 onclose
        // 的指数退避重读 runner.token，下一条命令落盘的新 token 会把重连带回来
        log('backend error frame', JSON.stringify(msg.data ?? {}));
        try { ws.close(); } catch { /* onclose 会跟进 */ }
      }
    };
    ws.onclose = () => {
      sinks.clear();
      // 观看槽随连接断开一并释放：重连后由后端 connected 对齐帧按当前观看态重建（R2）。
      // 瞬断窗口内停止采集——帧本来也无法送达（sink 已清），省的是采集编码 CPU
      watchSlot.release('runner_close');
      // 租约模式（§3.6/D11）：无限指数退避（2s 翻倍至 5min 封顶）直到空闲到期或收到停止
      // ——后端滚动发布几分钟的窗口不应再等效「全量浏览器被关」。租约时钟仍在走：
      // 重连失败拖满 30 分钟空闲由 doStop 收口，不产生新的永生路径。
      const delay = runnerRetryDelayMs(attempts);
      attempts += 1;
      log(`runner ws closed, retry ${attempts} in ${Math.round(delay / 1000)}s`);
      setTimeout(connect, delay).unref?.();
    };
  };
  connect();
}

// ---------- 停止：Browser.close 杀掉 CLI 拉起的浏览器 ----------
let stopRequested = false;
function doStop(reason) {
  if (stopRequested) return; // 幂等：崩溃护栏与租约/停止同时触发时只关一次
  stopRequested = true;
  if (leaseTimer) { clearInterval(leaseTimer); leaseTimer = null; }
  log('stop requested reason=', reason);
  for (const entry of browsers.values()) {
    entry.stopping = true;
    try { entry.ws?.send(JSON.stringify({ id: 999_000, method: 'Browser.close', params: {} })); } catch { /* ignore */ }
  }
  // 浏览器退出有 1~2s 延迟（POC P5）；到点即广播 stopped 并退出，不等判死流程。
  // 此路径浏览器确定被杀，端口文件一并清掉（区别于超时/异常退出——那边保留文件供崩溃恢复）
  setTimeout(() => {
    emitStopped(reason);
    // 归属检查同 cleanupFiles：host.pid 易主说明新实例已接管，共享文件不归我删
    let ownsFiles = true;
    try {
      const raw = readFileSync(HOST_PID, 'utf8').trim();
      if (raw && Number(raw) !== process.pid) ownsFiles = false;
    } catch { /* 无 pid 文件，视为仍归我 */ }
    if (ownsFiles) {
      // 端口文件归属校验（审计问题 9）：内容已指向别的端口 = 换端口重启的新浏览器所有
      for (const [cliSession, entry] of [...browsers.entries()]) removePortFileIfOwns(cliSession, entry);
      // 租约时钟随进程终止：activity 文件保留（下一次 open 的 wrapper 会 touch 续租；
      // runner.token 同理留给新 sidecar 复用，均无陈旧风险——读到的是旧时间戳只会提前续租检查）
    }
    exitSoon(500, `stop_${reason}`);
  }, 1800).unref?.();
}

// ---------- 启动 ----------
if (MODE === 'local') startLocalServer();
else startCloudClient();
startPortWatcher();
// 旧 2h「只广播 stopped、不关浏览器」定时器已删除（租约方案 §3.1）：它与租约冲突，且会把
// 直播状态打成已结束而 Chrome 还在。进程寿命由空闲租约（30 分钟无活动）与可控出口的 doStop 管理。
setTimeout(() => {
  if (!connectEver) exitSoon(0, 'no_cdp_ever');
}, CONNECT_WAIT_MS).unref?.();
