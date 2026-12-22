import { describe, expect, it, vi } from 'vitest';
import {
  CreateScheduledTaskTool, DeleteScheduledTaskTool, GetScheduledTaskTool, ListScheduledTasksTool, UpdateScheduledTaskTool,
} from './scheduled-task-tools.js';

describe('ScheduledTaskTools', () => {
  const scheduled = {
    createTask: vi.fn(async () => ({ id: 3, name: 'n', cronExpression: '0 0 9 * * *', nextFireTime: 't', sessionId: 11 })),
    listByUser: vi.fn(async () => [{ id: 3, name: 'n' }]),
    getTaskForUser: vi.fn(async () => ({ id: 3, name: 'n', prompt: 'p' })),
    updateTask: vi.fn(async () => ({ id: 3, name: 'n2' })),
    deleteTask: vi.fn(),
  };
  const sessions = { getSession: vi.fn(async () => ({ id: 11, agentId: 5, userId: 7 })) };

  it('creates lists updates and deletes', async () => {
    const create = new CreateScheduledTaskTool(scheduled as never, sessions as never);
    expect(create.getName()).toBe('create_scheduled_task');
    expect(create.getToolPrompt()).toContain('cron');
    expect(create.getToolPrompt()).toContain('任务本体');
    expect(create.getToolPrompt()).toContain('严禁在 prompt 中要求创建、修改或删除定时任务');
    expect(create.getToolPrompt()).toContain('一次性任务');
    expect(create.getToolPrompt()).toContain('仅服务于用户直接表达的定时处理需求');
    expect(create.getToolPrompt()).toContain('禁止在自身任务执行中擅自给自己设置定时任务');
    expect(create.getToolPrompt()).toContain('应直接使用 Shell 工具处理');
    expect(create.getDescription()).toContain('仅响应用户直接表达的定时处理需求');
    expect(create.getDescription()).toContain('禁止在自身任务执行中擅自给自己创建');
    expect(create.getDescription()).toContain('自动完结');
    expect(create.getInputSchema().properties.prompt.description).toContain('不要包含执行频率');
    expect(create.getInputSchema().properties.prompt.description).toContain('轮询检查');
    expect(create.getInputSchema().properties.once.description).toContain('一次性');
    const created = JSON.parse(await create.execute(JSON.stringify({
      name: 'n', prompt: 'p', cron_expression: '0 0 9 * * *', once: true,
    }), 11, 7, null));
    expect(created.success).toBe(true);
    expect(scheduled.createTask).toHaveBeenCalledWith(7, 5, 11, 'n', 'p', '0 0 9 * * *', true);
    const updated = new UpdateScheduledTaskTool(scheduled as never);
    await updated.execute(JSON.stringify({ task_id: 3, once: false }), 11, 7, null);
    expect(scheduled.updateTask).toHaveBeenCalledWith(3, 7, null, null, null, null, false);
    // 会话缺失在生产表现为 getSession 抛 SESSION_NOT_FOUND（OD-1 契约：不存在即抛，绝不返回 null），
    // 经工具的 try/catch 转 errorJson(message)——按生产契约桩 rejecting（原 null 桩断言的是死分支）。
    sessions.getSession.mockRejectedValueOnce(new Error('会话不存在'));
    expect(JSON.parse(await create.execute(JSON.stringify({
      name: 'n', prompt: 'p', cron_expression: '0 0 9 * * *',
    }), 11, 7, null)).error).toContain('会话不存在');
    // 无会话上下文（sessionId 为空）→ 无法定位 Agent
    expect(JSON.parse(await create.execute(JSON.stringify({
      name: 'n', prompt: 'p', cron_expression: '0 0 9 * * *',
    }), null, 7, null)).error).toContain('Agent');

    const list = new ListScheduledTasksTool(scheduled as never);
    expect(list.getName()).toBe('list_scheduled_tasks');
    expect(JSON.parse(await list.execute('{}', 11, 7, null)).total).toBe(1);
    expect(JSON.parse(await list.execute('{}', null, null, null)).error).toContain('用户');

    const get = new GetScheduledTaskTool(scheduled as never);
    expect(get.getName()).toBe('get_scheduled_task');
    expect(JSON.parse(await get.execute(JSON.stringify({ task_id: 3 }), 11, 7, null)).task.id).toBe(3);
    expect(JSON.parse(await get.execute('{}', 11, 7, null)).error).toContain('task_id');
    expect(JSON.parse(await get.execute(JSON.stringify({ task_id: 0 }), 11, 7, null)).error).toContain('task_id');
    expect(JSON.parse(await get.execute(JSON.stringify({ task_id: 3 }), 11, null, null)).error).toContain('用户');

    const update = new UpdateScheduledTaskTool(scheduled as never);
    expect(update.getName()).toBe('update_scheduled_task');
    expect(JSON.parse(await update.execute(JSON.stringify({ task_id: 3, name: 'n2' }), 11, 7, null)).success).toBe(true);
    expect(JSON.parse(await update.execute('{}', 11, 7, null)).error).toContain('task_id');

    const del = new DeleteScheduledTaskTool(scheduled as never);
    expect(del.getName()).toBe('delete_scheduled_task');
    expect(JSON.parse(await del.execute(JSON.stringify({ task_id: 3 }), 11, 7, null)).success).toBe(true);
    expect(JSON.parse(await del.execute(JSON.stringify({ task_id: 3 }), 11, null, null)).error).toContain('用户');
  });

  it('list_scheduled_tasks 默认过滤已完结任务，include_finished=true 才返回全部', async () => {
    const listByUser = vi.fn(async () => [
      { id: 1, name: '进行中', finished: 0 },
      { id: 2, name: '已完结', finished: 1 },
    ]);
    const list = new ListScheduledTasksTool({ listByUser } as never);

    const filtered = JSON.parse(await list.execute('{}', 11, 7, null));
    expect(filtered.total).toBe(1);
    expect(filtered.tasks.map((t: { id: number }) => t.id)).toEqual([1]);
    expect(filtered.finished_hidden).toBe(1);
    expect(filtered.finished_hidden_hint).toContain('include_finished=true');

    // 无已完结任务时不输出 hint（动作已穷尽，无需指路）
    const ongoingOnly = new ListScheduledTasksTool({ listByUser: vi.fn(async () => [{ id: 1, finished: 0 }]) } as never);
    const ongoing = JSON.parse(await ongoingOnly.execute('{}', 11, 7, null));
    expect(ongoing.total).toBe(1);
    expect(ongoing.finished_hidden).toBe(0);
    expect(ongoing.finished_hidden_hint).toBeUndefined();

    // 显式要求历史：全量返回，不输出隐藏计数
    const all = JSON.parse(await list.execute(JSON.stringify({ include_finished: true }), 11, 7, null));
    expect(all.total).toBe(2);
    expect(all.tasks.map((t: { id: number }) => t.id)).toEqual([1, 2]);
    expect(all.finished_hidden).toBeUndefined();
    expect(all.finished_hidden_hint).toBeUndefined();
  });

  it('list_scheduled_tasks 附带哨兵概要：20 条上限、字段截断与 mao-cli 指路', async () => {
    const longName = '哨兵'.repeat(30);
    const longUrl = 'https://example.com/' + 'x'.repeat(200);
    const watchers = Array.from({ length: 25 }, (_, index) => ({
      id: 100 - index,
      name: longName,
      agentId: 5,
      probeType: 'HTTP',
      method: 'GET',
      url: longUrl,
      scriptPath: null,
      intervalMinutes: 10,
      status: 'ACTIVE',
      triggerMode: 'SPECIFIED_SESSION',
      lastChangedAt: null,
    }));
    const watcherService = { list: vi.fn(async () => watchers) };
    const list = new ListScheduledTasksTool(scheduled as never, (() => watcherService) as never);
    const out = JSON.parse(await list.execute('{}', 11, 7, null));
    expect(out.total).toBe(1);
    expect(out.signal_watchers_total).toBe(25);
    expect(out.signal_watchers_truncated).toBe(true);
    expect(out.signal_watchers).toHaveLength(20);
    expect(out.signal_watchers[0].name.endsWith('…')).toBe(true);
    expect(Array.from(out.signal_watchers[0].name)).toHaveLength(41);
    expect(out.signal_watchers[0].target.endsWith('…')).toBe(true);
    expect(out.signal_watchers[0].target).toContain('GET https://example.com/');
    expect(out.signal_watchers_hint).toContain('mao signal-watcher list');
    expect(out.signal_watchers_hint).toContain('mao signal-watcher get --id');
  });

  it('list_scheduled_tasks：无哨兵不输出 hint，读取失败降级为 signal_watchers_error', async () => {
    const empty = new ListScheduledTasksTool(scheduled as never, (() => ({ list: vi.fn(async () => []) })) as never);
    const emptyOut = JSON.parse(await empty.execute('{}', 11, 7, null));
    expect(emptyOut.signal_watchers).toEqual([]);
    expect(emptyOut.signal_watchers_total).toBe(0);
    expect(emptyOut.signal_watchers_hint).toBeUndefined();

    const broken = new ListScheduledTasksTool(
      scheduled as never,
      (() => ({ list: vi.fn(async () => { throw new Error('signal watcher service not assembled yet'); }) })) as never,
    );
    const brokenOut = JSON.parse(await broken.execute('{}', 11, 7, null));
    expect(brokenOut.total).toBe(1);
    expect(brokenOut.signal_watchers_error).toContain('not assembled');
    expect(brokenOut.signal_watchers).toBeUndefined();

    // 未装配服务（构造参数缺省）：不输出哨兵相关字段，也不报错
    const noServiceOut = JSON.parse(await new ListScheduledTasksTool(scheduled as never).execute('{}', 11, 7, null));
    expect(noServiceOut.total).toBe(1);
    expect(noServiceOut.signal_watchers).toBeUndefined();
    expect(noServiceOut.signal_watchers_total).toBeUndefined();
    expect(noServiceOut.signal_watchers_error).toBeUndefined();
  });

  it('list_scheduled_tasks 列表瘦身：不含 prompt/userId/deleted，get_scheduled_task 才返回完整详情', async () => {
    const listByUser = vi.fn(async () => [
      {
        id: 1, userId: 7, agentId: 5, sessionId: 11, name: '日报', prompt: '很长的任务提示词'.repeat(50),
        cronExpression: '0 0 9 * * *', status: 'ACTIVE', once: 0, fireCount: 3, finished: 0, deleted: 0,
      },
    ]);
    const list = new ListScheduledTasksTool({ listByUser } as never);
    const out = JSON.parse(await list.execute('{}', 11, 7, null));
    expect(out.tasks).toHaveLength(1);
    expect(out.tasks[0].name).toBe('日报');
    expect(out.tasks[0].cronExpression).toBe('0 0 9 * * *');
    expect(out.tasks[0].prompt).toBeUndefined();
    expect(out.tasks[0].userId).toBeUndefined();
    expect(out.tasks[0].deleted).toBeUndefined();

    // include_finished=true 同样瘦身（体积治理不因看历史而破功）
    const allOut = JSON.parse(await list.execute(JSON.stringify({ include_finished: true }), 11, 7, null));
    expect(allOut.tasks[0].prompt).toBeUndefined();
  });

  it('get_scheduled_task 返回完整任务（含 prompt），归属校验走服务层异常', async () => {
    const task = { id: 3, name: '日报', prompt: '生成日报', cronExpression: '0 0 9 * * *' };
    const getTaskForUser = vi.fn(async () => task);
    // 归属校验由服务层 getTaskForUser 抛错，经工具 try/catch 转 errorJson（与 update/delete 同口径）
    const denied = new GetScheduledTaskTool({ getTaskForUser: vi.fn(async () => { throw new Error('无权操作该定时任务'); }) } as never);
    const deniedOut = JSON.parse(await denied.execute(JSON.stringify({ task_id: 3 }), 11, 7, null));
    expect(deniedOut.error).toContain('无权操作');
    expect(JSON.parse(await new GetScheduledTaskTool({ getTaskForUser } as never).execute(JSON.stringify({ task_id: 3 }), 11, 7, null))).toEqual({ task });
    expect(getTaskForUser).toHaveBeenCalledWith(3, 7);
    // 非整数 / 缺参 / 无用户上下文 → errorJson
    const get = new GetScheduledTaskTool({ getTaskForUser } as never);
    expect(JSON.parse(await get.execute(JSON.stringify({ task_id: 'abc' }), 11, 7, null)).error).toContain('task_id');
    expect(JSON.parse(await get.execute('not-json', 11, 7, null)).error).toBeTruthy();
    expect(JSON.parse(await get.execute(JSON.stringify({ task_id: 3 }), 11, null, null)).error).toContain('用户');
  });
});
