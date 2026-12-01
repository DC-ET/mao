import { describe, expect, it, vi } from 'vitest';
import { hashLlmCallSystemPrompt, LlmCallRepository, type LlmCallRow } from './llm-call.repository.js';

describe('LlmCallRepository 用户维度聚合', () => {
  function build(rows: Record<string, unknown>[] = [], one: Record<string, unknown> | null = null) {
    const query = vi.fn(async () => rows);
    const queryOne = vi.fn(async () => one);
    const repo = new LlmCallRepository({ query, queryOne } as never);
    return { repo, query, queryOne };
  }

  const WINDOW = { startAt: '2026-10-04 00:00:00', endAtExclusive: '2026-10-11 00:00:00' };

  it('aggregateSummary：user_id = ? 在最前，窗口参数随后；字符串数值转 number', async () => {
    const { repo, queryOne } = build([], {
      callCount: '12',
      successCount: '10',
      failCount: '1',
      cancelledCount: '1',
      promptTokens: '9000',
      completionTokens: '1000',
      cachedTokens: '3000',
      totalTokens: '10000',
      cost: '1.5',
      decodeTokens: '600',
      decodeMs: '12000',
    });
    const row = await repo.aggregateSummary(7, WINDOW);
    expect(row).toEqual({
      callCount: 12,
      successCount: 10,
      failCount: 1,
      cancelledCount: 1,
      promptTokens: 9000,
      completionTokens: 1000,
      cachedTokens: 3000,
      totalTokens: 10000,
      cost: 1.5,
      decodeTokens: 600,
      decodeMs: 12000,
    });
    const [sql, params] = queryOne.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('WHERE user_id = ? AND');
    expect(params).toEqual([7, '2026-10-04 00:00:00', '2026-10-11 00:00:00']);
  });

  it('aggregateSummary：failCount 排除取消、cancelledCount 单列（取消不是失败）', async () => {
    const { repo, queryOne } = build([], null);
    await repo.aggregateSummary(7, WINDOW);
    const [sql] = queryOne.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("SUM(CASE WHEN success = 0 AND (error_message IS NULL OR error_message NOT LIKE '%Cancelled by user%') THEN 1 ELSE 0 END)");
    expect(sql).toContain("SUM(CASE WHEN error_message LIKE '%Cancelled by user%' THEN 1 ELSE 0 END), 0) AS cancelledCount");
  });

  it('aggregateSummary：空窗口/空结果归零，不发 NULL', async () => {
    const { repo } = build([], null);
    await expect(repo.aggregateSummary(7, {})).resolves.toEqual({
      callCount: 0,
      successCount: 0,
      failCount: 0,
      cancelledCount: 0,
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      cost: 0,
      decodeTokens: 0,
      decodeMs: 0,
    });
  });

  it('解码聚合：只计可解码行（流式、解码 > 0、输出 > 0），与 desktop throughput 同口径', async () => {
    const { repo, queryOne } = build([], null);
    await repo.aggregateSummary(7, WINDOW);
    const [sql] = queryOne.mock.calls[0] as [string, unknown[]];
    // 分子：输出 token；非流式（first_token_ms NULL）、零输出、首字不早于结束（解码为 0）都不进
    expect(sql).toContain('first_token_ms IS NOT NULL AND first_token_ms < duration_ms AND completion_tokens > 0');
    expect(sql).toContain('THEN completion_tokens ELSE 0 END), 0) AS decodeTokens');
    // 分母：解码耗时 = duration_ms − first_token_ms；两列条件必须一致，否则零输出行的耗时会单独进分母拉低均速
    expect(sql).toContain('THEN duration_ms - first_token_ms ELSE 0 END), 0) AS decodeMs');
    // 分子分母条件逐字相同：零输出 / 解码为 0 的行两列都不计
    expect(sql.match(/first_token_ms IS NOT NULL AND first_token_ms < duration_ms AND completion_tokens > 0/g)).toHaveLength(2);

    const trendDb = build([]);
    await trendDb.repo.aggregateTrend(7, WINDOW, 'day');
    const [trendSql] = trendDb.query.mock.calls[0] as [string, unknown[]];
    expect(trendSql).toContain('AS decodeTokens');
    expect(trendSql).toContain('AS decodeMs');
  });

  it('aggregateByModel：GROUP BY model_id 且 userId 注入；model_id 为 NULL 保留 null', async () => {
    const { repo, query } = build([
      { modelId: 3, modelName: 'GPT', modelType: 'text', callCount: '5', failCount: '0', cancelledCount: '1', promptTokens: '10', completionTokens: '2', totalTokens: '12', cost: '0.25' },
      { modelId: null, modelName: 'OLD', modelType: null, callCount: '2', failCount: '0', cancelledCount: '0', promptTokens: '1', completionTokens: '1', totalTokens: '2', cost: null },
    ]);
    const rows = await repo.aggregateByModel(7, WINDOW);
    expect(rows[0]).toEqual({ modelId: 3, modelName: 'GPT', modelType: 'text', callCount: 5, failCount: 0, cancelledCount: 1, promptTokens: 10, completionTokens: 2, totalTokens: 12, cost: 0.25 });
    expect(rows[1].modelId).toBeNull();
    // 模型行已删 / 历史行：LEFT JOIN 取不到 model_type → null，前端归「未知」
    expect(rows[1].modelType).toBeNull();
    expect(rows[1].cost).toBe(0);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('GROUP BY llm_call.model_id');
    expect(sql).toContain('ORDER BY totalTokens DESC');
    expect(params).toEqual([7, '2026-10-04 00:00:00', '2026-10-11 00:00:00']);
  });

  it('aggregateByModel：JOIN 后所有 llm_call 列引用必须带表前缀（MySQL 1052 歧义回归）', async () => {
    // llm_model 与 llm_call 共有 model_id / created_at 两列。JOIN 之后裸写这两列
    // （SELECT、GROUP BY、aggWhere 的窗口条件）会撞 MySQL 1052 "Column ... is
    // ambiguous"，把 /llm-calls/me/summary 与 /admin/users/:id/usage/summary
    // 全量打挂。单测 mock 了 db.query，只能靠 SQL 形态断言兜住——已对真实
    // MySQL 复现过 1052，改这里前先确认。
    const { repo, query } = build([]);
    await repo.aggregateByModel(7, WINDOW);
    const [sql] = query.mock.calls[0] as [string];
    // 取 FROM 之后的全部 SQL（SELECT 列表 + WHERE + GROUP BY + ORDER BY）
    const afterFrom = sql.slice(sql.indexOf('FROM llm_call'));
    // 任何「非 llm_call. 前缀」的 model_id / created_at 引用都是歧义
    expect(afterFrom).not.toMatch(/(?<!llm_call\.)\bmodel_id\b/);
    expect(afterFrom).not.toMatch(/(?<!llm_call\.)\bcreated_at\b/);
    // 正向锚点：关键列确实带了前缀
    expect(sql).toContain('SELECT llm_call.model_id AS modelId');
    expect(sql).toContain('WHERE llm_call.user_id = ?');
    expect(sql).toContain('AND llm_call.created_at >= ?');
    expect(sql).toContain('GROUP BY llm_call.model_id');
  });

  it('aggregateByModel：LEFT JOIN llm_model 取 model_type，且用 MAX 聚合避开 ONLY_FULL_GROUP_BY', async () => {
    const { repo, query } = build([]);
    await repo.aggregateByModel(7, WINDOW);
    const [sql] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('LEFT JOIN llm_model m ON m.id = llm_call.model_id');
    // GROUP BY model_id 下裸选 join 列会撞 MySQL8 默认的 ONLY_FULL_GROUP_BY
    expect(sql).toContain('MAX(m.model_type) AS modelType');
    expect(sql).not.toMatch(/^\s*m\.model_type AS/m);
  });

  it('aggregateByScene：scene 空归 unknown 分组', async () => {
    const { repo, query } = build([{ scene: 'agent', callCount: '3', failCount: '0', cancelledCount: '2', totalTokens: '30' }]);
    const rows = await repo.aggregateByScene(7, WINDOW);
    expect(rows).toEqual([{ scene: 'agent', callCount: 3, failCount: 0, cancelledCount: 2, totalTokens: 30 }]);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("COALESCE(scene, 'unknown')");
    expect(params[0]).toBe(7);
  });

  it('aggregateByAgent：GROUP BY agent_id 且 userId 注入；agent_id 为 NULL 保留 null、名字留空待 service 补', async () => {
    const { repo, query } = build([
      { agentId: 9, callCount: '40', failCount: '2', cancelledCount: '1', totalTokens: '400', cost: '1.25' },
      { agentId: null, callCount: '14', failCount: '0', cancelledCount: '0', totalTokens: '30', cost: null },
    ]);
    const rows = await repo.aggregateByAgent(7, WINDOW);
    expect(rows[0]).toEqual({ agentId: 9, agentName: null, callCount: 40, failCount: 2, cancelledCount: 1, totalTokens: 400, cost: 1.25 });
    expect(rows[1]).toEqual({ agentId: null, agentName: null, callCount: 14, failCount: 0, cancelledCount: 0, totalTokens: 30, cost: 0 });
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('GROUP BY agent_id');
    expect(sql).toContain('ORDER BY totalTokens DESC');
    expect(params).toEqual([7, '2026-10-04 00:00:00', '2026-10-11 00:00:00']);
  });

  it('aggregateTrend：day 用 DATE()，hour 用 DATE_FORMAT 整点，均按桶升序；带 prompt/cached token 与解码聚合', async () => {
    const dayDb = build([{ bucket: '2026-10-10', callCount: '2', failCount: '0', cancelledCount: '1', promptTokens: '900', cachedTokens: '300', totalTokens: '20', cost: '0.1', decodeTokens: '150', decodeMs: '3000' }]);
    const dayRows = await dayDb.repo.aggregateTrend(7, WINDOW, 'day');
    expect(dayRows).toEqual([{ bucket: '2026-10-10', callCount: 2, failCount: 0, cancelledCount: 1, promptTokens: 900, cachedTokens: 300, totalTokens: 20, cost: 0.1, decodeTokens: 150, decodeMs: 3000 }]);
    const [daySql] = dayDb.query.mock.calls[0] as [string, unknown[]];
    expect(daySql).toContain('DATE(created_at)');
    expect(daySql).not.toContain('DATE_FORMAT');
    expect(daySql).toContain('SUM(prompt_tokens)');
    expect(daySql).toContain('SUM(cached_tokens)');

    const hourDb = build([]);
    await hourDb.repo.aggregateTrend(7, WINDOW, 'hour');
    const [hourSql] = hourDb.query.mock.calls[0] as [string, unknown[]];
    expect(hourSql).toContain("DATE_FORMAT(created_at, '%Y-%m-%d %H:00')");
  });

  it('连通性回归锁：单用户聚合全部用 user_id = ? 等值绑定——connectivity_test 等 user_id NULL 行天然不进任何用户聚合', async () => {
    // 写入侧契约：connectivity_test / voice_synthesis 等系统级调用 user_id 恒为 NULL
    // （model.service / voice-synthesis 写入时显式置空）。等值绑定是这条隐式契约的读取侧兜底，
    // 一旦有人把 WHERE 改成 IS NULL 兼容或去掉 user_id 过滤，此用例即红。
    const { repo, query, queryOne } = build([], null);
    await repo.aggregateSummary(7, WINDOW);
    expect((queryOne.mock.calls[0] as [string])[0]).toContain('user_id = ?');
    await repo.aggregateTrend(7, WINDOW, 'day');
    expect((query.mock.calls[0] as [string])[0]).toContain('user_id = ?');
    await repo.aggregateByModel(7, WINDOW);
    expect((query.mock.calls[1] as [string])[0]).toContain('user_id = ?');
    await repo.aggregateByScene(7, WINDOW);
    expect((query.mock.calls[2] as [string])[0]).toContain('user_id = ?');
    await repo.aggregateByAgent(7, WINDOW);
    expect((query.mock.calls[3] as [string])[0]).toContain('user_id = ?');
  });

  it('聚合窗口缺省时 WHERE 退化为 1=1，不拼出悬空 AND', async () => {
    const { repo, queryOne } = build();
    await repo.aggregateSummary(7, {});
    const [sql, params] = queryOne.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('WHERE user_id = ? AND 1=1');
    expect(params).toEqual([7]);
  });
});

