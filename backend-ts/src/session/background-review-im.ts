import { createHash, randomUUID } from 'node:crypto';
import { hasUsableEcpSession } from '../auth/ecp-session.repository.js';
import type { DingtalkBotConfig, FeishuBotConfig } from '../config/app-config.js';
import { clipByCodePoints } from '../common/utf8.js';
import { decryptAesGcm } from '../crypto/aes-gcm.js';
import type { Db } from '../db/db.js';
import { sendDingtalkMarkdown, type DingtalkSendTarget } from '../dingtalk/send.service.js';
import { DingtalkTokenCache } from '../dingtalk/token.js';
import { groupProjectKey, privateProjectKey } from '../dingtalk/workspace.js';
import type { FeishuClientHelper } from '../feishu-client.js';
import { feishuSendTargetOf, type FeishuSendTarget } from '../feishu/media-sender.js';
import type { FeishuMessageService } from '../feishu/message.service.js';
import { splitTextForWeixin, type WeixinSendService } from '../weixin/send.service.js';
import { WEIXIN_PROJECT_KEY } from '../weixin/types.js';
import type { BackgroundReviewDeps, ReviewTarget } from './background-review-runner.js';
import { stripCitationMarkers } from './util/citation-markers.js';
import { errorText } from '../common/errors.js';

export interface ReviewImDeps {
  db: Db;
  cfg: {
    feishu: { bot: Pick<FeishuBotConfig, 'enabled' | 'reply'> };
    dingtalk: Pick<DingtalkBotConfig, 'enabled' | 'appSecretKey' | 'replyMaxLength'>;
    weixin: { bot: { enabled: boolean } };
  };
  getFeishuClient: FeishuClientHelper['getFeishuClient'];
  feishuMessageService: Pick<FeishuMessageService, 'recordP2pMessage'>;
  ecpAuth: { isEnabled(): Promise<boolean> };
  ecpSessionRepo: Parameters<typeof hasUsableEcpSession>[0];
  weixinSend: Pick<WeixinSendService, 'sendText'>;
  fetchImpl?: typeof fetch;
}

type Reply = Parameters<BackgroundReviewDeps['deliverIm']>[0];
type Parent = { userId: number; projectKey: string; taskEpoch: number; phase: string };
type Route =
  | { source: 'feishu'; target: FeishuSendTarget; application: string; principal: string; threadId: string | null }
  | { source: 'dingtalk'; target: DingtalkSendTarget; botId: number; clientId: string; conversationId: string; principal: string }
  | { source: 'weixin'; accountId: string; wxUserId: string };

