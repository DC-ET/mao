import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encryptAesGcmNonNull } from '../crypto/aes-gcm.js';
import { Db } from '../db/db.js';
import { createReviewIm, type ReviewImDeps } from './background-review-im.js';
import type { ReviewTarget } from './background-review-runner.js';

const handles: DatabaseSync[] = [];
afterEach(() => { for (const db of handles.splice(0)) db.close(); });

// 只替换 MySQL 锁和时间语法。执行真实的授权查询和认领事务；不建任何最近入站/群日志表。
function fixture(source: ReviewTarget['source'] = 'feishu', text = '已完成') {
  const sql = new DatabaseSync(':memory:');
  handles.push(sql);
  sql.exec(`CREATE TABLE session (id INTEGER PRIMARY KEY, source, user_id DEFAULT 7, last_runtime_user_id DEFAULT 7,
      project_key, task_epoch DEFAULT 3, active_run_id DEFAULT 'r1', status DEFAULT 'ACTIVE', phase DEFAULT 'COMPLETED',
      deleted DEFAULT 0, dispatch_paused DEFAULT 0, dispatch_lease_until DEFAULT '2099-01-01', subagent_hold_reason);
    CREATE TABLE user (id,status,deleted); INSERT INTO user VALUES(7,1,0),(8,1,0);
    CREATE TABLE background_review_delivery (id INTEGER PRIMARY KEY,session_id,run_id,task_epoch,runtime_user_id,
      source,origin_at,target_hash,message_id,content_hash,status DEFAULT 'AUTHORIZED',next_part DEFAULT 0,
      attempts DEFAULT 0,claim_token,next_attempt_at,UNIQUE(session_id,run_id));
    CREATE TABLE session_activity (id INTEGER PRIMARY KEY, session_id,type,target,summary,status,detail_json);
    CREATE TABLE message (id INTEGER PRIMARY KEY, session_id,role,content,metadata,deleted);
    CREATE TABLE subagent_execution (id,parent_session_id,attempt_no,runtime_user_id,started_at);
    INSERT INTO subagent_execution VALUES(9,42,1,7,'2026-12-10');
    CREATE TABLE subagent_result_event (parent_session_id,parent_epoch,execution_id,attempt_no,runtime_user_id,state,
      claimed_run_id,next_retry_at); INSERT INTO subagent_result_event VALUES(42,3,9,1,7,'PENDING',NULL,NULL);
    CREATE TABLE feishu_session_channel (session_id,app_id,chat_id,chat_type);
    INSERT INTO feishu_session_channel VALUES(42,'1','oc_chat','group');
    CREATE TABLE feishu_bot (id INTEGER,app_id,enabled,deleted); INSERT INTO feishu_bot VALUES(1,'app',1,0);
    CREATE TABLE feishu_chat_member (app_id,chat_id,user_id); INSERT INTO feishu_chat_member VALUES('1','oc_chat',7);
    CREATE TABLE feishu_chat (app_id,chat_id,session_id);
    CREATE TABLE feishu_binding (user_id,union_id,deleted,created_at);
    INSERT INTO feishu_binding VALUES(7,'on_7',0,'2026-10-01');
    CREATE TABLE feishu_thread_session (id,app_id,chat_id,thread_id,root_message_id,session_id);
    INSERT INTO feishu_thread_session VALUES(2,'1','oc_chat','thread','om_root',42);
    CREATE TABLE dingtalk_chat (bot_id,conversation_id,chat_type,session_id,owner_user_id);
    INSERT INTO dingtalk_chat VALUES(3,'cid','group',42,8);
    CREATE TABLE dingtalk_bot (id,client_id,client_secret,robot_code,enabled,deleted);
    CREATE TABLE dingtalk_chat_member (bot_id,conversation_id,user_id,userid);
    INSERT INTO dingtalk_chat_member VALUES(3,'cid',7,'staff');
    CREATE TABLE dingtalk_binding (user_id,userid,deleted,created_at);
    INSERT INTO dingtalk_binding VALUES(7,'staff',0,'2026-10-01');
    CREATE TABLE weixin_session_peer (session_id,wx_user_id,updated_at);
    INSERT INTO weixin_session_peer VALUES(42,'wx_peer','2026-12-09');
    CREATE TABLE weixin_channel_account (id,user_id,account_id,enabled,deleted,created_at);
    INSERT INTO weixin_channel_account VALUES(1,7,'account',1,0,'2026-10-01');
    CREATE TABLE weixin_channel_context_token (account_id,wx_user_id,deleted,token);
    INSERT INTO weixin_channel_context_token VALUES('account','other',0,'other-context'),('account','wx_peer',0,'context');`);
  const projects = { feishu: 'feishu-chat-1-oc_chat', dingtalk: 'dingtalk-chat-3-cid', weixin: 'weixin-bot' };
  sql.prepare('INSERT INTO session(id,source,user_id,project_key) VALUES(42,?,?,?)')
    .run(source, source === 'weixin' ? 7 : 8, projects[source]);
  sql.prepare(`INSERT INTO dingtalk_bot VALUES(3,'client',?,'robot',1,0)`).run(encryptAesGcmNonNull('test', 'fixture'));
  type Query = { sql: string; values: (string | number | null)[] };
  function prepareSql(query: string) {
    return sql.prepare(query.replaceAll(' FOR UPDATE', '').replaceAll('NOW(3)', 'CURRENT_TIMESTAMP')
      .replaceAll('TIMESTAMPADD(SECOND, ?, CURRENT_TIMESTAMP)', "datetime(CURRENT_TIMESTAMP, '+' || ? || ' seconds')"));
  }
  const conn = {
    beginTransaction: () => sql.exec('BEGIN'), commit: () => sql.exec('COMMIT'), rollback: () => sql.exec('ROLLBACK'), release() {},
    query(q: Query) {
      return [prepareSql(q.sql).all(...q.values)];
    },
    execute(q: Query) {
      const r = prepareSql(q.sql).run(...q.values);
      return [{ affectedRows: r.changes, insertId: r.lastInsertRowid }];
    },
  };
  const db = new Db({ getConnection: async () => conn } as never);
  const sent = { code: 0, data: { message_id: 'om_out' } };
  const create = vi.fn(async (_args: unknown) => sent);
  const reply = vi.fn(async (_args: { data: { uuid: string } }) => sent);
  const recordP2pMessage = vi.fn(async () => {});
  const sendText = vi.fn(async (_account: string, _peer: string, _text: string) => true);
  const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({ accessToken: 'fixture' }));
  const deps: ReviewImDeps = {
    db, cfg: {
      feishu: { bot: { enabled: true, reply: { maxLength: 2000 } } }, weixin: { bot: { enabled: true } },
      dingtalk: { enabled: true, appSecretKey: 'fixture', replyMaxLength: 2000 },
    },
    getFeishuClient: async () => ({ im: { v1: { message: { create, reply } } } } as never),
    feishuMessageService: { recordP2pMessage }, ecpAuth: { isEnabled: async () => false },
    ecpSessionRepo: { findByUserId: async () => null, decryptToken: () => null }, weixinSend: { sendText }, fetchImpl,
  };
  const target = { source, sessionId: 42, runtimeUserId: 7, runId: 'r1' };
  const result = { ...target, messageId: 31, text };
  const im = createReviewIm(deps);
  async function prepare() {
    expect(await im.authorizeIm(target)).toBe(true);
    sql.exec(`UPDATE subagent_result_event SET state='CLAIMED',claimed_run_id='r1'; UPDATE session SET phase='RUNNING'`);
    expect(await im.authorizeIm(target)).toBe(true);
    await db.transaction(tx => im.enqueueIm(tx, result));
    sql.exec(`UPDATE session SET phase='COMPLETED';
      INSERT INTO session_activity(session_id,type,target,summary,status,detail_json)
        VALUES(42,'background_review','r1','reply','SUCCESS','{"runtimeUserId":7,"messageId":31}')`);
    sql.prepare(`INSERT INTO message VALUES(31,42,'ASSISTANT',?,'{"backgroundReviewRunId":"r1"}',0)`).run(text + '[^1^]');
  }
  function release() {
    sql.exec(`UPDATE session SET active_run_id=NULL,dispatch_lease_until=NULL;
      UPDATE subagent_result_event SET state='ACKED'`);
  }
  const due = () => sql.exec(`UPDATE background_review_delivery SET next_attempt_at='2000-01-01' WHERE status IN ('PENDING','SENDING')`);
  const delivery = () => sql.prepare('SELECT * FROM background_review_delivery').get();
  return { sql, deps, create, reply, recordP2pMessage, sendText, fetchImpl, target, result, prepare, release, due, delivery, ...im };
}

