import { describe, expect, it } from 'vitest';
import { latestActivityTime, parseContextManifest, parseFailureReason, sessionActivityRaw, toAdminSessionVO, toFileChangeVO, toMessageVO, toSessionVO, userMessagePreview } from './session-vo.js';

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

  it('透出 Agent 头像，没有 Agent 时不带该字段', () => {
    const withAvatar = toAdminSessionVO(
      { userId: 1, agentId: 3 },
      new Map(),
      new Map([[3, { name: '梁子', avatarUrl: '/uploads/a.png' }]]),
      new Map(),
    );
    expect(withAvatar.agentName).toBe('梁子');
    expect(withAvatar.agentAvatarUrl).toBe('/uploads/a.png');

    const noPhoto = toAdminSessionVO(
      { userId: 1, agentId: 3 },
      new Map(),
      new Map([[3, { name: '梁子', avatarUrl: null }]]),
      new Map(),
    );
    expect(noPhoto.agentAvatarUrl).toBeNull();

    expect(toAdminSessionVO({ userId: 1 }, new Map(), new Map(), new Map()).agentAvatarUrl).toBeUndefined();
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

// ===== 合并自 session-vo.bugcheck.spec.ts =====
import { applySessionListSignals, isActivePhase, visiblePhase, type SessionVO } from './session-vo.js';
import type { Session } from './types.js';

describe('回归（session-vo）', () => {
  function session(over: Partial<Session> = {}): Session {
    return { userId: 1, phase: 'IDLE', status: 'ACTIVE', ...over } as Session;
  }

  const emptyAgentMap = new Map();
  const emptyModelMap = new Map();

  /**
   * 回归：CANCELLING 会话的 running / treeRunning 自相矛盾。
   *
   * 位置：backend-ts/src/session/session-vo.ts:187（toSessionVO 的 running 计算）。
   *
   * 触发条件：会话 phase = 'CANCELLING'（用户点了停止、取消流程进行中），
   * 经 `/v1/sessions`（session.routes.ts:124-138 enrichSessions）返回。
   *
   * 期望行为：running === true。同一文件的 isActivePhase（:588，treeRunning 的来源
   * fillTreeSignals）把 CANCELLING 算活跃；harness/approval/session-tree-signal-publisher.ts:8
   * 的活跃集合同样含 CANCELLING；session.service.ts:518/596 的删除与提升守卫也把
   * CANCELLING 当「运行中，无法操作」；桌面端 ACTIVE_PHASES（desktop/src/stores/
   * session/types.ts:8）同样含 CANCELLING。
   *
   * 实际行为：toSessionVO.running 的枚举只列了 RUNNING / RESUMING / WAITING_APPROVAL，
   * CANCELLING 得到 running=false；而同一次响应里 applySessionListSignals 会把同一个
   * VO 的 treeRunning 置为 true——同一份 JSON 里 { phase: 'CANCELLING',
   * running: false, treeRunning: true } 自相矛盾。桌面端 /sessions 首刷靠 VO 的
   * running 渲染（list.ts:141 applyRuntimeStatus 的 `!session.running` 早退、
   * TaskIndexPanel.vue:878 的运行中排序），取消中的会话被当成空闲。
   */
  describe('toSessionVO running flag', () => {
    it('treats CANCELLING as still running', () => {
      const vo = toSessionVO(session({ phase: 'CANCELLING' }), emptyAgentMap, emptyModelMap);
      expect(vo.phase).toBe('CANCELLING');
      expect(vo.running).toBe(true);
    });

    it('keeps running consistent with isActivePhase for every phase', () => {
      for (const phase of ['IDLE', 'RUNNING', 'RESUMING', 'WAITING_APPROVAL', 'CANCELLING', 'COMPLETED', 'FAILED', 'CANCELLED']) {
        const vo = toSessionVO(session({ phase }), emptyAgentMap, emptyModelMap);
        expect(vo.running, `phase=${phase}`).toBe(isActivePhase(phase));
      }
    });

    it('does not contradict treeRunning inside one session-list response', () => {
      const main = session({ id: 1, phase: 'CANCELLING' });
      const vo: SessionVO = toSessionVO(main, emptyAgentMap, emptyModelMap);
      applySessionListSignals([main], [vo], new Map(), emptyApprovalRegistry(), emptyQuestionRegistry());
      expect(vo.running).toBe(vo.treeRunning);
    });

    it('maps RESUMING to RUNNING for display but keeps it running', () => {
      const vo = toSessionVO(session({ phase: 'RESUMING' }), emptyAgentMap, emptyModelMap);
      expect(visiblePhase('RESUMING')).toBe('RUNNING');
      expect(vo.running).toBe(true);
    });
  });

  function emptyApprovalRegistry() {
    return { countForSessionIds: () => new Map<number, number>() } as never;
  }

  function emptyQuestionRegistry() {
    return { countPendingBySessionIds: () => new Map<number, number>() } as never;
  }
});

// 普通 JSON 数组文本与多模态分片的权威口径见 src/testing/plain-json-array.ts
import { MULTIMODAL_CONTENT_JSON, expectPlainTextJsonArraysPreserved } from '../testing/plain-json-array.js';

describe('回归（toMessageVO 普通 JSON 数组）', () => {
  function message(content: string): import('./types.js').Message {
    return { id: 1, sessionId: 1, role: 'USER', content } as import('./types.js').Message;
  }

  it('普通 JSON 数组文本按原文保留', () => {
    expectPlainTextJsonArraysPreserved((raw) => toMessageVO(message(raw)).content);
  });

  it('对照：真正的多模态数组抽取文本分片', () => {
    const vo = toMessageVO(message(MULTIMODAL_CONTENT_JSON));
    expect(vo.content).toBe('看这张图');
    expect(vo.images).toEqual(['https://example.com/a.png']);
  });
});

describe('toFileChangeVO', () => {
  it('透传变更记录 id，空文件 SNAPSHOT 的空字符串内容不被丢掉', () => {
    const vo = toFileChangeVO({
      id: 9, messageId: 1, sessionId: 1, filePath: 'a.ts', changeType: 'MODIFIED',
      diffMode: 'SNAPSHOT', beforeContent: '', afterContent: '', patchTruncated: 0,
    } as never);
    expect(vo.id).toBe(9);
    expect(vo.beforeContent).toBe('');
    expect(vo.afterContent).toBe('');
    expect('contentOmitted' in vo).toBe(false);
  });

  it('摘要模式带 contentOmitted 标记，序列化时不含内容字段', () => {
    const vo = toFileChangeVO({
      id: 10, messageId: 1, sessionId: 1, filePath: 'a.ts', changeType: 'MODIFIED',
      diffMode: 'PATCH', patchTruncated: 1,
    } as never, { contentOmitted: true });
    expect(vo.contentOmitted).toBe(true);
    expect(vo.patchTruncated).toBe(true);
    const json = JSON.stringify(vo);
    expect(json).not.toContain('beforeContent');
    expect(json).not.toContain('afterContent');
    expect(json).not.toContain('patchContent');
    expect(json).toContain('"id":10');
    expect(json).toContain('"contentOmitted":true');
  });
});
