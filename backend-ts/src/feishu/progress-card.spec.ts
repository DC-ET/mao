import { describe, expect, it } from 'vitest';
import { buildFeishuProgressCard, createSessionDetailUrlResolver, feishuSessionDetailUrl, formatFeishuDuration, limitMarkdownTables, type FeishuSubagentSummary } from './progress-card.js';

type CardElement = {
  tag?: string;
  name?: string;
  type?: string;
  content?: string;
  required?: boolean;
  form_action_type?: string;
  text?: { content?: string };
  value?: Record<string, unknown>;
  elements?: CardElement[];
  options?: Array<{ text?: { content?: string }; value?: string }>;
  placeholder?: { content?: string };
  behaviors?: Array<{ type?: string; value?: Record<string, unknown>; default_url?: string }>;
  columns?: Array<{ elements: Array<{ tag?: string; value?: Record<string, unknown>; behaviors?: Array<{ type: string; default_url?: string }>; text?: { content?: string } }> }>;
};

function elementsOf(card: Record<string, unknown>): CardElement[] {
  return (card.body as { elements: CardElement[] }).elements;
}

function statusLineOf(card: Record<string, unknown>): string {
  return elementsOf(card)[0].content ?? '';
}

function cancelButtonValue(card: Record<string, unknown>): Record<string, unknown> | null {
  return progressActionValues(card).find((value) => value.act === 'cancel') ?? null;
}

function retryButtonValue(card: Record<string, unknown>): Record<string, unknown> | null {
  return progressActionValues(card).find((value) => value.act === 'retry') ?? null;
}

function dislikeButtonValue(card: Record<string, unknown>): Record<string, unknown> | null {
  return progressActionValues(card).find((value) => value.act === 'dislike') ?? null;
}

function dislikeButtonElement(card: Record<string, unknown>): CardElement | undefined {
  return elementsOf(card)
    .flatMap((element) => element.columns?.flatMap((column) => column.elements) ?? [])
    .find((element) => element.value?.act === 'dislike');
}

function progressActionValues(card: Record<string, unknown>): Array<Record<string, unknown>> {
  return elementsOf(card)
    .flatMap((element) => element.columns?.flatMap((column) => column.elements) ?? [])
    .map((element) => element.value)
    .filter((value): value is Record<string, unknown> => value != null && value.kind === 'feishu_progress');
}

function sessionDetailButtons(card: Record<string, unknown>): Array<{ label?: string; url?: string }> {
  return elementsOf(card)
    .flatMap((element) => element.columns?.flatMap((column) => column.elements) ?? [])
    .filter((element) => element.tag === 'button' && element.text?.content === '会话详情')
    .map((element) => ({ label: element.text?.content, url: element.behaviors?.[0]?.default_url }));
}

describe('飞书进度卡片状态行', () => {
  it('终态展示「共 n 轮」与耗时', () => {
    const card = buildFeishuProgressCard('COMPLETED', 8, '任务结果', [], undefined, 506_000);
    expect(statusLineOf(card)).toBe('**状态：处理完成** · 共 8 轮 · 耗时 8 分 26 秒');
  });

  it('执行中保持「第 n 轮」且不展示耗时', () => {
    const card = buildFeishuProgressCard('RUNNING', 2, '', [], undefined, 506_000);
    expect(statusLineOf(card)).toBe('**状态：正在处理** · 第 2 轮');
    expect(card.header).toBeUndefined();
  });

  it('取消与失败终态同样带耗时', () => {
    expect(statusLineOf(buildFeishuProgressCard('CANCELLED', 3, '', [], undefined, 45_000)))
      .toBe('**状态：任务已取消** · 共 3 轮 · 耗时 45 秒');
    expect(statusLineOf(buildFeishuProgressCard('FAILED', 1, '', [], undefined, 61_000)))
      .toBe('**状态：处理失败** · 共 1 轮 · 耗时 1 分 1 秒');
  });

  it('无耗时数据时只展示轮数（如定时任务结果回流卡片）', () => {
    expect(statusLineOf(buildFeishuProgressCard('COMPLETED', 0, '任务结果', []))).toBe('**状态：处理完成**');
    expect(statusLineOf(buildFeishuProgressCard('COMPLETED', 2, '任务结果', []))).toBe('**状态：处理完成** · 共 2 轮');
  });
});

