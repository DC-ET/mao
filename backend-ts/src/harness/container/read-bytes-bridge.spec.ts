import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { useTmpDir } from '../../testing/tmp-dir.js';
import { DockerSendBytesBridge } from './read-bytes-bridge.js';
import type { DockerToolRouter } from './docker-tool-router.js';
import { openSendBytesStream, sendToolRoundContext } from '../tool/impl/send-file-bytes.js';

function makeBridge(uploadOriginProvider?: () => Promise<string | null>, sessionAgentIdOf?: (sessionId: number) => Promise<number | null>) {
  const base = useTmpDir('mao-bridge-');
  const uploadDir = join(base, 'uploads');
  const runtimeDir = join(base, 'runtime');
  const shareDir = join(base, 'share');
  const openReadStream = vi.fn(async () => null);
  const bridge = new DockerSendBytesBridge({
    router: { openReadStream } as unknown as DockerToolRouter,
    runtimeResolver: { resolveUserHomeDir: (userId: number) => join(base, 'users', String(userId)) } as never,
    runtimeDir,
    uploadDir,
    shareDir,
    // 容器键第二维（2026-11-07 复合容器方案 §5.8）：缺省按会话固定返回 agent 5
    sessionAgentIdOf: sessionAgentIdOf ?? (async () => 5),
    uploadOriginProvider,
  });
  return { bridge, openReadStream, uploadDir, runtimeDir, shareDir, base };
}

