import { describe, expect, it, vi } from 'vitest';
import { ActivityService, PROGRESS_NOTE_ACTIVITY_TYPE, PROGRESS_NOTE_HISTORY_LIMIT } from './activity.service.js';
import type { SessionActivityRepository } from './activity.repository.js';
import type { SessionActivity } from './types.js';

function stubRepo(): SessionActivityRepository {
  return {
    insert: vi.fn(async (activity: SessionActivity) => {
      activity.id = 4242;
      return 4242;
    }),
    listBySession: vi.fn(async () => []),
    selectBySessionAndType: vi.fn(async () => []),
  } as unknown as SessionActivityRepository;
}

describe('ActivityService 执行进展播报', () => {
  it('recordProgressNote 写 progress_note 行并回传自增 id', async () => {
    const repo = stubRepo();
    const service = new ActivityService(repo);

    const { id } = await service.recordProgressNote(7, '正在查日志', 900, 16);

    expect(id).toBe(4242);
    expect(repo.insert).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 7,
      type: PROGRESS_NOTE_ACTIVITY_TYPE,
      target: null,
      summary: '正在查日志',
      detailJson: JSON.stringify({ anchorMsgId: 900, round: 16 }),
      status: 'SUCCESS',
      durationMs: null,
    }));
  });

  it('recordProgressNote 的 detail_json 可存 null 锚点（仅实时可见的播报）', async () => {
    const repo = stubRepo();
    const service = new ActivityService(repo);

    await service.recordProgressNote(7, '正在部署', null, 16);

    expect(repo.insert).toHaveBeenCalledWith(expect.objectContaining({
      detailJson: JSON.stringify({ anchorMsgId: null, round: 16 }),
    }));
  });

  it('listProgressNotes 按类型与默认上限查询', async () => {
    const repo = stubRepo();
    const service = new ActivityService(repo);

    await service.listProgressNotes(7);

    expect(repo.selectBySessionAndType).toHaveBeenCalledWith(7, PROGRESS_NOTE_ACTIVITY_TYPE, PROGRESS_NOTE_HISTORY_LIMIT);
  });

  it('listProgressNotes 支持自定义上限', async () => {
    const repo = stubRepo();
    const service = new ActivityService(repo);

    await service.listProgressNotes(7, 10);

    expect(repo.selectBySessionAndType).toHaveBeenCalledWith(7, PROGRESS_NOTE_ACTIVITY_TYPE, 10);
  });

  it('播报文本超 512 字被 service 层兜底截断（展示上限 120 字由清洗保证）', async () => {
    const repo = stubRepo();
    const service = new ActivityService(repo);

    await service.recordProgressNote(7, 'x'.repeat(600), 900, 16);

    const inserted = vi.mocked(repo.insert).mock.calls[0][0];
    expect(inserted.summary).toHaveLength(512);
  });
});