describe('飞书进度卡片「取消任务」按钮', () => {
  const cancelAction = { sessionId: 7, sender: 'ou_sender' };

  it('执行中带按钮、绑定会话与发送者', () => {
    const value = cancelButtonValue(buildFeishuProgressCard('RUNNING', 1, '', [], cancelAction));
    expect(value).toEqual({ kind: 'feishu_progress', act: 'cancel', sessionId: 7, sender: 'ou_sender' });
  });

  it('终态不带取消按钮（随卡片重写自动消失）', () => {
    expect(cancelButtonValue(buildFeishuProgressCard('COMPLETED', 1, '', [], cancelAction, 1000))).toBeNull();
    expect(cancelButtonValue(buildFeishuProgressCard('CANCELLED', 1, '', [], cancelAction, 1000))).toBeNull();
    expect(cancelButtonValue(buildFeishuProgressCard('FAILED', 1, '', [], { ...cancelAction, botId: 1 }, 1000))).toBeNull();
  });
});

describe('飞书进度卡片「重试」按钮', () => {
  const action = { sessionId: 7, sender: 'ou_sender', botId: 3 };

  it('失败卡带重试按钮，绑定会话与发送者', () => {
    const value = retryButtonValue(buildFeishuProgressCard('FAILED', 1, 'LLM API returned 500', [], action, 1000));
    expect(value).toEqual({ kind: 'feishu_progress', act: 'retry', sessionId: 7, sender: 'ou_sender' });
  });

  it('缺少 botId 或 sender 时不渲染重试按钮', () => {
    expect(retryButtonValue(buildFeishuProgressCard('FAILED', 1, 'err', [], { sessionId: 7, sender: 'ou_sender' }, 1000))).toBeNull();
    expect(retryButtonValue(buildFeishuProgressCard('FAILED', 1, 'err', [], { sessionId: 7, sender: '', botId: 3 }, 1000))).toBeNull();
  });

  it('成功/取消终态不带重试按钮', () => {
    expect(retryButtonValue(buildFeishuProgressCard('COMPLETED', 1, 'ok', [], action, 1000))).toBeNull();
    expect(retryButtonValue(buildFeishuProgressCard('CANCELLED', 1, 'stop', [], action, 1000))).toBeNull();
    expect(retryButtonValue(buildFeishuProgressCard('RUNNING', 1, '', [], action))).toBeNull();
  });
});

describe('飞书进度卡片「会话详情」按钮', () => {
  const cancelAction = { sessionId: 7, sender: 'ou_sender' };
  const detailUrl = 'https://mao.example.com/tasks/7';

  it('执行中与取消任务并排，open_url 指向网页会话页', () => {
    const card = buildFeishuProgressCard('RUNNING', 1, '', [], cancelAction, undefined, detailUrl);
    expect(cancelButtonValue(card)).not.toBeNull();
    expect(sessionDetailButtons(card)).toEqual([{ label: '会话详情', url: detailUrl }]);
  });

  it('终态仅保留会话详情按钮', () => {
    const card = buildFeishuProgressCard('COMPLETED', 3, '完成', [], cancelAction, 1000, detailUrl);
    expect(cancelButtonValue(card)).toBeNull();
    expect(sessionDetailButtons(card)).toEqual([{ label: '会话详情', url: detailUrl }]);
  });

  it('未提供链接时不渲染按钮区', () => {
    const card = buildFeishuProgressCard('COMPLETED', 1, '完成', []);
    expect(sessionDetailButtons(card)).toEqual([]);
    expect(elementsOf(card).some((element) => element.tag === 'column_set')).toBe(false);
  });
});