/** 仅查当前代次、原主体的执行。微信对端/钉钉私聊绑定是可变指针，晚于子任务的变更不能作为授权。 */
async function resolveRoute(tx: Db, t: ReviewTarget, p: Parent, origin: { since: string }): Promise<Route | null> {
  const { sessionId, runtimeUserId: uid, source } = t;
  if (source === 'weixin') {
    if (p.userId !== uid || p.projectKey !== WEIXIN_PROJECT_KEY) return null;
    const rows = await tx.query<{ accountId: string; wxUserId: string }>(`SELECT a.account_id,p.wx_user_id
      FROM weixin_session_peer p JOIN weixin_channel_account a ON a.user_id=? AND a.enabled=1 AND a.deleted=0
      JOIN weixin_channel_context_token c ON c.account_id=a.account_id AND c.wx_user_id=p.wx_user_id
        AND c.deleted=0 AND LENGTH(TRIM(c.token))>0
      WHERE p.session_id=? AND p.updated_at<=? AND a.created_at<=?
        AND NOT EXISTS (SELECT 1 FROM weixin_channel_account other WHERE other.id<>a.id AND other.enabled=1
          AND other.deleted=0 AND (other.account_id=a.account_id OR other.user_id=a.user_id)) LIMIT 2`,
    [uid, sessionId, origin.since, origin.since]);
    const peer = rows[0];
    return rows.length === 1 && peer.accountId?.trim() && peer.wxUserId?.trim() ? { source, ...peer } : null;
  }
  if (source === 'dingtalk') {
    const rows = await tx.query<{
      botId: number; clientId: string; robotCode: string; conversationId: string; chatType: string; userid: string;
    }>(`SELECT c.bot_id,b.client_id,b.robot_code,c.conversation_id,c.chat_type,u.userid FROM dingtalk_chat c
      JOIN dingtalk_bot b ON b.id=c.bot_id AND b.enabled=1 AND b.deleted=0
      JOIN dingtalk_binding u ON u.user_id=? AND u.deleted=0 AND u.created_at<=?
      WHERE c.session_id=? AND c.owner_user_id=? AND (c.chat_type='p2p' OR EXISTS (
        SELECT 1 FROM dingtalk_chat_member m WHERE m.bot_id=c.bot_id AND m.conversation_id=c.conversation_id
          AND m.user_id=u.user_id AND m.userid=u.userid)) LIMIT 2`, [uid, origin.since, sessionId, p.userId]);
    if (rows.length !== 1) return null;
    const { botId, clientId, robotCode, conversationId, chatType, userid } = rows[0];
    if (!clientId?.trim() || !robotCode?.trim() || !conversationId?.trim() || !userid?.trim()) return null;
    let target: DingtalkSendTarget;
    if (chatType === 'p2p' && p.userId === uid && p.projectKey === privateProjectKey(botId, uid)) {
      target = { chatType, robotCode, userId: userid };
    } else if (chatType === 'group' && p.projectKey === groupProjectKey(botId, conversationId)) {
      target = { chatType, robotCode, conversationId };
    } else return null;
    return { source, target, botId, clientId, conversationId, principal: userid };
  }
  if (source !== 'feishu') return null;
  // 话题会话没有群级活跃指针；没有话题映射时必须正向证实是普通群，不能把丢失的锚点降级为群发。
  const rows = await tx.query<{
    appId: string; application: string; chatId: string; chatType: string; unionId: string;
    threadId: string | null; rootMessageId: string | null; threadChat: string | null; threadApp: string | null;
  }>(`SELECT c.app_id,b.app_id AS application,c.chat_id,c.chat_type,u.union_id,
      f.thread_id,f.root_message_id,f.chat_id AS thread_chat,f.app_id AS thread_app FROM feishu_session_channel c
    JOIN feishu_bot b ON b.id=c.app_id AND b.enabled=1 AND b.deleted=0
    JOIN feishu_binding u ON u.user_id=? AND u.deleted=0 AND u.created_at<=?
    LEFT JOIN feishu_thread_session f ON f.session_id=c.session_id
    WHERE c.session_id=? AND (c.chat_type='p2p' OR (EXISTS (
      SELECT 1 FROM feishu_chat_member m WHERE m.app_id=c.app_id AND m.chat_id=c.chat_id AND m.user_id=u.user_id)
      AND (f.id IS NOT NULL OR EXISTS (SELECT 1 FROM feishu_chat g WHERE g.app_id=c.app_id
        AND g.chat_id=c.chat_id AND g.session_id=c.session_id)))) LIMIT 2`, [uid, origin.since, sessionId]);
  if (rows.length !== 1) return null;
  const { appId, application, chatId, chatType, unionId, threadId, rootMessageId, threadChat, threadApp } = rows[0];
  if (!/^[1-9]\d*$/.test(appId) || !application?.trim() || !chatId?.trim() || !unionId?.trim()) return null;
  const target = feishuSendTargetOf(appId, chatId);
  if (chatType === 'p2p') {
    if (p.userId !== uid || p.projectKey !== `feishu-${appId}-private-${uid}` || threadId != null
      || target.receiveIdType === 'chat_id' || target.receiveId !== unionId) return null;
  } else if (chatType === 'group') {
    if (target.receiveIdType !== 'chat_id' || p.projectKey !== `feishu-chat-${appId}-${chatId}`) return null;
    if (threadId != null) {
      if (!threadId.trim() || !rootMessageId?.trim() || threadChat !== chatId || threadApp !== appId) return null;
      target.replyMessageId = rootMessageId;
    }
  } else return null;
  return { source, target, application, principal: unionId, threadId };
}

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function targetHash(t: ReviewTarget, p: Parent, route: Route) {
  return hash(JSON.stringify([t.sessionId, t.runId, p.taskEpoch, p.userId, t.runtimeUserId, route]));
}

