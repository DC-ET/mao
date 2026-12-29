/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Db } from './db/db.js';
import type { AppConfig } from './config/app-config.js';
import type { AppContext } from './create-app.js';
import type { FastifyInstance } from 'fastify';

import { ScheduledTaskScheduler } from './schedule/scheduled-task.service.js';
import { readActiveBackendPort, readDeployLock } from './harness/core/deploy-lock.js';
import { WebhookDeliveryScheduler, DeliverySchedulerDbStore } from './notification/task/delivery.scheduler.js';
import { createSessionDetailUrlResolver } from './feishu/progress-card.js';
import { OutboundDeliveryScheduler } from './openapi/outbound-delivery.scheduler.js';
import { ScheduledTaskRunCleanupScheduler } from './schedule/run-cleanup.js';
import { EcpRenewScheduler } from './auth/ecp-renew.scheduler.js';
import { RuntimeCleanupScheduler } from './harness/runtime/runtime-cleanup-scheduler.js';
import { SubagentExecutionRecoveryService } from './harness/delegate/subagent-execution-recovery.service.js';
import { SubagentRecoveryCoordinator } from './harness/delegate/subagent-recovery-coordinator.js';
import { CrashRecoveryRunner } from './harness/core/crash-recovery-runner.js';
import { FeishuCardProgressListener } from './feishu/card-progress-listener.js';
import { DeployDrainWatcher } from './harness/core/deploy-drain-watcher.js';
import { createShutdownHandler } from './app-shutdown.js';
import { errorText } from './common/errors.js';

export interface LifecycleDeps {
  app: FastifyInstance;
  db: Db;
  cfg: AppConfig;
  ctx: AppContext;
  [key: string]: any;
}

export interface LifecycleResult {
  closeApp: () => Promise<void>;
}