describe('DockerSendBytesBridge', () => {
  it('extraRoots covers own uploads/{uid} without leaking the flat root or other users', () => {
    const { bridge, uploadDir, runtimeDir, shareDir, base } = makeBridge();
    const roots = bridge.extraRoots(7);
    expect(roots).toContain(join(uploadDir, '7'));
    expect(roots).toContain(join(runtimeDir, '7'));
    expect(roots).toContain(join(base, 'users', '7'));
    expect(roots).toContain(shareDir);
    expect(roots).toContain('/tmp');
    // 平坦 uploads 根与其他用户子目录都不得放行
    expect(roots).not.toContain(uploadDir);
    expect(roots.some((r) => r.endsWith('/8'))).toBe(false);
  });

  it('host fallback reads files under the agent share dir (report #22)', async () => {
    const { bridge, shareDir, base } = makeBridge();
    const shareAgentDir = join(shareDir, 'agents', '5');
    const workspace = join(base, 'workspace');
    mkdirSync(shareAgentDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const file = join(shareAgentDir, 'lineage-4223-preview.png');
    writeFileSync(file, 'png-bytes');
    // openReadStream 桩返回 null = host 用户不走容器，落到宿主机严格解析
    const sandbox = { getEffectiveWorkspaceRoot: () => workspace } as never;
    const opened = await openSendBytesStream(
      file, sandbox, bridge, { userId: 7, sessionId: 11, workspace }, 1024,
    );
    const chunks: Buffer[] = [];
    for await (const chunk of opened.stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    expect(Buffer.concat(chunks).toString()).toBe('png-bytes');
  });

  it('extraRoots without a user only keeps /tmp', () => {
    const { bridge } = makeBridge();
    expect(bridge.extraRoots(null)).toEqual(['/tmp']);
  });

  it('forwards openStream to the container router and skips it without a user', async () => {
    const { bridge, openReadStream } = makeBridge();
    const input = { userId: 7, sessionId: 11, workspace: '/ws/7', path: 'a.png', maxBytes: 1024 };
    await bridge.openStream(input);
    // agentId 由 sessionAgentIdOf 按会话解析（缺省桩恒返 5）后透传
    expect(openReadStream).toHaveBeenCalledWith({ ...input, agentId: 5 });

    openReadStream.mockClear();
    expect(await bridge.openStream({ ...input, userId: null })).toBeNull();
    expect(openReadStream).not.toHaveBeenCalled();
  });

  it('openStream: 轮快照存在时优先于按会话查库兜底（切 Agent 不路由分裂）', async () => {
    // round-1 review Bug 1 回归：dispatcher 经 AsyncLocalStorage 注入按轮快照的 agentId；
    // 会话行已是新 Agent（9）时桥仍用快照 5 路由——同一轮 docker-only 工具与 send 工具同容器
    const { bridge, openReadStream } = makeBridge(undefined, async () => 9);
    const input = { userId: 7, sessionId: 11, workspace: '/ws/7', path: 'a.png', maxBytes: 1024 };
    await sendToolRoundContext.run({ agentId: 5 }, async () => {
      await bridge.openStream(input);
    });
    expect(openReadStream).toHaveBeenCalledWith({ ...input, agentId: 5 });
    // 无快照（host 用户路径）时回落查库值
    await bridge.openStream(input);
    expect(openReadStream).toHaveBeenLastCalledWith({ ...input, agentId: 9 });
  });

  it('openStream: 会话不存在（agentId 不可得）时明确报错不派发', async () => {
    const { bridge, openReadStream } = makeBridge(undefined, async () => null);
    await expect(bridge.openStream({ userId: 7, sessionId: 11, workspace: '/ws/7', path: 'a.png', maxBytes: 1024 }))
      .rejects.toThrow(/无法路由/);
    expect(openReadStream).not.toHaveBeenCalled();
  });

  it('foreignPathMessage: 他人 uploads 给出带公开 URL 的可执行文案', async () => {
    let origin: string | null = 'https://mao.example.com';
    const { bridge, uploadDir } = makeBridge(async () => origin);
    const message = await bridge.foreignPathMessage(join(uploadDir, '17', 'gen-1.png'), 67);
    expect(message).toContain('其他成员的产物目录');
    expect(message).toContain('https://mao.example.com/uploads/17/gen-1.png');
    // URL 不可得时降级为「向系统索取链接」，仍可执行
    origin = null;
    const degraded = await bridge.foreignPathMessage(join(uploadDir, '17', 'gen-1.png'), 67);
    expect(degraded).toContain('向系统索取链接');
  });

  it('foreignPathMessage: 他人 runtime 无公开 URL；本人路径与非绝对路径不拦截', async () => {
    const { bridge, uploadDir, runtimeDir } = makeBridge(async () => 'https://mao.example.com');
    const runtimeMessage = await bridge.foreignPathMessage(join(runtimeDir, '17', '1607', 'shellOutput', 'x.out'), 67);
    expect(runtimeMessage).toContain('其他成员的会话运行目录');
    expect(runtimeMessage).toContain('无公开 URL');
    expect(await bridge.foreignPathMessage(join(uploadDir, '67', 'mine.png'), 67)).toBeNull();
    expect(await bridge.foreignPathMessage(join(runtimeDir, '67', '1607', 'x.out'), 67)).toBeNull();
    expect(await bridge.foreignPathMessage('chat-files/a.png', 67)).toBeNull();
    expect(await bridge.foreignPathMessage(join(uploadDir, '17', 'gen.png'), null)).toBeNull();
  });

  it('foreignPathMessage: 非 uid 首段（平坦文件 / releases / channels）不做跨成员归因', async () => {
    const { bridge, uploadDir, runtimeDir } = makeBridge(async () => 'https://mao.example.com');
    expect(await bridge.foreignPathMessage(join(uploadDir, '0aa0dc1a-dead.png'), 67)).toBeNull();
    expect(await bridge.foreignPathMessage(join(uploadDir, 'releases', 'latest.yml'), 67)).toBeNull();
    expect(await bridge.foreignPathMessage(join(runtimeDir, 'channels', 'x.sock'), 67)).toBeNull();
    // 纯数字首段仍按成员判定（170 与 17 是不同用户）
    const hit = await bridge.foreignPathMessage(join(uploadDir, '170', 'x.png'), 67);
    expect(hit).toContain('其他成员的产物目录');
    expect(hit).toContain('/uploads/170/x.png');
  });

  it('foreignPathMessage: publicUrl 片段编码空格与 # ?', async () => {
    const { bridge, uploadDir } = makeBridge(async () => 'https://mao.example.com');
    const message = await bridge.foreignPathMessage(join(uploadDir, '17', 'a b#c?d.png'), 67);
    expect(message).toContain('https://mao.example.com/uploads/17/a%20b%23c%3Fd.png');
  });

  it('foreignPathMessage: edit 场景（hint）URL 只标注转发用途，出路走 hint', async () => {
    const { bridge, uploadDir, runtimeDir } = makeBridge(async () => 'https://mao.example.com');
    const message = await bridge.foreignPathMessage(
      join(uploadDir, '17', 'gen.png'), 67, '改图请重新生成，或由该成员本人操作',
    );
    // edit_image 不接受 URL：不得再引导「请改用其转发」，URL 仅标注为 send_* 转发用途
    expect(message).toContain('可用于 send_* 转发');
    expect(message).not.toContain('请改用其转发');
    expect(message).toContain('改图请重新生成，或由该成员本人操作');
    // runtime 分支：hint 替代默认出路建议，避免两句建议连读
    const runtimeMessage = await bridge.foreignPathMessage(
      join(runtimeDir, '17', '1607', 'shellOutput', 'x.out'), 67, '改图请重新生成，或由该成员本人操作',
    );
    expect(runtimeMessage).toContain('改图请重新生成，或由该成员本人操作');
    expect(runtimeMessage).not.toContain('请让该成员本人操作，或重新生成到共享位置');
    // 无 hint（send_* 工具）：保持「请改用其转发」的可执行引导
    const sendMessage = await bridge.foreignPathMessage(join(uploadDir, '17', 'gen.png'), 67);
    expect(sendMessage).toContain('请改用其转发');
  });
});
