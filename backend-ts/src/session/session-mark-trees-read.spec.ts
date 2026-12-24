import { describe, expect, it, vi } from 'vitest';
import { BusinessException } from '../common/business-exception.js';
import { SessionService } from './session.service.js';

function serviceWith(repo: Record<string, unknown>): SessionService {
  return new SessionService(
    repo as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
}

describe('SessionService.markOwnedTreesRead', () => {
  it('只清本人主会话和未归档边路任务的未读', async () => {
    const clearUnreadForOwnedIds = vi.fn(async () => undefined);
    const service = serviceWith({
      listIdsAccessibleByUser: vi.fn(async () => [1]),
      listIdsOwnedByUser: vi.fn(async () => [1]),
      listDescendantSideTasksByRoots: vi.fn(async () => new Map([[1, [{ id: 9 }, { id: 1 }]]])),
      clearUnreadForOwnedIds,
    });

    await expect(service.markOwnedTreesRead(7, [1, 2, 1])).resolves.toEqual([1]);
    expect(clearUnreadForOwnedIds).toHaveBeenCalledWith(7, [1, 9]);
  });

  it('空列表不查库', async () => {
    const listIdsOwnedByUser = vi.fn();
    const service = serviceWith({ listIdsOwnedByUser });
    await expect(service.markOwnedTreesRead(7, [])).resolves.toEqual([]);
    expect(listIdsOwnedByUser).not.toHaveBeenCalled();
  });

  it('超过 500 个拒绝', async () => {
    const service = serviceWith({});
    const ids = Array.from({ length: 501 }, (_, i) => i + 1);
    await expect(service.markOwnedTreesRead(7, ids)).rejects.toBeInstanceOf(BusinessException);
  });
});
