import { describe, expect, it } from 'vitest';
import { latestActivityTime, parseContextManifest, parseFailureReason, sessionActivityRaw, toAdminSessionVO, toSessionVO, userMessagePreview } from './session-vo.js';

describe('parseContextManifest', () => {
  it('parses a stored snapshot and drops broken json', () => {
    const raw = JSON.stringify({
      sections: [{ key: 'messages', label: '会话消息', tokens: 4000, count: 11 }],
      memoryIds: [3],
      estimatedWindowTokens: 256000,
    });
    expect(parseContextManifest(raw)?.sections[0]?.key).toBe('messages');
    const withBytes = parseContextManifest(JSON.stringify({
      sections: [{ key: 'messages', label: '会话消息', tokens: 1 }],
      memoryIds: [],
      estimatedWindowTokens: 100,
      requestBytes: 4096,
      payloadLimitBytes: 40 * 1024 * 1024,
    }));
    expect(withBytes?.requestBytes).toBe(4096);
    expect(withBytes?.payloadLimitBytes).toBe(40 * 1024 * 1024);
    expect(parseContextManifest(raw)?.requestBytes).toBeUndefined();
    expect(parseContextManifest('not-json')).toBeNull();
    expect(parseContextManifest(null)).toBeNull();
    expect(parseContextManifest('{"sections":"nope"}')).toBeNull();
  });

  it('toSessionVO exposes the snapshot and omits it when absent', () => {
    const withManifest = toSessionVO({
      userId: 1,
      contextTokens: 21000,
      contextManifestJson: JSON.stringify({
        sections: [{ key: 'system-prompt', label: '系统提示词', tokens: 3000 }],
        memoryIds: [],
        estimatedWindowTokens: 256000,
      }),
    }, new Map(), new Map());
    expect(withManifest.contextManifest?.sections).toHaveLength(1);

    const without = toSessionVO({ userId: 1, contextTokens: 21000 }, new Map(), new Map());
    expect(without.contextManifest).toBeNull();
  });

  it('toSessionVO 透出会话类型与父会话（客户端据此过滤子代理）', () => {
    const normal = toSessionVO({ userId: 1 }, new Map(), new Map());
    expect(normal.sessionType).toBe('NORMAL');
    expect(normal.parentSessionId).toBeNull();

    const subagent = toSessionVO(
      { userId: 1, sessionType: 'SUBAGENT', parentSessionId: 12 },
      new Map(),
      new Map(),
    );
    expect(subagent.sessionType).toBe('SUBAGENT');
    expect(subagent.parentSessionId).toBe(12);
  });
});

describe('toAdminSessionVO', () => {
  it('透出会话摘要，缺省时为 undefined', () => {
    expect(toAdminSessionVO(
      { userId: 1, summary: '已完成登录链路排查' },
      new Map(),
      new Map(),
      new Map(),
    ).summary).toBe('已完成登录链路排查');
    expect(toAdminSessionVO({ userId: 1 }, new Map(), new Map(), new Map()).summary).toBeUndefined();
  });

  it('透出会话类型与父会话，主会话缺省为 NORMAL / null', () => {
    const normal = toAdminSessionVO({ userId: 1 }, new Map(), new Map(), new Map());
    expect(normal.sessionType).toBeNull();
    expect(normal.parentSessionId).toBeNull();

    const side = toAdminSessionVO(
      { userId: 1, sessionType: 'SIDE_TASK', parentSessionId: 12 },
      new Map(),
      new Map(),
      new Map(),
    );
    expect(side.sessionType).toBe('SIDE_TASK');
    expect(side.parentSessionId).toBe(12);

    const subagent = toAdminSessionVO(
      { userId: 1, sessionType: 'SUBAGENT', parentSessionId: 12 },
      new Map(),
      new Map(),
      new Map(),
    );
    expect(subagent.sessionType).toBe('SUBAGENT');
  });

  it('从上下文快照带出当前请求体，旧快照没有该字段时为 null', () => {
    const withBytes = toAdminSessionVO({
      userId: 1,
      contextManifestJson: JSON.stringify({
        sections: [{ key: 'messages', label: '会话消息', tokens: 1 }],
        memoryIds: [],
        estimatedWindowTokens: 100,
        requestBytes: 1_572_864,
      }),
    }, new Map(), new Map(), new Map());
    expect(withBytes.requestBytes).toBe(1_572_864);

    const legacy = toAdminSessionVO({
      userId: 1,
      contextManifestJson: JSON.stringify({
        sections: [{ key: 'messages', label: '会话消息', tokens: 1 }],
        memoryIds: [],
        estimatedWindowTokens: 100,
      }),
    }, new Map(), new Map(), new Map());
    expect(legacy.requestBytes).toBeNull();
    expect(toAdminSessionVO({ userId: 1 }, new Map(), new Map(), new Map()).requestBytes).toBeNull();
  });

  it('FAILED 会话透出失败原因，非失败态与坏快照均为 null', () => {
    const failed = toAdminSessionVO(
      {
        userId: 1,
        phase: 'FAILED',
        runtimeStatusJson: JSON.stringify({ executionError: 'LLM 请求超时' }),
      },
      new Map(),
      new Map(),
      new Map(),
    );
    expect(failed.failureReason).toBe('LLM 请求超时');

    // 非失败态：executionError 只应由 FAILED 终态写入，RUNNING/COMPLETED 一律不展示
    const running = toAdminSessionVO(
      {
        userId: 1,
        phase: 'RUNNING',
        runtimeStatusJson: JSON.stringify({ executionError: '上一次失败的原因' }),
      },
      new Map(),
      new Map(),
      new Map(),
    );
    expect(running.failureReason).toBeNull();
    expect(
      toAdminSessionVO(
        { userId: 1, phase: 'COMPLETED', runtimeStatusJson: JSON.stringify({ executionError: 'x' }) },
        new Map(),
        new Map(),
        new Map(),
      ).failureReason,
    ).toBeNull();

    // 缺字段 / 空串 / 坏 JSON 都不让整份 VO 失败
    expect(
      toAdminSessionVO({ userId: 1, phase: 'FAILED', runtimeStatusJson: '{"compacting":true}' }, new Map(), new Map(), new Map())
        .failureReason,
    ).toBeNull();
    expect(
      toAdminSessionVO({ userId: 1, phase: 'FAILED', runtimeStatusJson: '{"executionError":""}' }, new Map(), new Map(), new Map())
        .failureReason,
    ).toBeNull();
    expect(
      toAdminSessionVO({ userId: 1, phase: 'FAILED', runtimeStatusJson: 'not-json' }, new Map(), new Map(), new Map())
        .failureReason,
    ).toBeNull();
    expect(
      toAdminSessionVO({ userId: 1, phase: 'FAILED', runtimeStatusJson: null }, new Map(), new Map(), new Map())
        .failureReason,
    ).toBeNull();
  });
});