describe('LlmCallRepository 列表筛选（成败 + 取消第三态）', () => {
  function build(rows: Record<string, unknown>[] = [], one: Record<string, unknown> | null = null) {
    const query = vi.fn(async () => rows);
    const queryOne = vi.fn(async () => one);
    const repo = new LlmCallRepository({ query, queryOne } as never);
    return { repo, query, queryOne };
  }

  it('success=true 仍是 success = 1；success=false 收窄为纯失败（排除取消）', async () => {
    const { repo, queryOne } = build();
    await repo.list(1, 20, { success: true });
    let [sql] = queryOne.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('success = 1');
    await repo.list(1, 20, { success: false });
    [sql] = queryOne.mock.calls[1] as [string, unknown[]];
    expect(sql).toContain('success = 0 AND (error_message IS NULL OR error_message NOT LIKE');
  });

  it('cancelled=true/false 分别按 LIKE / NOT LIKE 取消标记筛选', async () => {
    const { repo, queryOne } = build();
    await repo.list(1, 20, { cancelled: true });
    let [sql] = queryOne.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("error_message LIKE '%Cancelled by user%'");
    expect(sql).not.toContain('NOT LIKE');
    await repo.list(1, 20, { cancelled: false });
    [sql] = queryOne.mock.calls[1] as [string, unknown[]];
    expect(sql).toContain("error_message IS NULL OR error_message NOT LIKE '%Cancelled by user%'");
  });
});