export function assembleLifecycle(deps: LifecycleDeps): LifecycleResult {
  const d = deps as any;
  const { app, db, cfg, ctx } = d;

  const scheduler = new ScheduledTaskScheduler(d.scheduledStore, d.scheduledService, () => {
    const active = readActiveBackendPort(cfg.app.harness.runtimeDir);
    if (active != null) return active === cfg.server.port;
    const lock = readDeployLock(cfg.app.harness.runtimeDir);
    if (lock != null && lock.oldPort === cfg.server.port) return false;
    return true;
  });
  scheduler.start();
  const deliveryScheduler = new WebhookDeliveryScheduler(
    new DeliverySchedulerDbStore(db),
    () => d.settingService.getNotificationTuningConfig(),
    d.notifCipher,
    d.senderRegistry,
  );
  const sessionDetailUrl = createSessionDetailUrlResolver({
    getSiteBaseUrl: () => d.settingService.getSiteBaseUrl(),
  });
  // 用户消息在 deliveryService.prepare 落行时快照（user_message_snapshot），不再提供
  // latestUserMessage 实时查询：发送时查「最新一条」会读到终态后 autoConsumeQueue
  // 刚落库的队列下一条，通知里展示成待处理消息而非本轮触发消息。
  deliveryScheduler.setContextProvider({
    sessionDetailUrl: async (sessionId: number) => (await sessionDetailUrl(sessionId)) ?? null,
    getSiteBaseUrl: () => d.settingService.getSiteBaseUrl(),
  });
  deliveryScheduler.start();
  const outboundDeliveryScheduler = new OutboundDeliveryScheduler({
    deliveryRepo: d.outboundDeliveryRepo,
    subscriptionRepo: d.outboundSubscriptionRepo,
    cipher: d.notifCipher,
    // 共享单实例（create-app 构造）：订阅测试投递与调度器真实投递同用
    sender: d.genericWebhookSender,
    auditRecorder: {
      recordDeliveryFailed: async (input: any) => {
        let userId: number | null = null;
        if (input.subscriptionId != null) {
          const subscription = await d.outboundSubscriptionRepo.findById(input.subscriptionId).catch(() => null);
          userId = subscription?.userId ?? null;
        }
        await d.auditService.record({
          action: 'EXECUTE',
          objectType: 'outbound.subscription',
          objectId: input.subscriptionId == null ? null : String(input.subscriptionId),
          userId,
          username: null,
          method: 'POST',
          path: `/v1/open/subscriptions/${input.subscriptionId}/deliveries`,
          ip: null,
          status: 502,
          success: 0,
          errorMessage: `出站投递终态失败 event=${input.event} url=${input.targetUrl} error=${input.error ?? ''}`,
        }).catch(() => undefined);
      },
    },
    execute: (fn: any) => d.agentExecutor.submit(fn),
  });
  outboundDeliveryScheduler.start();
  const scheduledRunCleanup = new ScheduledTaskRunCleanupScheduler(d.scheduledStore);
  scheduledRunCleanup.start();
  d.callLogService.start();
  d.callLogCleanup.start();
  const ecpRenewScheduler = new EcpRenewScheduler(
    d.ecpSessionRepo,
    () => d.settingService.getEcpConfig(),
    undefined,
    (token: string) => d.ecpSessionRepo.encryptToken(token),
    {
      // 续期会吊销旧票：必须同步清掉 LLM 凭证缓存，否则 renew 后的 TTL 窗口内仍会用死票发请求。
      onSessionRotated: (userId: number) => d.ecpTokenProvider?.invalidate(userId),
    },
  );
  ecpRenewScheduler.start();
  d.weixinMonitor.start();
  d.feishuMonitor.start();
  d.dingtalk.start();
  // 待绑定消息：只救「补投中断」，不再重启时给未绑定用户重发绑定卡。
  const feishuPendingRecovery = d.feishuPendingRecovery;
  if (feishuPendingRecovery != null) {
    feishuPendingRecovery.startPeriodic();
    void feishuPendingRecovery.runOnce()
      .then((stats: { replayed: number; completed: number; released: number; expired: number; deleted: number; failed: number }) => {
        if (stats.replayed + stats.completed + stats.released + stats.expired + stats.deleted + stats.failed > 0) {
          console.info(`飞书待绑定消息恢复: replayed=${stats.replayed} completed=${stats.completed} released=${stats.released} expired=${stats.expired} deleted=${stats.deleted} failed=${stats.failed}`);
        }
      })
      .catch((error: unknown) => console.error('恢复飞书待绑定消息失败', error));
  }
  void Promise.resolve(d.dingtalk?.recoverPendingBindings?.())
    .catch((error: unknown) => console.error('恢复钉钉待绑定消息失败', error));
  // 触发进度卡恢复扫描（方案 2026-12-19 §9.1）：启动 + 周期。只补可见状态，不重跑模型。
  if (d.channelRunProgress != null) {
    d.channelRunProgress.startRecovery();
  }
  d.shellManager.startCleanup();
  d.terminalManager.startCleanup();
  // 中继终端与云端终端同参回收（技术方案 2026-11-18 D8）；生命周期 deps 是宽 any，缺省时跳过
  d.localTerminalRelay?.startCleanup();
  const runtimeCleanup = new RuntimeCleanupScheduler(
    cfg.app.harness.runtimeDir,
    cfg.app.harness.cleanup,
    // 跨通道忙判定（审计 2026-11-28 问题 41）：IM 通道（飞书/钉钉/微信）触发的执行同样
    // 会驱动浏览器直播录制，hasExecutionClaim 只覆盖 WS 在途执行——按它判定时，IM 执行
    // 窗口内目录 mtime 老于 TTL 的录制场会被清理任务误删。handler 已公开
    // hasCrossChannelBusy（WS + IM busy 并集），正是「定时任务 busy 判定」设计的口径
    (_userId: number, sessionId: number) => d.wsHandler.hasCrossChannelBusy(sessionId),
    cfg.app.harness.skillViewsDir,
    // 清理时效后台化（V202）：每轮现读 system_setting，后台改值下一轮即生效
    async () => ({
      shellOutputMaxAgeDays: await d.settingService.getShellOutputMaxAgeDays(),
    }),
  );
  runtimeCleanup.start();
  const subagentExecutionRecovery = new SubagentExecutionRecoveryService(
    d.subagentMapper, d.sessionMap, d.sessionSvc, d.compactionSvc, d.definitionRegistry,
    (childSession: any, definition: any) => d.backgroundSubagentManager.buildSubContext(childSession, definition),
    d.agentLoop, d.visibility, d.localToolSessions,
  );
  const subagentCoordinator = new SubagentRecoveryCoordinator(
    d.subagentMapper, subagentExecutionRecovery, d.subagentResultDelivery,
    d.sessionMap, d.sessionSvc, d.compactionSvc, d.agentExecutor,
  );
  const crash = new CrashRecoveryRunner(
    d.sessionMap, d.sessionSvc, d.taskTerminal, d.harness, d.agentLoop, d.wsRegistry,
    d.activityService as never, d.activityHeartbeat, d.todoMapper, d.modelRepo as never,
    cfg.app.harness.runtimeDir,
    d.agentExecutor,
    async (sessionId: number, userId: number, phase: string) => {
      await d.scheduledService.reconcileRunsForSession(sessionId, phase).catch((error: unknown) => {
        console.warn(`定时任务运行记录在崩溃恢复后收敛失败, sessionId=${sessionId}: ${errorText(error)}`);
      });
      if (phase !== 'FAILED') {
        void d.wsHandler.autoConsumeQueue(sessionId, userId);
        await d.feishuProgressCardRepo.deleteBySessionId(sessionId).catch((error: unknown) => {
          console.warn(`清理飞书进度卡片映射失败, sessionId=${sessionId}: ${errorText(error)}`);
        });
        await d.feishuInboundHandler.drainNextIfPending(sessionId).catch((error: unknown) => {
          console.error(`飞书崩溃恢复后队列接力消费失败, sessionId=${sessionId}`, error);
        });
        await d.dingtalk.onCrashFinished(sessionId, phase).catch((error: unknown) => {
          console.error(`钉钉崩溃恢复后队列接力消费失败, sessionId=${sessionId}`, error);
        });
      }
    },
    subagentCoordinator,
    async (sessionId: number) => {
      const dingtalkRecovered = await d.dingtalk.recoverProgress(sessionId);
      if (dingtalkRecovered != null) return new FeishuCardProgressListener(dingtalkRecovered.progress, dingtalkRecovered.roundOffset, cfg.feishu.bot.cardToolTickMs);
      const recovered = await d.createFeishuRecoveryProgress(sessionId);
      return recovered == null ? null : new FeishuCardProgressListener(recovered.progress, recovered.roundOffset, cfg.feishu.bot.cardToolTickMs);
    },
    (sessionId: number) => d.agentLoop.getCancelFlag(sessionId) != null,
    cfg.server.port,
    d.localToolSessions,
    async (sessionId: number, runId: string, outcome: 'COMPLETED' | 'FAILED' | 'CANCELLED') => {
      // 崩溃恢复已提交终态后，代际安全地释放旧实例遗留的 dispatch 租约（技术方案 2026-12-29 D4）：
      // 复用协调器 CAS 释放，runId 不匹配（已被 sweep 清/易主新执行）时 finish 内部 0 行返回；
      // 成功后 finish 自身经 hooks.notify → broadcastDispatch 推 IDLE，无需在此手动发 WS。
      await d.dispatch?.finish(sessionId, runId, outcome);
    },
  );
  // 失败会话批量恢复：服务在 create-app 构造并注入路由，
  // 此处把崩溃恢复内核接给它——批量恢复与崩溃恢复共用同一续跑流程与并发防护。
  d.failedSessionRecovery?.attachKernel(crash);
  void crash.run().catch((e: unknown) => console.error('Crash recovery failed', e)).then(async () => {
    await d.dingtalk.hydrate().catch((error: unknown) => console.error('钉钉入站队列启动恢复失败', error));
    const sessionIds = await d.feishuTaskQueue.hydrate();
    for (const sessionId of sessionIds) {
      await d.feishuInboundHandler.drainNextIfPending(sessionId).catch((error: unknown) => {
        console.error(`飞书队列启动恢复消费失败, sessionId=${sessionId}`, error);
      });
    }
  }).catch((error: unknown) => console.error('飞书入站队列启动恢复失败', error))
    .finally(() => {
      // shutdown 可能早于恢复链完成；关闭后禁止重新拉起 timer。
      if (ctx.closing == null) {
        d.browserReplayLifecycleService?.start?.();
        d.dispatch?.start();
      }
    });

  crash.startPeriodicSweep();

  const drainWatcher = new DeployDrainWatcher({
    runtimeDir: cfg.app.harness.runtimeDir,
    selfPort: cfg.server.port,
    startedAtSec: Math.floor((Date.now() - process.uptime() * 1000) / 1000),
    shutdown: () => closeApp(),
  });

  const closeApp = createShutdownHandler({
    app, db, cfg, ctx,
    crash, drainWatcher,
    weixinMonitor: d.weixinMonitor, feishuMonitor: d.feishuMonitor, dingtalk: d.dingtalk,
    weixinInboundHandler: d.weixinInboundHandler, feishuInboundProcessor: d.feishuInboundProcessor,
    scheduler, deliveryScheduler, callLogService: d.callLogService, callLogCleanup: d.callLogCleanup,
    watcherScheduler: d.watcherScheduler, signalCheckCleanup: d.signalCheckCleanup, ecpRenewScheduler,
    shellManager: d.shellManager, terminalManager: d.terminalManager,
    localTerminalRelay: d.localTerminalRelay, terminalHostHandler: d.terminalHostHandlerRef,
    ptyChannelHubs: d.ptyChannelHubs, ptyHubGeneration: d.ptyHubGeneration,
    containerRegistry: d.containerRegistry, channelServer: d.channelServer, runtimeCleanup,
    browserReplayLifecycleService: d.browserReplayLifecycleService,
    activityHeartbeat: d.activityHeartbeat, wsRegistry: d.wsRegistry,
    agentLoop: d.agentLoop, wsHandler: d.wsHandler, sessionService: d.sessionService,
  });
  drainWatcher.start();

  return { closeApp };
}