const parentQuery = `SELECT s.user_id,s.project_key,s.task_epoch,s.phase FROM session s
  JOIN \`user\` u ON u.id=s.last_runtime_user_id AND u.deleted=0 AND u.status=1
  JOIN \`user\` owner ON owner.id=s.user_id AND owner.deleted=0 AND owner.status=1
  WHERE s.id=? AND s.source=? AND s.last_runtime_user_id=? AND s.deleted=0 AND s.status='ACTIVE'
    AND s.dispatch_paused=0 AND s.subagent_hold_reason IS NULL AND s.phase IN ('IDLE','RUNNING','COMPLETED')`;

/** 只在模型执行前固定原授权。预算拒绝等未生成回复的 run 从未入队，不参与巡检。 */
async function authorize(tx: Db, t: ReviewTarget): Promise<boolean> {
  const { sessionId, runId, runtimeUserId, source } = t;
  const parent = await tx.queryOne<Parent>(`${parentQuery}
    AND s.active_run_id=? AND s.dispatch_lease_until>NOW(3) FOR UPDATE`, [sessionId, source, runtimeUserId, runId]);
  if (!parent) return false;
  const origin = await tx.queryOne<{ since: string }>(`SELECT MIN(e.started_at) AS since FROM subagent_result_event r
    JOIN subagent_execution e ON e.id=r.execution_id AND e.attempt_no=r.attempt_no AND e.parent_session_id=r.parent_session_id
    WHERE r.parent_session_id=? AND r.parent_epoch=? AND r.runtime_user_id=? AND e.runtime_user_id=r.runtime_user_id
      AND ((r.state='PENDING' AND (r.next_retry_at IS NULL OR r.next_retry_at<=NOW(3)))
        OR (r.state='CLAIMED' AND r.claimed_run_id=?))`, [sessionId, parent.taskEpoch, runtimeUserId, runId]);
  if (!origin?.since) return false;
  const route = await resolveRoute(tx, t, parent, origin);
  if (!route) return false;
  const key = targetHash(t, parent, route);
  const row = await tx.queryOne<{ targetHash: string }>(`SELECT target_hash FROM background_review_delivery
    WHERE session_id=? AND run_id=? FOR UPDATE`, [sessionId, runId]);
  if (row) return row.targetHash === key;
  if (parent.phase === 'RUNNING') return false;
  await tx.insert('background_review_delivery', {
    sessionId, runId, runtimeUserId, source, taskEpoch: parent.taskEpoch, originAt: origin.since, targetHash: key,
  });
  return true;
}

async function enqueueIm(tx: Db, reply: Reply): Promise<void> {
  const changed = await tx.execute(`UPDATE background_review_delivery SET status='PENDING', message_id=?,
    content_hash=?, next_attempt_at=NOW(3) WHERE session_id=? AND run_id=? AND source=? AND runtime_user_id=?
      AND status='AUTHORIZED'`, [reply.messageId, hash(reply.text), reply.sessionId, reply.runId, reply.source, reply.runtimeUserId]);
  if (!changed.affectedRows) throw new Error('后台回复未能登记待投递记录');
}

type Delivery = ReviewTarget & {
  id: number; taskEpoch: number; targetHash: string; originAt: string; messageId: number;
  contentHash: string; status: string; nextPart: number; attempts: number;
};

type ReviewIm = Pick<BackgroundReviewDeps, 'authorizeIm' | 'enqueueIm' | 'deliverIm' | 'markDeliverySent'> & {
  retryDeliveries(): Promise<void>;
};