describe('飞书进度卡片「不满意」按钮', () => {
  const cancelAction = { sessionId: 7, sender: 'ou_sender' };
  const detailUrl = 'https://mao.example.com/tasks/7';

  it('完成卡渲染点踩按钮，放在「会话详情」左侧', () => {
    const card = buildFeishuProgressCard('COMPLETED', 1, '完成', [], cancelAction, 1000, detailUrl);
    const buttons = elementsOf(card)
      .flatMap((element) => element.columns?.flatMap((column) => column.elements) ?? []);
    const dislikeIndex = buttons.findIndex((element) => element.value?.act === 'dislike');
    const detailIndex = buttons.findIndex((element) => element.text?.content === '会话详情');
    expect(dislikeIndex).toBeGreaterThanOrEqual(0);
    expect(dislikeIndex).toBeLessThan(detailIndex);
  });

  it('未点踩态为中性灰 + 「不满意」文案', () => {
    const button = dislikeButtonElement(buildFeishuProgressCard('COMPLETED', 1, '', [], cancelAction, 1000, detailUrl));
    expect(button?.text?.content).toBe('👎 不满意');
    expect(button?.type).toBe('default');
  });

  it('已点踩态为红色高亮 + 「已点踩 · 再点取消」文案', () => {
    const button = dislikeButtonElement(buildFeishuProgressCard('COMPLETED', 1, '', [], cancelAction, 1000, detailUrl, undefined, true));
    expect(button?.text?.content).toBe('👎 已点踩 · 再点取消');
    expect(button?.type).toBe('danger');
  });

  it('按钮 value 绑定会话与发送者，供服务端 toggle 与鉴权', () => {
    expect(dislikeButtonValue(buildFeishuProgressCard('COMPLETED', 1, '', [], cancelAction, 1000)))
      .toEqual({ kind: 'feishu_progress', act: 'dislike', sessionId: 7, sender: 'ou_sender' });
  });

  it('按钮 value 不含 cardMessageId：卡片身份取自事件 context，不做冗余扩容', () => {
    // D3：改造前发出的存量卡 value 同样只有四字段，靠 context.open_message_id 归属
    const value = dislikeButtonValue(buildFeishuProgressCard('COMPLETED', 1, '', [], cancelAction, 1000, detailUrl));
    expect(Object.keys(value ?? {}).sort()).toEqual(['act', 'kind', 'sender', 'sessionId']);
  });

  it('非 COMPLETED 终态不渲染点踩按钮', () => {
    for (const status of ['RUNNING', 'FAILED', 'CANCELLED'] as const) {
      const card = buildFeishuProgressCard(status, 1, '', [], { sessionId: 7, sender: 'ou_sender', botId: 1 }, 1000, detailUrl);
      expect(dislikeButtonValue(card)).toBeNull();
    }
  });

  it('未点踩与已点踩的按钮 value 完全一致（同一个按钮 toggle）', () => {
    const idle = dislikeButtonValue(buildFeishuProgressCard('COMPLETED', 1, '', [], cancelAction, 1000, detailUrl));
    const disliked = dislikeButtonValue(buildFeishuProgressCard('COMPLETED', 1, '', [], cancelAction, 1000, detailUrl, undefined, true));
    expect(disliked).toEqual(idle);
  });
});

describe('feishuSessionDetailUrl', () => {
  it('从回调 URL origin 拼 /tasks/{id}', () => {
    expect(feishuSessionDetailUrl('https://mao.example.com/auth/ecp/feishu-callback', 42))
      .toBe('https://mao.example.com/tasks/42');
  });

  it('已带尾斜杠的站点根同样可用', () => {
    expect(feishuSessionDetailUrl('https://mao.example.com/', 1)).toBe('https://mao.example.com/tasks/1');
  });

  it('空值/非法 URL 返回 undefined', () => {
    expect(feishuSessionDetailUrl('', 1)).toBeUndefined();
    expect(feishuSessionDetailUrl(null, 1)).toBeUndefined();
    expect(feishuSessionDetailUrl('not-a-url', 1)).toBeUndefined();
  });
});

describe('createSessionDetailUrlResolver', () => {
  it('优先用 site.baseUrl 推导深链', async () => {
    const resolve = createSessionDetailUrlResolver({
      getSiteBaseUrl: async () => 'https://mao.example.com',
    });
    await expect(resolve(2245)).resolves.toBe('https://mao.example.com/tasks/2245');
  });

  it('site.baseUrl 带路径时只取 origin', async () => {
    const resolve = createSessionDetailUrlResolver({
      getSiteBaseUrl: async () => 'https://mao.example.com/api',
    });
    await expect(resolve(7)).resolves.toBe('https://mao.example.com/tasks/7');
  });

  it('未配置 site.baseUrl 时由调用方回落 upload.baseUrl', async () => {
    // getSiteBaseUrl() 已内含回落链（site.baseUrl → upload.baseUrl），此处验证空值传递时的行为
    const resolve = createSessionDetailUrlResolver({ getSiteBaseUrl: async () => null });
    await expect(resolve(7)).resolves.toBeUndefined();
  });

  it('getSiteBaseUrl 抛错时不渲染按钮', async () => {
    const resolve = createSessionDetailUrlResolver({
      getSiteBaseUrl: async () => { throw new Error('db down'); },
    });
    await expect(resolve(7)).resolves.toBeUndefined();
  });

  it('站点根不是合法 URL 时不渲染按钮', async () => {
    const resolve = createSessionDetailUrlResolver({ getSiteBaseUrl: async () => 'mao.example.com' });
    await expect(resolve(7)).resolves.toBeUndefined();
  });
});

