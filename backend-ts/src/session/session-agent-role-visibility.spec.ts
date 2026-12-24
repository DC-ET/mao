import { describe, expect, it, vi } from 'vitest';
import { BusinessException } from '../common/business-exception.js';
import { SessionService } from './session.service.js';
import type { FileChangeRepository, MessageRepository, SessionRepository } from './session.repository.js';
import type { AgentLookup, AgentRef } from './types.js';
import type { PathSandbox } from '../harness/safety/path-sandbox.js';
import type { EnvironmentInfoProvider } from '../harness/core/environment-info.js';
import type { GitOperationService } from './git-operation.service.js';
import type { SessionCompactionService } from './session-compaction.service.js';
import type { SessionCompactionEventService } from './session-compaction-event.service.js';

const visibleAgent: AgentRef = { id: 5, name: 'Ops', enabled: 1, clientVisible: 1 };
const hiddenAgent: AgentRef = { id: 6, name: 'Hidden', enabled: 1, clientVisible: 0 };

function makeService(agent: AgentRef, visible: boolean) {
  const sessionRepo = {
    insert: vi.fn(async (session: { id?: number }) => {
      session.id = 99;
      return 99;
    }),
  } as unknown as SessionRepository;
  const service = new SessionService(
    sessionRepo,
    { insert: vi.fn() } as unknown as MessageRepository,
    { listBySession: vi.fn(async () => []) } as unknown as FileChangeRepository,
    {
      findById: vi.fn(async () => agent),
      requireDefaultAgent: vi.fn(async () => agent),
    } as unknown as AgentLookup,
    { findById: vi.fn(async () => null), findDefault: vi.fn(async () => null) } as never,
    { ensure: vi.fn(), getWorkspaceRoot: () => '/opt/mao-data/workspace' } as unknown as PathSandbox,
    { detect: vi.fn(async () => ({ isGit: false, platform: 'linux', shell: '/bin/bash', osVersion: 'Linux' })) } as unknown as EnvironmentInfoProvider,
    {} as never,
    {} as GitOperationService,
    {} as SessionCompactionService,
    {} as SessionCompactionEventService,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined,
    { isAgentVisibleToUser: vi.fn(async () => visible) },
  );
  return { service, sessionRepo };
}

describe('SessionService client agent gate', () => {
  it('rejects clientVisible=0 when enforceClientAgent is on', async () => {
    const { service, sessionRepo } = makeService(hiddenAgent, true);
    const err = await service.createSession(
      7, 6, 't', 'LOCAL', '/tmp/ws',
      null, null, null, null, null, null, null, null, null, null, 'embed',
      null, null, { enforceClientModel: true, enforceClientAgent: true },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BusinessException);
    expect((err as BusinessException).message).toBe('该 Agent 不对客户端开放');
    expect(sessionRepo.insert).not.toHaveBeenCalled();
  });

  it('rejects role-invisible agents even when source is embed', async () => {
    const { service, sessionRepo } = makeService(visibleAgent, false);
    const err = await service.createSession(
      7, 5, 't', 'LOCAL', '/tmp/ws',
      null, null, null, null, null, null, null, null, null, null, 'embed',
      null, null, { enforceClientModel: true, enforceClientAgent: true },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BusinessException);
    expect((err as BusinessException).message).toBe('该 Agent 对当前账号不可用');
    expect(sessionRepo.insert).not.toHaveBeenCalled();
  });

  it('lets internal createSession skip the client agent gate', async () => {
    const { service, sessionRepo } = makeService(hiddenAgent, false);
    await service.createSession(7, 6, 't', 'LOCAL', '/tmp/ws');
    expect(sessionRepo.insert).toHaveBeenCalled();
  });
});
