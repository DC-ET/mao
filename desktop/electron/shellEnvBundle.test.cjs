'use strict'

/**
 * 会话 shell 环境包本地侧（技术方案 2026-12-04-unified-local-shell-env）回归：
 * 覆盖 `desktop/electron/localShell.cjs` 的纯逻辑（与 agent-cli vendor 字节一致）。
 *
 * - `mergeSessionShellEnv` / `applySessionShellEnv`：export/unset 语义与 CLOUD 对齐；
 * - `writeAskpassScript`：askpass 落盘 + GIT_ASKPASS 指向；
 * - `isSessionShellEnvUsable`：会话不匹配 / 过期即弃；
 * - `createSessionShellEnvCache`：token 绑定失效（换号后旧包不得复用）。
 */

const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')

const {
  mergeSessionShellEnv,
  applySessionShellEnv,
  writeAskpassScript,
  isSessionShellEnvUsable,
  SHELL_ENV_MANAGED_KEYS,
} = require('./localShell.cjs')
const { createSessionShellEnvCache } = require('./shellEnvBundle.cjs')

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mao-shell-env-'))
}

function bundle(overrides = {}) {
  return {
    sessionId: 7,
    workspace: '/tmp/ws',
    expiresAt: Date.now() + 60_000,
    env: {
      MAO_TOKEN: 'shell-jwt',
      ECP_TOKEN: 'ecp-token',
      MAO_SESSION_ID: '7',
      MAO_BASE_URL: 'https://mao.example.com',
      NPM_REGISTRY: 'https://mirror.internal',
    },
    unset: [],
    gitAskpassScript: null,
    ...overrides,
  }
}

const BASH_PROTOCOL = {
  envSet: (name, value) => `export ${name}='${value}'`,
  envUnset: (name) => `unset ${name}`,
}

test('mergeSessionShellEnv 覆盖本机 env 并删除 unset 键', () => {
  const base = { PATH: '/usr/bin', TERM: 'dumb' }
  const env = mergeSessionShellEnv(base, bundle({ unset: ['MAO_SESSION_ID'] }), tmpDir())
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.TERM, 'dumb')
  assert.equal(env.MAO_TOKEN, 'shell-jwt')
  assert.equal(env.ECP_TOKEN, 'ecp-token')
  assert.equal(env.NPM_REGISTRY, 'https://mirror.internal')
  // unset 键不得留在 spawn env（否则常驻 shell 会带上上一轮的值）
  assert.equal(env.MAO_SESSION_ID, undefined)
})

test('mergeSessionShellEnv 忽略脏值且无包时原样返回本机 env', () => {
  const base = { PATH: '/usr/bin' }
  const env = mergeSessionShellEnv(base, { sessionId: 7, env: { MAO_TOKEN: '', OTHER: null } }, tmpDir())
  assert.deepEqual(env, { PATH: '/usr/bin' })
  assert.deepEqual(mergeSessionShellEnv(base, null, tmpDir()), { PATH: '/usr/bin' })
})

test('mergeSessionShellEnv 落 askpass 并把 GIT_ASKPASS 指向本机路径', () => {
  const dir = tmpDir()
  const env = mergeSessionShellEnv({}, bundle({
    env: { GIT_TOKEN_git_example_com: 'tok' },
    gitAskpassScript: '#!/bin/bash\necho oauth2\n',
  }), dir)
  assert.equal(env.GIT_TOKEN_git_example_com, 'tok')
  const script = String(env.GIT_ASKPASS)
  assert.ok(script.replace(/\\/g, '/').startsWith(dir.replace(/\\/g, '/')))
  assert.match(fs.readFileSync(script, 'utf8'), /oauth2/)
})

test('applySessionShellEnv 生成 export + unset 行', () => {
  const lines = []
  const session = { writeStdin: (data) => lines.push(data) }
  const count = applySessionShellEnv(
    session, BASH_PROTOCOL,
    bundle({ unset: ['COMPANY_SSO_TOKEN'] }),
    tmpDir(),
  )
  assert.ok(count > 0)
  assert.ok(lines.some((line) => line.includes("export MAO_TOKEN='shell-jwt'")))
  assert.ok(lines.some((line) => line.includes('unset COMPANY_SSO_TOKEN')))
})

test('applySessionShellEnv 对每个键只写一次（含 MAO_SESSION_ID / WORKSPACE）', () => {
  // 回归（Bug 1）：main.cjs 曾在 bundle 写入之后再补写 MAO_SESSION_ID / MAO_SESSION_WORKSPACE，
  // 同一条命令前出现重复 export。环境包已含这两项，写入方不得再写第二遍。
  const lines = []
  const session = { writeStdin: (data) => lines.push(data) }
  applySessionShellEnv(
    session, BASH_PROTOCOL,
    bundle({ env: { MAO_SESSION_ID: '7', MAO_SESSION_WORKSPACE: '/ws/a' } }),
    tmpDir(),
  )
  const joined = lines.join('')
  for (const key of ['MAO_SESSION_ID', 'MAO_SESSION_WORKSPACE']) {
    const count = (joined.match(new RegExp(`export ${key}=`, 'g')) || []).length
    assert.equal(count, 1, `${key} 必须恰好写入一次，实际 ${count} 次`)
  }
})