describe('createReviewIm', () => {
  it('预约释放、结果确认后按原 uuid 补投；并发巡检和重启后不重发', async () => {
    const f = fixture();
    await f.prepare();
    f.reply.mockRejectedValueOnce(new Error('timeout')).mockRejectedValueOnce(new Error('timeout'));
    await expect(f.deliverIm(f.result)).rejects.toThrow('投递失败');
    expect(f.delivery()).toMatchObject({ status: 'PENDING', attempts: 1, claim_token: null });
    f.release();
    const other = createReviewIm(f.deps);
    await other.retryDeliveries();
    expect(f.reply).toHaveBeenCalledTimes(2);
    f.due();
    await Promise.all([other.retryDeliveries(), f.retryDeliveries()]);
    await createReviewIm(f.deps).retryDeliveries();
    expect(f.delivery()).toMatchObject({ status: 'SENT', attempts: 2, next_attempt_at: null });
    expect(f.reply).toHaveBeenCalledTimes(3);
    expect(new Set(f.reply.mock.calls.map(([args]) => args.data.uuid)).size).toBe(1);
  });

  it('决定提交后、首发前退出：不依赖原预约、执行行和结果账本', async () => {
    const f = fixture('dingtalk');
    await f.prepare();
    f.release();
    f.sql.exec('DELETE FROM subagent_execution; DELETE FROM subagent_result_event');
    await createReviewIm(f.deps).retryDeliveries();
    expect(f.delivery()).toMatchObject({ status: 'SENT' });
    expect(JSON.parse(String(f.fetchImpl.mock.calls[1][1]?.body)).openConversationId).toBe('cid');
  });

  it('领取后崩溃，只有过期租约可接管', async () => {
    const f = fixture();
    await f.prepare();
    f.release();
    f.sql.exec(`UPDATE background_review_delivery SET status='SENDING',claim_token='old',next_attempt_at='2099-01-01'`);
    await f.retryDeliveries();
    expect(f.reply).not.toHaveBeenCalled();
    f.due();
    await createReviewIm(f.deps).retryDeliveries();
    expect(f.reply).toHaveBeenCalledOnce();
    expect(f.delivery()).toMatchObject({ status: 'SENT', claim_token: null });
  });

  it('未提交的决定不能被巡检拾取', async () => {
    const f = fixture();
    expect(await f.authorizeIm(f.target)).toBe(true);
    await expect(f.deps.db.transaction(async tx => {
      await f.enqueueIm(tx, f.result);
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    f.release();
    await f.retryDeliveries();
    expect(f.delivery()).toMatchObject({ status: 'AUTHORIZED', message_id: null, attempts: 0 });
    expect(f.reply).not.toHaveBeenCalled();
  });

  it.each([`UPDATE session SET task_epoch=4`, `UPDATE session SET deleted=1`, `UPDATE session SET user_id=7`,
    `UPDATE user SET status=0 WHERE id=7`, `UPDATE session SET last_runtime_user_id=8`, `DELETE FROM feishu_chat_member`,
    `UPDATE feishu_thread_session SET root_message_id='other'`, `UPDATE message SET content='tampered'`,
    `UPDATE session SET active_run_id='other'`, `UPDATE feishu_binding SET deleted=1`])('释放后复验拒绝：%s', async change => {
    const f = fixture();
    await f.prepare();
    f.release();
    f.sql.exec(change);
    await f.retryDeliveries();
    expect(f.reply).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
    expect(f.delivery()?.status).not.toBe('SENT');
  });
  it('飞书仅 reply 原话题，跨实例在途/成功重入不重发', async () => {
    const f = fixture();
    await f.prepare();
    const other = createReviewIm(f.deps);
    let entered = false;
    f.reply.mockImplementationOnce(async () => {
      await other.deliverIm(f.result);
      entered = true;
      return { code: 0, data: { message_id: 'om_reply' } };
    });
    await f.deliverIm(f.result);
    await other.deliverIm(f.result);
    expect(entered).toBe(true);
    expect(f.reply).toHaveBeenCalledTimes(1);
    expect(f.reply).toHaveBeenCalledWith({ path: { message_id: 'om_root' }, data: {
      msg_type: 'text', content: JSON.stringify({ text: '已完成' }), uuid: expect.any(String),
    } });
    expect(f.create).not.toHaveBeenCalled();
  });

  it('同一会话新 run 独立投递，旧 run 不得借新租约重发', async () => {
    const f = fixture();
    await f.prepare();
    await f.deliverIm(f.result);
    f.sql.exec(`UPDATE session SET active_run_id='r2'; UPDATE subagent_result_event SET state='PENDING',claimed_run_id=NULL;`);
    const next = { ...f.target, runId: 'r2' };
    expect(await f.authorizeIm(next)).toBe(true);
    await f.enqueueIm(f.deps.db, { ...next, messageId: 32, text: '已完成' });
    f.sql.exec(`UPDATE subagent_result_event SET state='CLAIMED',claimed_run_id='r2';
      INSERT INTO session_activity(session_id,type,target,summary,status,detail_json)
        VALUES(42,'background_review','r2','reply','SUCCESS','{"runtimeUserId":7,"messageId":32}');
      INSERT INTO message VALUES(32,42,'ASSISTANT','已完成','{"backgroundReviewRunId":"r2"}',0)`);
    await expect(f.deliverIm(f.result)).rejects.toThrow('授权');
    await f.deliverIm({ ...next, messageId: 32, text: '已完成' });
    expect(f.reply).toHaveBeenCalledTimes(2);
    expect(f.reply.mock.calls[0][0].data.uuid).not.toBe(f.reply.mock.calls[1][0].data.uuid);
  });

  it('补发前重验授权，不能追随被替换的话题', async () => {
    const f = fixture();
    await f.prepare();
    f.reply.mockImplementationOnce(async () => {
      f.sql.exec(`UPDATE feishu_thread_session SET root_message_id='other'`);
      throw new Error('timeout');
    });
    await expect(f.deliverIm(f.result)).rejects.toThrow('投递失败');
    expect(f.reply).toHaveBeenCalledTimes(1);
    expect(f.create).not.toHaveBeenCalled();
  });

  it('飞书话题失败只用同一 uuid 重试，不回落到群', async () => {
    const f = fixture();
    await f.prepare();
    f.reply.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ code: 230011, data: { message_id: '' } });
    await expect(f.deliverIm(f.result)).rejects.toThrow('投递失败');
    await f.deliverIm(f.result);
    expect(f.reply).toHaveBeenCalledTimes(3);
    expect(new Set(f.reply.mock.calls.map(([args]) => args.data.uuid)).size).toBe(1);
    expect(f.create).not.toHaveBeenCalled();
  });

  it('普通群只发到已确认的原 chat_id', async () => {
    const f = fixture();
    f.sql.exec(`DELETE FROM feishu_thread_session; INSERT INTO feishu_chat VALUES('1','oc_chat',42)`);
    await f.prepare();
    await f.deliverIm(f.result);
    expect(f.create).toHaveBeenCalledWith({ params: { receive_id_type: 'chat_id' }, data: expect.objectContaining({ receive_id: 'oc_chat' }) });
  });

  it.each(['union', 'open'])('飞书私聊按 %s 前缀发送并记录 OUT，拒绝换绑', async kind => {
    const f = fixture();
    f.sql.exec(`DELETE FROM feishu_thread_session; UPDATE session SET user_id=7,project_key='feishu-1-private-7';
      UPDATE feishu_session_channel SET chat_type='p2p',chat_id='p2p:${kind}:on_7'`);
    await f.prepare();
    await f.deliverIm(f.result);
    expect(f.create).toHaveBeenCalledWith({ params: { receive_id_type: `${kind}_id` }, data: expect.objectContaining({ receive_id: 'on_7' }) });
    expect(f.recordP2pMessage).toHaveBeenCalledWith('1', 'om_out', 42, 'OUT');
    f.sql.exec(`UPDATE feishu_binding SET union_id='other'`);
    expect(await f.authorizeIm(f.target)).toBe(false);
  });

  it('飞书 ECP 启用时，原运行者无可用凭据则不授权', async () => {
    const f = fixture();
    f.deps.ecpAuth.isEnabled = async () => true;
    expect(await f.authorizeIm(f.target)).toBe(false);
  });

  it.each([
    `UPDATE session SET last_runtime_user_id=8`, `UPDATE session SET dispatch_lease_until='2000-01-01'`,
    `UPDATE session SET active_run_id='r2'`, `UPDATE session SET deleted=1`, `UPDATE session SET dispatch_paused=1`,
    `UPDATE session SET source='weixin'`, `UPDATE session SET task_epoch=4`, `UPDATE user SET status=0 WHERE id=7`,
    `UPDATE subagent_result_event SET runtime_user_id=8`, `UPDATE feishu_bot SET enabled=0`,
    `DELETE FROM feishu_chat_member`, `DELETE FROM feishu_thread_session`, `UPDATE feishu_binding SET deleted=1`,
    `UPDATE feishu_thread_session SET chat_id='other'`, `UPDATE feishu_thread_session SET root_message_id=''`,
    `UPDATE feishu_thread_session SET root_message_id='other'`, `UPDATE feishu_thread_session SET thread_id='other'`,
  ])('授权后发生变化应阻断再授权和发送：%s', async change => {
    const f = fixture();
    await f.prepare();
    f.sql.exec(change);
    expect(await createReviewIm(f.deps).authorizeIm(f.target)).toBe(false);
    await expect(f.deliverIm(f.result)).rejects.toThrow('授权');
    expect(f.reply).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
  });

  it('拒绝未保存、串 run、篡改正文和 silent 决定', async () => {
    const f = fixture();
    await expect(f.deliverIm(f.result)).rejects.toThrow('授权');
    await f.prepare();
    await expect(f.deliverIm({ ...f.result, text: '替换' })).rejects.toThrow('授权');
    await expect(f.deliverIm({ ...f.result, messageId: 30 })).rejects.toThrow('授权');
    f.sql.exec(`UPDATE message SET metadata='{"backgroundReviewRunId":"r2"}'`);
    await expect(f.deliverIm(f.result)).rejects.toThrow('授权');
    f.sql.exec(`UPDATE message SET metadata='{"backgroundReviewRunId":"r1"}';
      UPDATE session_activity SET summary='silent' WHERE type='background_review'`);
    await expect(f.deliverIm(f.result)).rejects.toThrow('授权');
    expect(f.reply).not.toHaveBeenCalled();
  });

  it.each(['p2p', 'group'])('钉钉 %s 只走绑定机器人和对应目标', async kind => {
    const f = fixture('dingtalk');
    if (kind === 'p2p') f.sql.exec(`UPDATE session SET user_id=7,project_key='dingtalk-3-private-7';
      UPDATE dingtalk_chat SET chat_type='p2p', owner_user_id=7; DELETE FROM dingtalk_chat_member`);
    await f.prepare();
    await f.deliverIm(f.result);
    await f.deliverIm(f.result);
    expect(f.fetchImpl).toHaveBeenCalledTimes(2);
    const data = JSON.parse(String(f.fetchImpl.mock.calls[1][1]?.body));
    expect(data.robotCode).toBe('robot');
    expect(data.openConversationId).toEqual(kind === 'group' ? 'cid' : undefined);
    expect(data.userIds).toEqual(kind === 'group' ? undefined : ['staff']);
    expect(JSON.parse(data.msgParam).text).toBe(f.result.text);
  });

  it.each([`DELETE FROM dingtalk_chat_member`, `UPDATE dingtalk_binding SET userid='changed'`,
    `UPDATE dingtalk_chat SET session_id=43`, `UPDATE dingtalk_binding SET created_at='2026-12-11'`])('钉钉不沿用过期授权：%s', async change => {
    const f = fixture('dingtalk');
    f.sql.exec(change);
    expect(await f.authorizeIm(f.target)).toBe(false);
    expect(f.fetchImpl).not.toHaveBeenCalled();
  });

  it('微信只投绑定对端，失败从未成功的分片继续', async () => {
    const f = fixture('weixin', 'a'.repeat(6001));
    await f.prepare();
    f.sendText.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    await expect(f.deliverIm(f.result)).rejects.toThrow('投递失败');
    f.release();
    f.due();
    await createReviewIm(f.deps).retryDeliveries();
    await f.retryDeliveries();
    expect(f.sendText.mock.calls).toEqual(['a'.repeat(6000), 'a', 'a', 'a'].map(part => ['account', 'wx_peer', part]));
  });

  it.each([`DELETE FROM weixin_session_peer`, `UPDATE weixin_session_peer SET wx_user_id='other'`,
    `UPDATE weixin_session_peer SET updated_at='2026-12-11'`, `UPDATE weixin_channel_account SET enabled=0`,
    `DELETE FROM weixin_channel_context_token WHERE wx_user_id='wx_peer'`])('微信不借用其他 token 或对端：%s', async change => {
    const f = fixture('weixin');
    await f.prepare();
    f.sql.exec(change);
    await expect(f.deliverIm(f.result)).rejects.toThrow('授权');
    expect(f.sendText).not.toHaveBeenCalled();
  });
});
