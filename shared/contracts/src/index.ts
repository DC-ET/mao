// @mao/contracts — 前后端共享的类型契约入口
//
// 约定：
// 1. 仅导出纯类型（interface / type / enum），禁止放入运行时逻辑（函数、类实例、常量值除外）。
// 2. 数据实体（数据库行）、Repository/Service 接口、前端 UI 视图模型均不在此列。
// 3. 后端通过 `export type { X } from '@mao/contracts'` 从自身 types.ts re-export，保持原有 import 路径不变。
// 4. 前端通过 `import type { X } from '@mao/contracts'` 消费，避免重复定义。
//
// 注意：后端采用 Node16 moduleResolution 且本包未标记 "type": "module"，
// 内部 re-export 使用无扩展名相对路径即可（TypeScript 类型检查阶段可解析）。

export type { SsoExchangeVO } from './sso';
export type { Result } from './result';
export type { PageResult } from './pagination';
export type { NotificationChannel, TaskNotificationPreference, NotificationEventPreference } from './notification';
export type { CommandVisibility, QuickCommandItem, QuickCommandsVO } from './command';
export type { LlmCallScene } from './usage';
export type { UsageRange, UsageDateRange, UsageWindow, TrendGranularity, LlmCallSummaryRow, LlmCallModelAggRow, LlmCallSceneAggRow, LlmCallAgentAggRow, LlmCallTrendRow, MyUsageSummary, MyUsageTrends } from './usage';
export type { SignalCompareMode, SignalWatcherStatus, SignalTriggerMode, SignalBusyMode, SignalWatcherWarning, SignalWhenChangeInput, SignalCheckDetailInput, SignalProbeType } from './signal';
export { SIGNAL_SNIPPET_MAX_CHARS, truncateSignalSnippet, formatSignalChangeValue, formatSignalCheckDetail, SIGNAL_AUTO_PAUSE_THRESHOLD_MIN, SIGNAL_AUTO_PAUSE_THRESHOLD_MAX } from './signal';
export type { StrippedSnippet, DiffInlineSegment, DiffLine, CollapsedDiffEntry, SignalDiffResult } from './signal-diff';
export { stripSignalTruncation, tryPrettySignalJson, computeInlineDiffPair, collapseDiffLines, computeSignalDiff } from './signal-diff';
export type { StorageMode, UploadTicketVO } from './storage';
export type { PageReadToolName, PageWriteToolName } from './page';
export type { MemoryScope, MemoryStatus, MemorySource, MemoryRule, CreateMemoryRuleRequest, UpdateMemoryRuleRequest } from './memory';
export type { ApprovalRuleType, ApprovalRuleScope, ApprovalHint } from './approval-rule';
export type { FeedbackReason, FeedbackSource, FeedbackStatus } from './feedback';
export type { AgentReportCategory, AgentReportSeverity, AgentReportStatus } from './agent-report';
export type { ContainerEntrySummary, ContainerAdminRow, ContainerRecycleStatus, ContainerRecycleResult } from './container';
export type { ToolVO, ToolApprovalMarkMode } from './tool';
export { TOOL_APPROVAL_MARK_MODES, isToolApprovalMarkMode } from './tool';
export type { UserInfoVO, LoginVO } from './user';
export type {
  LocalDeviceClientType,
  OnlineClientType,
  MyLocalDeviceVo,
  MyOnlineClientVo,
  MyDevicesVo,
  DeviceLocalWorkspaceVo,
} from './device';
export type { ModelVO, ModelPageResult, ModelListFilter, ClientImpersonation, ApiProtocol, EffortValue, ModelAuthType, FeaturedModelOption, FeaturedModelAvailability, RemoteModelItem, RemoteModelListResult } from './model';
export type { UserAgentModelItemVO, UserAgentModelListVO } from './user-agent-model';
export type { ExperienceVO, SuggestedQuestionVO, AgentVO, AgentAvatarUploadVO, AgentFeaturedTool } from './agent';
export type { WeixinPreferenceVO, TaskPanelPreferenceState } from './preference';
export type { OnboardingState, ReadinessVO, OnboardingCompleteInput } from './readiness';
export type { BrowserReplayStorage, ReplayFrameMeta, ReplayManifest, ReplaySummary, ReplayTimeline, BrowserReplayListItem, BrowserReplayListResult } from './browser-replay';
export type { BudgetScope, BudgetLimitType, BudgetAction, BudgetStatus, MyBudgetItemVO, MyBudgetsVO } from './budget';
export type { AuditLog, AuditListFilter } from './audit';
export type {
  MessageSearchGroup,
  MessageSearchHit,
  MessageSearchResult,
  SessionSearchLimits,
  SessionFilterMatch,
  SessionSource,
  SessionDispatchSnapshot,
  MessageTriggerSourceType,
  SubagentResultTriggerItem,
  SubagentResultWakeupTrigger,
  MessageTriggerSource,
} from './session';
export type { OnlineDeviceConnection, OnlineDeviceDeviceInfo, OnlineDevicesVo, HostCpuSnapshot, HostMemorySnapshot, HostDiskSnapshot, HostDiskIoSnapshot, HostProcessSnapshot, HostContainerSnapshot, HostDockerDiskSnapshot, HostStatusVo, HostTrendSample } from './statistics';
export type { WorkspaceKind, WorkspaceChannel, WorkspaceChatType } from './workspace';
export type {
  SharedWorkspaceRole,
  SharedWorkspaceVO,
  SharedWorkspaceMemberVO,
  SharedWorkspaceMemberCandidateVO,
  SessionActorVO,
} from './shared-workspace';
export type { DeliveryWorkspaceRef, DeliverySendFileRef, DeliveryRef } from './delivery';
export type {
  WsClientType,
  WsAuthFrame,
  WsAuthRefreshFrame,
  WsAuthRefreshedFrame,
  WsPingFrame,
  WsSubscribeFrame,
  WsUnsubscribeFrame,
  WsShellEnvRequestFrame,
  WsShellEnvResultData,
  WsSendMessageData,
  WsSendMessageFrame,
  WsCancelFrame,
  WsToolApprovalFrame,
  WsAskUserQuestionsResultFrame,
  PageToolName,
  PageToolErrorCode,
  WsPageToolRequestData,
  WsPageToolRequestFrame,
  WsPageToolResultData,
  WsPageToolError,
  WsPageToolResultFrame,
  WsPageToolCancelData,
  WsEmbedOutboundFrame,
  WsConnectedData,
  WsTaskPhase,
  WsSessionStatusData,
  WsSessionSnapshotData,
  WsSessionTitleUpdatedData,
  WsAskUserQuestionOption,
  WsAskUserQuestionItem,
  WsAskUserQuestionAnswer,
  WsAskUserQuestionsData,
  WsAskUserQuestionsCancelledData,
  WsLlmWaitingData,
  WsLlmRetryData,
  WsErrorData,
  WsServerEvent,
  WsSessionDispatchUpdatedEvent,
  EmbedSessionVO,
  EmbedCreateSessionRequest,
  EmbedSessionPage,
  EmbedMessageVO,
  BrowserLiveStopReason,
  BrowserLiveStartedData,
  BrowserFrameData,
  BrowserFrameMetaEventData,
  BrowserFrameBinary,
  BrowserLiveStoppedData,
  BrowserFrameMeta,
  BrowserInputEvent,
  BrowserTouchPoint,
  BrowserInputBatch,
  BrowserQualityLevel,
  BrowserFpsLevel,
  BrowserQualityControl,
  WsRunnerAuthFrame,
  WsRunnerEventFrame,
  WsRunnerStopFrame,
  WsBrowserLiveStopFrame,
  WsBrowserLiveInputFrame,
  WsBrowserLiveAbsentFrame,
  WsRunnerInputFrame,
  WsBrowserLiveQualityFrame,
  WsRunnerQualityFrame,
} from './ws';
// 直播二进制帧编解码（方案 2026-11-28 §5）：contracts 首批运行时导出——纯函数、无 DOM 依赖
export { BROWSER_FRAME_BINARY_HEADER_SIZE, encodeBrowserFrameBinary, decodeBrowserFrameBinary } from './ws';
export type { SkillDepsKind, SkillDepsPhase, SkillDepsItem, SkillDepsStatusMap } from './skill-deps';
export type { TerminalHostAvailability } from './terminal';
export { TERMINAL_HOST_AVAILABILITIES } from './terminal';
export type { SessionShellEnv } from './shell-env';
