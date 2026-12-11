/**
 * browser-live-url 纯函数回归：MAO_BASE_URL 的三种合法写法（站点根 / `/api` / `/api/v1`）
 * 都必须归一成同一个 runner WS 入口，避免新部署默认带 `/api` 时拼出 `/api/api/ws/stream`。
 * 本地跑 `node --test browser-live-url.test.mjs`。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRunnerWsUrl } from './browser-live-url.mjs';

test('站点根补默认 /api', () => {
  assert.equal(buildRunnerWsUrl('https://mao.example.com'), 'wss://mao.example.com/api/ws/stream');
});

test('已带 /api 不重复拼接（新部署 upload.baseUrl 的默认形态）', () => {
  assert.equal(buildRunnerWsUrl('https://mao.example.com/api'), 'wss://mao.example.com/api/ws/stream');
  assert.equal(buildRunnerWsUrl('https://mao.example.com/api/'), 'wss://mao.example.com/api/ws/stream');
});

test('/api/v1 归一为 /api（与 mao-cli / 前端 wsBaseUrl 同口径）', () => {
  assert.equal(buildRunnerWsUrl('https://mao.example.com/api/v1'), 'wss://mao.example.com/api/ws/stream');
  assert.equal(buildRunnerWsUrl('https://mao.example.com/api/v1/'), 'wss://mao.example.com/api/ws/stream');
});

test('http 转 ws、https 转 wss，并保留端口', () => {
  assert.equal(buildRunnerWsUrl('http://127.0.0.1:9080'), 'ws://127.0.0.1:9080/api/ws/stream');
  assert.equal(buildRunnerWsUrl('https://mao.example.com:8443/api'), 'wss://mao.example.com:8443/api/ws/stream');
});

test('站点部署在子路径时保留该前缀', () => {
  assert.equal(buildRunnerWsUrl('https://mao.example.com/mao'), 'wss://mao.example.com/mao/api/ws/stream');
  assert.equal(buildRunnerWsUrl('https://mao.example.com/mao/api'), 'wss://mao.example.com/mao/api/ws/stream');
});

test('空值 / 纯空白返回空串', () => {
  assert.equal(buildRunnerWsUrl(''), '');
  assert.equal(buildRunnerWsUrl('   '), '');
  assert.equal(buildRunnerWsUrl(undefined), '');
});