describe('parseFailureReason', () => {
  it('按相位取值：FAILED 才解析，RESUMING 归一到 RUNNING 后同样不解析', () => {
    const raw = JSON.stringify({ executionError: 'boom' });
    expect(parseFailureReason(raw, 'FAILED')).toBe('boom');
    expect(parseFailureReason(raw, 'CANCELLED')).toBeNull();
    expect(parseFailureReason(raw, 'RESUMING')).toBeNull();
    expect(parseFailureReason(raw, null)).toBeNull();
  });
});

describe('latestActivityTime', () => {
  it('takes the later activity time across the main session and side tasks', () => {
    expect(sessionActivityRaw({
      lastActivityAt: '2026-12-04 11:01:36',
      updatedAt: '2026-12-03 09:00:00',
    })).toBe('2026-12-04 11:01:36');
    expect(latestActivityTime([
      '2026-12-03 18:00:00',
      '2026-12-04 11:01:36',
      null,
    ])).toBe('2026-12-04T11:01:36');
    expect(latestActivityTime([null, ''])).toBeNull();
  });
});

describe('userMessagePreview', () => {
  it('压成一行并截断，纯图片显示图片', () => {
    expect(userMessagePreview('把 desktop\n重新部署一下')).toBe('把 desktop 重新部署一下');
    expect(userMessagePreview('上文\n\n[图片 1] https://a.png')).toBe('上文');
    expect(userMessagePreview('[图片 1] https://a.png')).toBe('图片');
    expect(userMessagePreview(JSON.stringify([
      { type: 'text', text: '看下这张图' },
      { type: 'image_url', image_url: { url: 'https://a.png' } },
    ]))).toBe('看下这张图');
    expect(userMessagePreview(JSON.stringify([
      { type: 'image_url', image_url: { url: 'https://a.png' } },
    ]))).toBe('图片');
    expect(userMessagePreview('[1,2,3]')).toBe('[1,2,3]');
    expect(userMessagePreview('   ')).toBeNull();
    expect(userMessagePreview('字'.repeat(200))?.length).toBe(160);
  });

  it('剥掉 IM 群聊的提示段落包装，只留用户正文', () => {
    expect(userMessagePreview('【用户消息】\n杨佳毅：再重新部署下 desktop')).toBe('再重新部署下 desktop');
    expect(userMessagePreview([
      '【群内最近消息】',
      '[11:19:59] 杨佳毅：开始开发表单技术方案',
      '',
      '【用户消息】',
      '杨佳毅：把单元测试也补上',
    ].join('\n'))).toBe('把单元测试也补上');
  });

  it('IM 包装里的【用户消息】是字面量时整段保留，不静默丢正文', () => {
    const raw = '帮我看看这段日志\n【用户消息】\n杨佳毅：这行是日志内容';
    expect(userMessagePreview(raw)).toBe('帮我看看这段日志 【用户消息】 杨佳毅：这行是日志内容');
  });
});

describe('第七轮审查：userMessagePreview 160 码元切点不得切断代理对', () => {
  const bugIt = it;
  const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  bugIt('160 码元切点落在 emoji 高代理上时不得留下孤立代理', () => {
    const raw = 'x'.repeat(159) + '🎉' + 'y'.repeat(20);
    const out = userMessagePreview(raw) ?? '';
    expect(LONE.test(out)).toBe(false);
    expect(out.length).toBeLessThanOrEqual(160);
  });

  it('对照组：纯 ASCII 预览仍按 160 截断', () => {
    expect(userMessagePreview('x'.repeat(200))).toBe('x'.repeat(160));
  });
});