describe('飞书进度卡片提问表单', () => {
  const cancelAction = { sessionId: 7, sender: 'ou_sender' };
  const singleAsk = {
    sessionId: 7,
    requestId: 'req-single',
    senderOpenId: 'ou_sender',
    questions: [{
      question: '选哪个？',
      header: '方案',
      multiSelect: false,
      options: [
        { label: '甲', description: '说明甲' },
        { label: '乙', description: '说明乙' },
      ],
    }],
  };
  const multiAsk = {
    sessionId: 7,
    requestId: 'req-multi',
    senderOpenId: 'ou_sender',
    questions: [{
      question: '要哪些？',
      header: '范围',
      multiSelect: true,
      options: [
        { label: 'A', description: '说明A' },
        { label: 'B', description: '说明B' },
      ],
    }],
  };

  function formsOf(card: Record<string, unknown>): CardElement[] {
    return elementsOf(card).filter((element) => element.tag === 'form');
  }

  it('执行中同时放一组单选和一组多选，提交在 form 内、取消在 form 外', () => {
    const card = buildFeishuProgressCard(
      'RUNNING', 2, '正文', ['ask_user_questions：向用户提问（执行中）', 'read_file：执行中…'], cancelAction, undefined, 'https://mao.example.com/tasks/7',
      [singleAsk, multiAsk],
    );
    expect(card.header).toEqual({ template: 'orange', title: { tag: 'plain_text', content: '等待你的回复' } });
    expect(statusLineOf(card)).toBe('**状态：等待你的回复** · 第 2 轮');
    expect(JSON.stringify(card)).toContain('下面有 2 道题');
    expect(JSON.stringify(card)).toContain('不用在卡片下面再发一条消息');
    expect(JSON.stringify(card)).not.toContain('ask_user_questions');
    expect(JSON.stringify(card)).toContain('read_file：执行中…');
    const forms = formsOf(card);
    expect(forms.map((form) => form.name)).toEqual(['ask_0', 'ask_1']);
    const tags = elementsOf(card).map((element) => element.tag);
    const toolIndex = elementsOf(card).findIndex((element) => element.content?.includes('本轮工具'));
    expect(toolIndex).toBeGreaterThanOrEqual(0);
    expect(toolIndex).toBeLessThan(tags.indexOf('form'));
    expect(tags.lastIndexOf('form')).toBeLessThan(tags.indexOf('column_set'));

    const singleSelect = forms[0].elements?.find((element) => element.tag === 'select_static');
    const multiSelect = forms[1].elements?.find((element) => element.tag === 'multi_select_static');
    expect(singleSelect?.required).toBeUndefined();
    expect(multiSelect?.required).toBeUndefined();
    expect(singleSelect?.options?.map((option) => option.value)).toEqual(['0', '1']);
    expect(singleSelect?.options?.map((option) => option.text?.content)).toEqual(['甲', '乙']);
    expect(JSON.stringify(singleSelect?.options)).not.toContain('说明甲');
    expect(forms[0].elements?.find((element) => element.tag === 'markdown')?.content).toContain('**方案**');
    expect(forms[0].elements?.find((element) => element.tag === 'markdown')?.content).toContain('选哪个？');
    expect(forms[0].elements?.find((element) => element.tag === 'markdown')?.content).toContain('甲：说明甲');
    const singleInput = forms[0].elements?.find((element) => element.tag === 'input');
    expect(singleInput?.required).toBeUndefined();
    expect(singleInput?.placeholder?.content).toBe('其他（可选）');
    expect(singleSelect?.name).toBe('q0_0');
    expect(singleInput?.name).toBe('c0_0');
    expect(multiSelect?.name).toBe('q1_0');
    expect(forms[1].elements?.find((element) => element.tag === 'input')?.name).toBe('c1_0');

    const names = forms.flatMap((form) => form.elements ?? [])
      .map((element) => element.name)
      .filter((name): name is string => name != null && name !== '');
    expect(new Set(names).size).toBe(names.length);

    const submit = forms[0].elements?.find((element) => element.tag === 'button');
    expect(submit?.text?.content).toBe('提交答案');
    expect(submit?.name).toBe('submit_0');
    expect(forms[1].elements?.find((element) => element.tag === 'button')?.name).toBe('submit_1');
    expect(submit?.form_action_type).toBe('submit');
    expect(submit?.value).toEqual({
      kind: 'feishu_ask', act: 'submit', sessionId: 7, requestId: 'req-single', sender: 'ou_sender',
    });
    expect(submit?.behaviors?.[0]?.value).toEqual(submit?.value);
    expect(forms[1].elements?.find((element) => element.tag === 'button')?.behaviors?.[0]?.value).toEqual(
      expect.objectContaining({ requestId: 'req-multi' }),
    );
    expect(forms.flatMap((form) => form.elements ?? []).some((element) => element.tag === 'button' && JSON.stringify(element).includes('feishu_progress'))).toBe(false);
    expect(cancelButtonValue(card)).toEqual({ kind: 'feishu_progress', act: 'cancel', sessionId: 7, sender: 'ou_sender' });
    expect(sessionDetailButtons(card)).toEqual([{ label: '会话详情', url: 'https://mao.example.com/tasks/7' }]);
  });

  it('完成、失败、取消都不渲染表单', () => {
    for (const status of ['COMPLETED', 'FAILED', 'CANCELLED'] as const) {
      const card = buildFeishuProgressCard(status, 1, '结束', [], cancelAction, 1000, undefined, [singleAsk, multiAsk]);
      expect(formsOf(card)).toEqual([]);
      expect(JSON.stringify(card)).not.toContain('req-single');
      expect(JSON.stringify(card)).not.toContain('req-multi');
    }
  });
});