export function createReviewIm(deps: ReviewImDeps): ReviewIm {
  const { db, cfg, fetchImpl } = deps;
  const tokens = new DingtalkTokenCache(fetchImpl);

  async function enabled(t: ReviewTarget) {
    if (!t.runId.trim() || !t.runtimeUserId || !t.sessionId) return false;
    if (t.source === 'feishu') {
      return cfg.feishu.bot.enabled && (!await deps.ecpAuth.isEnabled()
        || await hasUsableEcpSession(deps.ecpSessionRepo, t.runtimeUserId));
    }
    if (t.source === 'dingtalk') return cfg.dingtalk.enabled && !!cfg.dingtalk.appSecretKey;
    return t.source === 'weixin' && cfg.weixin.bot.enabled;
  }

  // 已入队的决定不依赖仍被 CLAIMED 的结果事件。巡检允许原预约已释放，但不能借用别的 run 的执行权。
  async function verify(row: Delivery, recovery: boolean) {
    if (!await enabled(row)) return null;
    const lease = 's.active_run_id=? AND s.dispatch_lease_until>NOW(3)';
    const parent = await db.queryOne<Parent>(`${parentQuery} AND s.task_epoch=? AND s.phase IN ('IDLE','COMPLETED')
      AND (${recovery ? 's.active_run_id IS NULL OR ' : ''}(${lease}))`,
    [row.sessionId, row.source, row.runtimeUserId, row.taskEpoch, row.runId]);
    if (!parent) return null;
    if (!recovery && !await db.queryOne(`SELECT 1 FROM subagent_result_event WHERE parent_session_id=?
      AND parent_epoch=? AND runtime_user_id=? AND state='CLAIMED' AND claimed_run_id=? LIMIT 1`,
    [row.sessionId, row.taskEpoch, row.runtimeUserId, row.runId])) return null;
    const route = await resolveRoute(db, row, parent, { since: row.originAt });
    if (!route || targetHash(row, parent, route) !== row.targetHash) return null;
    const saved = await db.queryOne<{ content: string; metadata: string; detailJson: string }>(`SELECT m.content,m.metadata,a.detail_json
      FROM message m JOIN session_activity a ON a.session_id=m.session_id AND a.type='background_review'
        AND a.target=? AND a.status='SUCCESS' AND a.summary='reply'
      WHERE m.id=? AND m.session_id=? AND m.role='ASSISTANT' AND m.deleted=0`, [row.runId, row.messageId, row.sessionId]);
    if (!saved || JSON.parse(saved.metadata)?.backgroundReviewRunId !== row.runId) return null;
    const decision = JSON.parse(saved.detailJson);
    const text = stripCitationMarkers(saved.content);
    if (decision?.messageId !== row.messageId || decision.runtimeUserId !== row.runtimeUserId
      || !text.trim() || hash(text) !== row.contentHash) return null;
    return { route, text };
  }

  async function send(route: Route, key: string, sessionId: number, text: string): Promise<boolean> {
    if (route.source === 'weixin') return deps.weixinSend.sendText(route.accountId, route.wxUserId, text);
    if (route.source === 'dingtalk') {
      const bot = await db.queryOne<{ clientSecret: string }>(`SELECT client_secret FROM dingtalk_bot
        WHERE id=? AND client_id=? AND robot_code=? AND enabled=1 AND deleted=0`,
      [route.botId, route.clientId, route.target.robotCode]);
      if (!bot) return false;
      const secret = decryptAesGcm(bot.clientSecret, cfg.dingtalk.appSecretKey, '钉钉Bot clientSecret解密失败');
      const sent = await sendDingtalkMarkdown({ token: () => tokens.getAccessToken(route.clientId, secret), fetchImpl },
        route.target, text, cfg.dingtalk.replyMaxLength);
      return sent.ok;
    }
    const { appId, replyMessageId, receiveId, receiveIdType } = route.target;
    const client = await deps.getFeishuClient(Number(appId));
    if (!client) return false;
    const limit = Math.max(100, Math.min(10000, cfg.feishu.bot.reply.maxLength));
    const limited = text.length > limit ? `${clipByCodePoints(text, limit)}…（回复过长已截断）` : text;
    const data = { msg_type: 'text', content: JSON.stringify({ text: limited }), uuid: key.slice(0, 32) };
    // sendFeishuText 遇到失效锚点会降级成群发；此处只允许原话题。
    const response = replyMessageId
      ? await client.im.v1.message.reply({ path: { message_id: replyMessageId }, data })
      : await client.im.v1.message.create({ params: { receive_id_type: receiveIdType }, data: { ...data, receive_id: receiveId } });
    const id = response.data?.message_id;
    if (response.code !== 0 || !id) return false;
    if (receiveIdType !== 'chat_id') {
      await deps.feishuMessageService.recordP2pMessage(appId, id, sessionId, 'OUT').catch(() => {});
    }
    return true;
  }

  // 首发和巡检共用一条投递路径。原子抢占到期记录，进程退出后可接管；旧持有者不能写回或发送后续分片。
  async function deliver(row: Delivery, immediate: boolean) {
    const token = randomUUID();
    const due = immediate ? "(status='PENDING' OR next_attempt_at<=NOW(3))" : 'next_attempt_at<=NOW(3)';
    const claimed = await db.execute(`UPDATE background_review_delivery SET status='SENDING',claim_token=?,
      attempts=attempts+1,next_attempt_at=TIMESTAMPADD(SECOND, ?, NOW(3))
      WHERE id=? AND attempts=? AND status IN ('PENDING','SENDING') AND ${due}`, [token, 180, row.id, row.attempts]);
    if (!claimed.affectedRows) return;
    try {
      let next = row.nextPart;
      let retry = false;
      for (;;) {
        const checked = await verify(row, !immediate);
        if (!checked) throw new Error(retry ? '后台回复投递失败' : '后台回复未获原目标授权');
        const { route, text } = checked;
        const parts = route.source === 'weixin' ? splitTextForWeixin(text) : [text];
        if (!parts[next]) throw new Error('后台回复分片无效');
        const owned = await db.queryOne(`SELECT id FROM background_review_delivery
          WHERE id=? AND claim_token=? AND next_attempt_at>NOW(3)`, [row.id, token]);
        if (!owned) return;
        let ok = false;
        try {
          ok = await send(route, row.targetHash, row.sessionId, parts[next]);
        } catch {
          if (route.source !== 'feishu') throw new Error('后台回复投递失败');
        }
        if (!ok) {
          if (retry || !immediate) throw new Error('后台回复投递失败');
          retry = true;
          continue;
        }
        next++;
        if (next === parts.length) {
          await db.execute(`UPDATE background_review_delivery SET status='SENT',next_part=?,claim_token=NULL,
            next_attempt_at=NULL WHERE id=? AND claim_token=?`, [next, row.id, token]);
          return;
        }
        const progress = await db.execute(`UPDATE background_review_delivery SET next_part=?,
          next_attempt_at=TIMESTAMPADD(SECOND, ?, NOW(3)) WHERE id=? AND claim_token=?`, [next, 180, row.id, token]);
        if (!progress.affectedRows) return;
        retry = false;
      }
    } catch (error) {
      // 通道故障或授权暂不可用均保留原记录。代次、账号、目标不匹配时复验永远不放行。
      const delay = Math.min(3600, 5 * 2 ** Math.min(row.attempts, 10));
      await db.execute(`UPDATE background_review_delivery SET status='PENDING',claim_token=NULL,
        next_attempt_at=TIMESTAMPADD(SECOND, ?, NOW(3)) WHERE id=? AND claim_token=?`, [delay, row.id, token]);
      throw error;
    }
  }

  return {
    enqueueIm,
    async authorizeIm(target) {
      try { return await enabled(target) && await db.transaction(tx => authorize(tx, target)); }
      catch { return false; }
    },
    async deliverIm(reply) {
      const row = await db.queryOne<Delivery>(`SELECT * FROM background_review_delivery WHERE session_id=? AND run_id=?`,
        [reply.sessionId, reply.runId]);
      if (!row || row.runtimeUserId !== reply.runtimeUserId || row.source !== reply.source
        || row.messageId !== reply.messageId || row.contentHash !== hash(reply.text)
        || (row.status === 'SENT' && !await verify(row, false))) throw new Error('后台回复未获原目标授权');
      if (row.status !== 'SENT') await deliver(row, true);
    },
    async retryDeliveries() {
      const due = await db.query<Delivery>(`SELECT * FROM background_review_delivery WHERE next_attempt_at<=NOW(3)
        AND status IN ('PENDING','SENDING') ORDER BY next_attempt_at,id LIMIT 32`);
      for (const row of due) {
        try { await deliver(row, false); }
        catch { console.warn(`后台回复补投未完成, deliveryId=${row.id}`); }
      }
    },
    // 进度卡已呈现最终结果：待投递记录收敛为 SENT，retryDeliveries 不再扫到（评审 P0-2）。
    // 只收敛归属同一 runId + 消息 id 的行；条件不满足（消息已换行等）保留原状态走文本兜底。
    async markDeliverySent(reply) {
      await db.execute(
        `UPDATE background_review_delivery SET status='SENT', claim_token=NULL, next_attempt_at=NULL
         WHERE session_id=? AND run_id=? AND message_id=? AND status IN ('PENDING','SENDING')`,
        [reply.sessionId, reply.runId, reply.messageId],
      ).catch((error) => console.warn(`后台回复投递记录收敛失败, session=${reply.sessionId} run=${reply.runId}: ${errorText(error)}`));
    },
  };
}
