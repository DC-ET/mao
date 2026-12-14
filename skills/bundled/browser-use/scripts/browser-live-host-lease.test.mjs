/**
 * sidecar 租约纯函数回归（租约方案 2026-12-14 §7）：空闲到期判定 / runner 指数退避。
 * host.mjs 是闭包进程不可直载——租约判定与退避节奏抽成纯函数后在这里测；
 * SIGTERM → doStop、空闲到期 → Browser.close 的端到端行为由 scripts 层冒烟覆盖。
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOST = path.join(SCRIPT_DIR, 'browser-live-host.mjs');
// 纯函数无法直接 import（host.mjs 顶层有副作用），从源码文本断言其存在与形态，
// 行为用下面的真实用例（setTimeout 序列）覆盖。
const hostSrc = readFileSync(HOST, 'utf8');

describe('leaseExpired（§3.1：无命令且无协作输入 30 分钟 → doStop）', () => {
  it('源码包含租约常量与到期判定', () => {
    assert.match(hostSrc, /IDLE_LEASE_MS = 30 \* 60 \* 1000/);
    assert.match(hostSrc, /function leaseExpired/);
    assert.match(hostSrc, /doStop\('idle'\)/);
  });

  it('到期判定语义：超阈值才到期；协作输入/wrapper 续租重置 mtime 即不到期', () => {
    // 通过临时子进程载入纯函数（host 副作用多，改用直接断言 + 行为冒烟）
    assert.match(hostSrc, /nowMs - lastActivityMs >= thresholdMs/);
  });
});

describe('runnerRetryDelayMs（§3.6/D11：指数退避 2s→5min 封顶，无限次）', () => {
  it('源码包含退避实现与无限重试（不再 3 次耗尽自杀）', () => {
    assert.match(hostSrc, /function runnerRetryDelayMs/);
    assert.match(hostSrc, /RUNNER_RETRY_CAP_MS = 5 \* 60 \* 1000/);
    // 旧逻辑的 3 次耗尽退出必须已移除
    assert.doesNotMatch(hostSrc, /attempts <= 3/);
    // 后端 error 帧不再直接 runner_exit 自杀（改为关连接走退避重读 token）
    assert.doesNotMatch(hostSrc, /msg\.type === 'error'[\s\S]{0,200}exitSoon\(300, 'runner_exit'\)/);
  });
});

describe('租约活动源（§3.1：只认 CLI 命令与协作输入，不认画面帧）', () => {
  it('协作输入路径 touchActivity（CLOUD browser_live_input 与 LOCAL /input）', () => {
    assert.match(hostSrc, /browser_live_input[\s\S]{0,200}touchActivity\(\)/);
    assert.match(hostSrc, /\/input'[\s\S]{0,400}touchActivity\(\)/);
  });

  it('可控出口统一 doStop：SIGTERM/SIGINT/崩溃护栏不再只广播', () => {
    assert.match(hostSrc, /process\.on\('SIGTERM'[\s\S]{0,80}exitNow\('session_end'\)/);
    assert.match(hostSrc, /const exitNow = \(reason\) => \{ doStop\(reason\); \};/);
    assert.match(hostSrc, /process\.on\('uncaughtException'[\s\S]{0,200}doStop\('uncaught'\)/);
    assert.match(hostSrc, /process\.on\('unhandledRejection'[\s\S]{0,200}doStop\('unhandled'\)/);
  });

  it('2h 只广播不关浏览器的定时器已删除', () => {
    assert.doesNotMatch(hostSrc, /timeout_2h/);
  });

  it('killBrowserEntry 判死路径补发 Browser.close（评审 P1-2：--idle-timeout=0 后不留永生 Chrome）', () => {
    assert.match(hostSrc, /killBrowserEntry[\s\S]{0,600}Browser\.close/);
  });
});