describe('formatFeishuDuration', () => {
  it('按秒/分/时分级展示并省略零头', () => {
    expect(formatFeishuDuration(0)).toBe('0 秒');
    expect(formatFeishuDuration(59_999)).toBe('59 秒');
    expect(formatFeishuDuration(60_000)).toBe('1 分');
    expect(formatFeishuDuration(506_000)).toBe('8 分 26 秒');
    expect(formatFeishuDuration(3_600_000)).toBe('1 小时');
    expect(formatFeishuDuration(3_725_000)).toBe('1 小时 2 分');
  });

  it('负数按 0 秒处理', () => {
    expect(formatFeishuDuration(-5000)).toBe('0 秒');
  });
});

describe('飞书进度卡片运行中子代理', () => {
  const subagents: FeishuSubagentSummary[] = [
    { taskId: 1, agentType: 'explorer', title: '排查卡片进度链路', status: 'RUNNING', round: 2 },
    { taskId: 2, agentType: 'worker', title: '实现子代理展示', status: 'RUNNING', round: 0 },
  ];

  function cardWith(
    subagentList: FeishuSubagentSummary[] = subagents,
    status: 'RUNNING' | 'COMPLETED' = 'RUNNING',
    content = '正文',
  ): Record<string, unknown> {
    return buildFeishuProgressCard(
      status, 1, content, ['wait_subagents：等待后台子代理（执行中）'],
      undefined, undefined, undefined, undefined, false, subagentList,
    );
  }

  function subagentTextOf(card: Record<string, unknown>): string | undefined {
    return elementsOf(card)
      .map((element) => element.content ?? '')
      .find((value) => value.startsWith('**子代理'));
  }

  it('执行中在正文后、本轮工具前展示类型/标题/轮次', () => {
    const card = cardWith();
    const contents = elementsOf(card).map((element) => element.content ?? '');
    expect(subagentTextOf(card)).toBe(
      '**子代理 · 2 个运行中**\n- 调研 · 排查卡片进度链路 · 第 2 轮\n- 开发 · 实现子代理展示',
    );
    const contentIndex = contents.indexOf('正文');
    const subagentIndex = contents.findIndex((text) => text.startsWith('**子代理'));
    const toolsIndex = contents.findIndex((text) => text.startsWith('**本轮工具'));
    expect(subagentIndex).toBeGreaterThan(contentIndex);
    expect(toolsIndex).toBeGreaterThan(subagentIndex);
  });

  it('无子代理或终态不渲染段落', () => {
    expect(JSON.stringify(cardWith([]))).not.toContain('**子代理');
    expect(JSON.stringify(cardWith(subagents, 'COMPLETED'))).not.toContain('**子代理');
  });

  it('超过 5 条折叠为「另有 N 个运行中」', () => {
    const many = Array.from({ length: 7 }, (_, index) => ({
      taskId: index + 1,
      agentType: 'explorer',
      title: `任务 ${index + 1}`,
      status: 'RUNNING',
      round: 1,
    }));
    const text = subagentTextOf(cardWith(many));
    expect(text).toContain('- 另有 2 个运行中');
    expect(text?.match(/- 调研/g)).toHaveLength(5);
  });

  it('未知类型保留原值，空类型显示「子代理」，恢复中带状态', () => {
    const text = subagentTextOf(cardWith([
      { taskId: 3, agentType: 'custom', title: '自定义任务', status: 'RUNNING', round: 1 },
      { taskId: 4, agentType: null, title: '空类型任务', status: 'RECOVERING', round: 0 },
      { taskId: 5, agentType: 'default', title: '默认任务', status: 'RUNNING', round: 0 },
    ]));
    expect(text).toContain('- custom · 自定义任务 · 第 1 轮');
    expect(text).toContain('- 子代理 · 空类型任务 · 恢复中');
    expect(text).toContain('- 通用 · 默认任务');
  });

  it('标题清洗换行与 markdown 字符', () => {
    const text = subagentTextOf(cardWith([
      { taskId: 6, agentType: 'reviewer', title: '  审查\n*卡片*  `代码`  ', status: 'RUNNING', round: 0 },
    ]));
    const line = text?.split('\n').find((value) => value.startsWith('- 审查'));
    expect(line).toBe('- 审查 · 审查 卡片 代码');
    expect(line).not.toContain('*');
    expect(line).not.toContain('`');
  });
});