test('applySessionShellEnv 无包时只清凭据键，不动本机其它环境', () => {
  const lines = []
  const session = { writeStdin: (data) => lines.push(data) }
  applySessionShellEnv(session, BASH_PROTOCOL, null, tmpDir())
  const joined = lines.join('')
  for (const key of SHELL_ENV_MANAGED_KEYS) {
    assert.ok(joined.includes(`unset ${key}`), `expected unset ${key}`)
  }
  assert.ok(!joined.includes('unset PATH'))
})

test('writeAskpassScript 空内容 / 不可写目录返回 null', () => {
  const dir = tmpDir()
  assert.equal(writeAskpassScript(dir, 7, ''), null)
  // 「不可写目录」用「父路径是文件（ENOTDIR）」构造，不写 /proc 之类的假想路径：
  // Linux + Node 24 下 `fs.mkdirSync('/proc/xxx', { recursive: true })` 会永久阻塞
  // （不是抛错），整个测试文件随之挂死。ENOTDIR 在所有平台都是同步抛错。
  const blocker = path.join(dir, 'not-a-dir')
  fs.writeFileSync(blocker, 'x')
  assert.equal(writeAskpassScript(blocker, 7, '#!/bin/bash\n'), null)
})

test('writeAskpassScript 落盘 0700：POSIX 上 git 经 shell 执行脚本，必须有可执行位', () => {
  const dir = tmpDir()
  const script = writeAskpassScript(dir, 7, '#!/bin/bash\necho oauth2\n')
  assert.ok(script)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(script).mode & 0o777, 0o700)
  }
})

test('isSessionShellEnvUsable 校验会话与过期时间', () => {
  const now = Date.now()
  assert.equal(isSessionShellEnvUsable(bundle({ expiresAt: now + 1000 }), 7, now), true)
  assert.equal(isSessionShellEnvUsable(bundle({ expiresAt: now - 1 }), 7, now), false)
  assert.equal(isSessionShellEnvUsable(bundle({ expiresAt: now + 1000 }), 8, now), false)
  assert.equal(isSessionShellEnvUsable(null, 7, now), false)
  assert.equal(isSessionShellEnvUsable(bundle({ env: null }), 7, now), false)
})

test('缓存：登录态变化后旧包不得复用', () => {
  const cache = createSessionShellEnvCache({
    isUsable: (b, id, now) => isSessionShellEnvUsable(b, id, now),
  })
  cache.invalidate('token-a')
  cache.set(7, bundle())
  assert.equal(cache.get(7)?.env?.MAO_TOKEN, 'shell-jwt')

  cache.invalidate('token-b')
  assert.equal(cache.get(7), null)
  assert.equal(cache.size(), 0)
})

test('缓存：过期包不写入 / 读取即清理', () => {
  let clock = 1_000
  const cache = createSessionShellEnvCache({
    now: () => clock,
    isUsable: (b, id, now) => isSessionShellEnvUsable(b, id, now),
  })
  cache.invalidate('t')
  cache.set(7, bundle({ expiresAt: 1_500 }))
  assert.ok(cache.get(7))
  clock = 2_000
  assert.equal(cache.get(7), null)
  assert.equal(cache.size(), 0)
})

test('缓存：容量上限淘汰最旧会话', () => {
  const cache = createSessionShellEnvCache({
    maxEntries: 2,
    isUsable: (b, id, now) => isSessionShellEnvUsable(b, id, now),
  })
  cache.invalidate('t')
  cache.set(1, bundle({ sessionId: 1 }))
  cache.set(2, bundle({ sessionId: 2 }))
  cache.set(3, bundle({ sessionId: 3 }))
  assert.equal(cache.size(), 2)
  assert.equal(cache.get(1), null)
  assert.ok(cache.get(3))
})

test('缓存：同号会话跨站点不得命中旧站点的凭据包', () => {
  let host = 'mao-a.example.com'
  const cache = createSessionShellEnvCache({
    isUsable: (b, id, now) => isSessionShellEnvUsable(b, id, now),
    scopeKey: () => host,
  })
  cache.invalidate('same-user-token')
  cache.set(5, bundle({ sessionId: 5, env: { MAO_TOKEN: 'A-SECRET' } }))
  assert.equal(cache.get(5)?.env?.MAO_TOKEN, 'A-SECRET')

  // 切站点：同一账号同一 token，sessionId 各自从 5 编号 → 不得读到 A 站的包
  host = 'mao-b.example.com'
  assert.equal(cache.get(5), null)

  // B 站自己的包正常存取，且不会回串到 A 站
  cache.set(5, bundle({ sessionId: 5, env: { MAO_TOKEN: 'B-SECRET' } }))
  assert.equal(cache.get(5)?.env?.MAO_TOKEN, 'B-SECRET')
  host = 'mao-a.example.com'
  assert.equal(cache.get(5), null)
})

test('缓存：scopeKey 抛错时退化为单站点而不是崩溃', () => {
  const cache = createSessionShellEnvCache({
    isUsable: (b, id, now) => isSessionShellEnvUsable(b, id, now),
    scopeKey: () => { throw new Error('config unavailable') },
  })
  cache.invalidate('t')
  cache.set(5, bundle({ sessionId: 5 }))
  assert.ok(cache.get(5))
})