// 记录详情下钻（技术方案 2026-10-22-run-trace-deep-dive §5.3）：主键查询，
// 会话归属由调用方校验（row.sessionId 与路径 sessionId 不一致即视为不存在）。
describe('LlmCallRepository.selectById', () => {
  function build(one: Record<string, unknown> | null = null) {
    const query = vi.fn(async () => []);
    const queryOne = vi.fn(async () => one);
    const repo = new LlmCallRepository({ query, queryOne } as never);
    return { repo, queryOne };
  }

  it('按主键取整行；不存在返回 null', async () => {
    const { repo, queryOne } = build({ id: 42, sessionId: 1, provider: 'anthropic' });
    expect(await repo.selectById(42)).toEqual({ id: 42, sessionId: 1, provider: 'anthropic' });
    const [sql, params] = queryOne.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('FROM llm_call WHERE id = ?');
    expect(params).toEqual([42]);

    const { repo: emptyRepo, queryOne: emptyOne } = build(null);
    expect(await emptyRepo.selectById(999)).toBeNull();
    expect(emptyOne.mock.calls[0]?.[1]).toEqual([999]);
  });
});

describe('LlmCallRepository 大字段不泄入列表与窗口查询（技术方案 2026-10-25 §5.7 / 评审 R1-1）', () => {
  function buildCapture() {
    const query = vi.fn(async () => [] as Record<string, unknown>[]);
    const queryOne = vi.fn(async () => null as Record<string, unknown> | null);
    const repo = new LlmCallRepository({ query, queryOne } as never);
    return { repo, query, queryOne };
  }

  it('list 只查轻列：SQL 不含 system_prompt / tools_json，不再 SELECT *', async () => {
    const { repo, query } = buildCapture();
    await repo.list(1, 20, { userId: 7 });
    const [sql] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).not.toContain('SELECT *');
    expect(sql).not.toContain('system_prompt');
    expect(sql).not.toContain('tools_json');
    expect(sql).toContain('request_bytes');
    expect(sql).toContain('created_at');
    expect(sql).toContain('ORDER BY created_at DESC, id DESC');
  });

  it('selectBySessionWindow 只查轻列：轨迹窗口不会把全会话提示词拉进内存', async () => {
    const { repo, query } = buildCapture();
    await repo.selectBySessionWindow(1, null, null);
    const [sql] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).not.toContain('SELECT *');
    expect(sql).not.toContain('system_prompt');
    expect(sql).not.toContain('tools_json');
  });

  it('selectById 保留全列：记录详情的请求构成字段只有这条路出得来', async () => {
    const { repo, queryOne } = buildCapture();
    await repo.selectById(9);
    const [sql] = queryOne.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('SELECT *');
  });
});