describe('limitMarkdownTables（飞书卡片表格数上限 5）', () => {
  const table = (n: number): string => `| 列A | 列B |\n|---|---|\n| 值${n} | ${n} |`;
  const cards = (n: number): string => Array.from({ length: n }, (_, i) => table(i + 1)).join('\n\n');

  it('5 张及以内原样输出', () => {
    expect(limitMarkdownTables(cards(3))).toBe(cards(3));
    expect(limitMarkdownTables(cards(5))).toBe(cards(5));
  });

  it('第 6 张起整体转 fenced code block，前 5 张保持表格', () => {
    const out = limitMarkdownTables(cards(7));
    expect(out.match(/^```$/gm)?.length).toBe(4); // 第 6、7 张各一对围栏
    // 前 5 张表格完整保留在代码块外
    for (let i = 1; i <= 5; i++) expect(out).toContain(`| 值${i} | ${i} |`);
    // 第 6、7 张被围栏包住
    expect(out).toContain('```\n| 列A | 列B |\n|---|---|\n| 值6 | 6 |\n```');
    expect(out).toContain('```\n| 列A | 列B |\n|---|---|\n| 值7 | 7 |\n```');
  });

  it('代码块内看似表格的管道行不参与计数', () => {
    const inFence = ['```markdown', ...[1, 2, 3, 4, 5, 6, 7].map(table), '```'].join('\n');
    const content = `${inFence}\n\n${table(99)}`;
    // 唯一一张真实表格（第 8 个形态）仍在限额内，不应新增围栏
    expect(limitMarkdownTables(content).match(/^```/gm)?.length).toBe(2);
  });

  it('无表格内容不做任何改动', () => {
    const content = '# 标题\n\n- 列表项\n\n普通正文，含 a|b 但不是表格。';
    expect(limitMarkdownTables(content)).toBe(content);
  });

  it('每张表独立计数（空行分隔）', () => {
    const out = limitMarkdownTables(cards(6));
    expect(out.match(/^```$/gm)?.length).toBe(2);
    expect(out).toContain('| 值5 | 5 |');
    expect(out).not.toContain('| 值6 | 6 |\n\n'); // 第 6 张被围栏包住
  });

  it('buildFeishuProgressCard 正文同样受限（终态长报告不再整张卡失败）', () => {
    const card = buildFeishuProgressCard('COMPLETED', 8, cards(8), []);
    const body = elementsOf(card)
      .filter((element) => element.tag === 'markdown')
      .map((element) => element.content ?? '')
      .find((content) => content.includes('列A')) ?? '';
    // 卡片正文里只剩 5 张表格，其余 3 张在代码块中
    const fenceTables = (body.match(/^```$/gm) ?? []).length / 2;
    expect(fenceTables).toBe(3);
    expect(body).toContain('| 值5 | 5 |');
    expect(body).toContain('| 值8 | 8 |');
  });
});
