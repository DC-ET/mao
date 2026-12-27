// 【2026-12-26 逻辑 BUG 评审回归用例】见 docs/code-review/2026-12-26-verified-logic-bugs.md
// 缺陷已修复：触发卡按钮 sender 与映射落库均改为原绑定用户的 open_id，属主本人可取消/重试。
import { describe, expect, it } from 'vitest';
import { FeishuRunProgressAdapter } from './feishu/run-progress-adapter.js';
import { FeishuCardActionService } from './feishu/card-action.service.js';
import type { TriggeredRunContext } from './session/channel-run-progress.js';

/**
 * 修复：触发进度卡建卡时经通讯录把绑定 union_id 解析成 open_id，按钮 value.sender 与
 * feishu_progress_card.sender_open_id 统一落 open_id；存量 union_id 卡由回调侧换算兼容。
 */

const OWNER_OPEN_ID = 'ou_7d8a6e6df7621556ce0d21922b676706'; // 入站事件 sender.sender_id.open_id
const OWNER_UNION_ID = 'on_5f2d8c1b9e4a4c7f8b3d2e1a9c0f6b5d'; // feishu_binding.union_id（另一套 ID 空间）
const SESSION_ID = 4147;
const BOT_ID = 3;
const CARD_MESSAGE_ID = 'omd_trigger_card_1';

function larkClientCapture() {
  const sent: Array<{ params?: Record<string, unknown>; data: Record<string, unknown> }> = [];
  const client = {
    contact: {
      v3: {
        user: {
          get: async (req: { path: { user_id: string }; params?: { user_id_type?: string } }) => {
            expect(req.path.user_id).toBe(OWNER_UNION_ID);
            expect(req.params?.user_id_type).toBe('union_id');
            return { code: 0, data: { user: { union_id: OWNER_UNION_ID, open_id: OWNER_OPEN_ID } } };
          },
        },
      },
    },
    im: {
      v1: {
        message: {
          create: async (req: { params?: Record<string, unknown>; data: Record<string, unknown> }) => {
            sent.push(req);
            return { code: 0, data: { message_id: CARD_MESSAGE_ID } };
          },
          reply: async (req: { data: Record<string, unknown> }) => {
            sent.push({ data: req.data });
            return { code: 0, data: { message_id: CARD_MESSAGE_ID } };
          },
          patch: async () => ({ code: 0, data: {} }),
        },
      },
    },
  };
  return { client, sent };
}

/** 真实适配器建卡：群聊会话，属主绑定 union_id=OWNER_UNION_ID。 */
async function createTriggeredCard(): Promise<{ buttonValue: Record<string, unknown> }> {
  const { client, sent } = larkClientCapture();
  const db = {
    queryOne: async (sql: string) => {
      if (sql.includes('feishu_session_channel')) {
        return { appId: String(BOT_ID), chatId: 'oc_chat_1', chatType: 'group' };
      }
      if (sql.includes('feishu_binding')) return { unionId: OWNER_UNION_ID };
      return null;
    },
  };
  const adapter = new FeishuRunProgressAdapter({
    db: db as never,
    getFeishuClient: async () => client as never,
    feishuMessageService: {
      recordP2pMessage: async () => undefined,
      findThreadRootMessageId: async () => null,
    } as never,
    createPatchedProgress: (() => ({ update: async () => undefined })) as never,
    upsertProgressCard: async () => undefined,
    deleteProgressCard: async () => undefined,
    sessionDetailUrl: async () => 'https://mao.example/tasks/4147',
  });
  const ctx: TriggeredRunContext = {
    sessionId: SESSION_ID, executionId: 'exec-1', userId: 10, runtimeUserId: 10,
    source: 'feishu', trigger: { kind: 'SCHEDULED', refId: 7, names: ['每日巡检'] },
  };
  const handle = await adapter.create(ctx, null);
  expect(handle?.cardId).toBe(CARD_MESSAGE_ID);
  expect(sent.length).toBe(1);
  const card = JSON.parse(String(sent[0]!.data.content)) as {
    body: { elements: Array<{ columns?: Array<{ elements: Array<Record<string, unknown>> }> }> };
  };
  const buttons = card.body.elements.flatMap((el) => (el.columns ?? []).flatMap((c) => c.elements));
  const cancel = buttons.find((b) => (b.value as Record<string, unknown>)?.act === 'cancel');
  expect(cancel, '触发卡应渲染「取消任务」按钮').toBeDefined();
  return { buttonValue: cancel!.value as Record<string, unknown> };
}

function actionService(onCancel: (sessionId: number) => void) {
  return new FeishuCardActionService({
    queuePort: {
      findByCardMessageId: async () => null,
    } as never,
    interrupt: () => undefined,
    findActiveCard: async () => CARD_MESSAGE_ID,
    cancelRunning: async (sessionId: number) => { onCancel(sessionId); return true; },
    patchCard: async () => undefined,
    sessionDetailUrl: async () => 'https://mao.example/tasks/4147',
  });
}

function cardActionEvent(buttonValue: Record<string, unknown>, operatorOpenId: string) {
  return {
    context: { open_message_id: CARD_MESSAGE_ID },
    open_message_id: CARD_MESSAGE_ID,
    operator: { open_id: operatorOpenId },
    action: { value: buttonValue },
  };
}

describe('飞书触发进度卡按钮鉴权主体', () => {
  it('对照：按钮 sender 为属主 open_id（入站卡口径）时，属主可取消', async () => {
    const { buttonValue } = await createTriggeredCard();
    const cancelled: number[] = [];
    const res = await actionService((sid) => cancelled.push(sid))
      .handle(cardActionEvent({ ...buttonValue, sender: OWNER_OPEN_ID }, OWNER_OPEN_ID), String(BOT_ID));
    expect(cancelled).toEqual([SESSION_ID]);
    expect(res?.toast?.content).toBe('正在取消任务');
  });

  it('触发卡：按钮 sender 为属主 open_id，属主本人点「取消任务」应可取消', async () => {
    const { buttonValue } = await createTriggeredCard();
    expect(buttonValue.sender).toBe(OWNER_OPEN_ID);
    const cancelled: number[] = [];
    const res = await actionService((sid) => cancelled.push(sid))
      .handle(cardActionEvent(buttonValue, OWNER_OPEN_ID), String(BOT_ID));
    expect(res?.toast?.content).toBe('正在取消任务');
    expect(cancelled).toEqual([SESSION_ID]);
  });
});