describe('LlmCallRepository 系统提示词内容寻址（V212）', () => {
  function build() {
    const execute = vi.fn(async () => ({ insertId: 0 }));
    const insert = vi.fn(async () => 11);
    const queryOne = vi.fn(async () => null as Record<string, unknown> | null);
    const repo = new LlmCallRepository({ execute, insert, queryOne } as never);
    return { repo, execute, insert, queryOne };
  }

  function row(over: Partial<LlmCallRow> = {}): LlmCallRow {
    return { userId: 7, sessionId: 8, scene: 'agent', durationMs: 10, ...over };
  }

  it('有原文时 INSERT IGNORE 进正文表，调用行只记哈希、system_prompt 列为 NULL', async () => {
    const { repo, execute, insert } = build();
    await repo.insert(row({ systemPrompt: '你是运维助手', toolsJson: '["shell"]' }));
    const sha = hashLlmCallSystemPrompt('你是运维助手');
    expect(sha).toHaveLength(64);
    const [sql, params] = execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('INSERT IGNORE INTO `llm_call_system_prompt`');
    expect(sql).not.toContain('ON DUPLICATE KEY UPDATE');
    expect(params).toEqual([sha, '你是运维助手']);
    expect(insert).toHaveBeenCalledWith('llm_call', expect.objectContaining({
      systemPrompt: null,
      systemPromptSha: sha,
      toolsJson: '["shell"]',
      requestBytes: null,
    }));
  });

  it('相同原文两次插入共用一个哈希', async () => {
    const { repo, execute } = build();
    await repo.insert(row({ systemPrompt: '你是运维助手' }));
    await repo.insert(row({ systemPrompt: '你是运维助手' }));
    const first = (execute.mock.calls[0] as [string, unknown[]])[1][0];
    const second = (execute.mock.calls[1] as [string, unknown[]])[1][0];
    expect(first).toBe(second);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('不同原文哈希不同', async () => {
    const { repo, execute } = build();
    await repo.insert(row({ systemPrompt: '甲' }));
    await repo.insert(row({ systemPrompt: '乙' }));
    const first = (execute.mock.calls[0] as [string, unknown[]])[1][0];
    const second = (execute.mock.calls[1] as [string, unknown[]])[1][0];
    expect(first).not.toBe(second);
  });

  it('requestBytes 原样写入；缺省落 NULL', async () => {
    const { repo, insert } = build();
    await repo.insert(row({ requestBytes: 4096 }));
    await repo.insert(row());
    expect(insert).toHaveBeenNthCalledWith(1, 'llm_call', expect.objectContaining({ requestBytes: 4096 }));
    expect(insert).toHaveBeenNthCalledWith(2, 'llm_call', expect.objectContaining({ requestBytes: null }));
  });

  it('无 system 消息不写正文表，哈希为 NULL', async () => {
    const { repo, execute, insert } = build();
    await repo.insert(row({ systemPrompt: null }));
    await repo.insert(row());
    expect(execute).not.toHaveBeenCalled();
    expect(insert).toHaveBeenNthCalledWith(1, 'llm_call', expect.objectContaining({
      systemPrompt: null,
      systemPromptSha: null,
    }));
    expect(insert).toHaveBeenNthCalledWith(2, 'llm_call', expect.objectContaining({
      systemPrompt: null,
      systemPromptSha: null,
    }));
  });

  it('selectById：新行按哈希把正文填回 systemPrompt', async () => {
    const sha = hashLlmCallSystemPrompt('你是运维助手');
    const { repo, queryOne } = build();
    queryOne.mockImplementation(async (sql: string) => {
      if (sql.includes('llm_call_system_prompt')) return { body: '你是运维助手' };
      return { id: 9, sessionId: 1, systemPrompt: null, systemPromptSha: sha, toolsJson: '["shell"]' };
    });
    const row = await repo.selectById(9);
    expect(row?.systemPrompt).toBe('你是运维助手');
    expect(row?.toolsJson).toBe('["shell"]');
    const blobCall = queryOne.mock.calls[1] as [string, unknown[]];
    expect(blobCall[0]).toContain('llm_call_system_prompt');
    expect(blobCall[1]).toEqual([sha]);
  });

  it('selectById：历史行哈希为空，直接用原列，不查正文表', async () => {
    const { repo, queryOne } = build();
    queryOne.mockResolvedValue({ id: 9, systemPrompt: '旧全文', systemPromptSha: null });
    const row = await repo.selectById(9);
    expect(row?.systemPrompt).toBe('旧全文');
    expect(queryOne).toHaveBeenCalledTimes(1);
  });

  it('selectById：哈希在但正文缺失时留着原列（新行原列是 NULL）', async () => {
    const { repo, queryOne } = build();
    queryOne.mockImplementation(async (sql: string) => {
      if (sql.includes('llm_call_system_prompt')) return null;
      return { id: 9, systemPrompt: null, systemPromptSha: 'a'.repeat(64) };
    });
    expect((await repo.selectById(9))?.systemPrompt).toBeNull();
  });
});
