import { describe, expect, it } from 'vitest';
import { containerMcpEnv } from './container-mcp-bridge.js';
import type { RuntimeEnvelope } from './runtime-channel-protocol.js';

/**
 * MCP 子进程 env 的会话语义（2026-12）：容器侧从 envelope.sessionId 注入 MAO_SESSION_ID，
 * 供 MCP server 里的 mao-cli 使用 `--session-id current`。
 */
describe('containerMcpEnv session id', () => {
  function envelope(overrides: Partial<RuntimeEnvelope>): RuntimeEnvelope {
    return {
      userId: 7,
      sessionId: null,
      workspace: null,
      home: null,
      runtimeDir: null,
      gitTokens: {},
      maoToken: null,
      maoBaseUrl: null,
      ecpToken: null,
      companySsoToken: null,
      larkUat: null,
      depsEnv: {},
      envVars: {},
      ...overrides,
    } as RuntimeEnvelope;
  }

  it('注入 envelope.sessionId 为 MAO_SESSION_ID', () => {
    const env = containerMcpEnv({}, envelope({ sessionId: 42 }));
    expect(env.MAO_SESSION_ID).toBe('42');
  });

  it('无会话 / 无 envelope 时不注入', () => {
    expect(containerMcpEnv({}, envelope({ sessionId: null })).MAO_SESSION_ID).toBeUndefined();
    expect(containerMcpEnv({}, undefined).MAO_SESSION_ID).toBeUndefined();
    expect(containerMcpEnv({}, envelope({ sessionId: 0 })).MAO_SESSION_ID).toBeUndefined();
    expect(containerMcpEnv({}, envelope({ sessionId: -3 })).MAO_SESSION_ID).toBeUndefined();
    expect(containerMcpEnv({}, envelope({ sessionId: 1.5 })).MAO_SESSION_ID).toBeUndefined();
  });
});