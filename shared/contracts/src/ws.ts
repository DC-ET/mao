/**
 * Mao WS 流协议类型（@mao/contracts 的 ws.ts 模块）。
 *
 * 消费方：desktop/src/composables/useStreamWS.ts、sdk/embed。
 * 本模块零运行时，仅类型。帧结构以 backend-ts/src/session/ws/streaming-ws-handler.ts 为权威，
 * 修改任何类型前先确认 desktop 与 sdk/embed 两端的序列化行为一致。
 */

import type { SessionDispatchSnapshot } from './session';
import type { PageToolName } from './page';
import type { SessionShellEnv } from './shell-env';

/** 客户端类型：服务端 normalizeClient 归一化后的取值 */
export type WsClientType = 'electron' | 'android' | 'cli' | 'browser' | 'embed';

/** ─────────────────── 客户端 → 服务端 帧 ─────────────────── */

/** 连接后首帧，必须是新连接的第一条消息 */
export interface WsAuthFrame {
  type: 'auth';
  token: string;
  client: WsClientType;
  /**
   * 客户端自报版本（管理后台在线设备页展示）。
   * 桌面是已安装的壳版本，安卓是 APK versionName，浏览器是当前页面构建版本，
   * CLI 是 mao-agent 包版本，页面嵌入是 SDK 版本。缺省表示旧客户端未上报。
   */
  clientVersion?: string;
  /**
   * 写/操作类页面能力声明；缺省 false（新 SDK 显式发送，旧版 SDK 不发送该字段按 true 兼容）。
   * 只约束写/操作类 page_* 工具（见 contracts/page.ts）；读类工具不受此开关控制，始终提供。
   */
  pageEnabled?: boolean;
  /**
   * 设备身份（Electron 与 mao-agent 自报；管理后台在线设备页展示）。
   * 浏览器 / 安卓 / 嵌入不发送。defaultWorkspace / shell / osVersion 为可选扩展
   * （技术方案 2026-12-23）：缺省或非法只让对应字段落空，不丢弃整段设备身份。
   */
  device?: {
    id: string;
    name: string;
    platform: string;
    defaultWorkspace?: string;
    shell?: string;
    osVersion?: string;
  };
  /** 客户端能力名集合（技术方案 2026-11-18 D2）：如 ['file_op']；缺省 = 旧客户端未声明。 */
  capabilities?: string[];
  /**
   * 直播观看意图能力（按需推流方案 2026-11-28 §4.1）：显式 true 后端才接受 browser_live_watch
   * 声明并按观看记账过滤帧下发；缺省 = 旧客户端 = 恒视为观看（混连保守正确，绝不掐死旧端）。
   */
  watchIntent?: boolean;
}

export interface WsAuthRefreshFrame {
  type: 'auth_refresh';
  requestId: string;
  token: string;
}

/** Top-level fields, not a business-event data envelope. Epoch milliseconds. */
export interface WsAuthRefreshedFrame {
  type: 'auth_refreshed';
  requestId: string;
  expiresAt: number;
}

export interface WsPingFrame {
  type: 'ping';
}

export interface WsSubscribeFrame {
  type: 'subscribe';
  sessionId: number;
}

export interface WsUnsubscribeFrame {
  type: 'unsubscribe';
  sessionId: number;
}

/**
 * 按需拉取会话 shell 环境包（技术方案 2026-12-04）：
 * 桌面内嵌终端没有工具调用可搭载，开终端前主动要一次；服务端回 `shell_env_result`。
 * `tool_execute` 帧的 `env` 字段与这里同源同形状（`SessionShellEnv`）。
 */
export interface WsShellEnvRequestFrame {
  type: 'shell_env_request';
  requestId: string;
  sessionId: number;
}

/** 服务端 → 发起连接：env 与 tool_execute 帧同形状；构建失败时只有 error。 */
export interface WsShellEnvResultData {
  requestId: string;
  env?: SessionShellEnv;
  error?: string;
}

export interface WsSendMessageData {
  content: string;
  eventId: string;
  images?: string[];
  modelId?: number;
  /** LOCAL 模式：客户端本地技能报告（embed 不使用，类型保留对齐） */
  localSkills?: Array<{ name: string; description: string; folderName: string }>;
  agentsMdContent?: string;
}

export interface WsSendMessageFrame {
  type: 'send_message';
  sessionId: number;
  data: WsSendMessageData;
}

export interface WsCancelFrame {
  type: 'cancel';
  sessionId: number;
  /** 主执行空闲时停止后台任务及后续唤醒。 */
  stopTask?: boolean;
}

export interface WsToolApprovalFrame {
  type: 'tool_approval';
  sessionId: number;
  requestId: string;
  approved: boolean;
}

export interface WsAskUserQuestionsResultFrame {
  type: 'ask_user_questions_result';
  sessionId: number;
  data: { requestId: string; answers: WsAskUserQuestionAnswer[] };
}

/** 页面工具名：后端 Agent 可请求、SDK 在浏览器本地执行的受控能力。 */
/** 页面工具全集：与读/写分类同源（contracts/page.ts 组合生成，OD-32 去三份手抄）。 */
export type { PageToolName };

/** 页面工具错误码：SDK 回传、后端工具原样透传给模型。 */
export type PageToolErrorCode =
  | 'authorization_required'
  | 'authorization_denied'
  | 'snapshot_expired'
  | 'element_not_available'
  | 'element_changed'
  | 'element_disabled'
  | 'element_readonly'
  | 'element_not_fillable'
  | 'element_not_selectable'
  | 'element_not_checkable'
  | 'value_not_applied'
  | 'not_focusable'
  | 'scroll_failed'
  | 'option_not_found'
  | 'option_disabled'
  | 'unsupported_action'
  | 'unsupported_target'
  | 'cross_origin_frame'
  | 'closed_shadow_root'
  | 'navigation_detected'
  | 'task_cancelled'
  | 'page_operation_disabled'
  | 'screenshot_failed'
  | 'screenshot_too_large'
  | 'invalid_arguments'
  | 'internal_error';

/** 服务端 → SDK：页面工具请求（只发往绑定的那个 embed 连接）。 */
export interface WsPageToolRequestData {
  requestId: string;
  tool: PageToolName;
  arguments: Record<string, unknown>;
}

export interface WsPageToolRequestFrame {
  type: 'page_tool_request';
  sessionId: number;
  data: WsPageToolRequestData;
}

/** SDK → 服务端：页面工具执行结果。 */
export interface WsPageToolError {
  code: PageToolErrorCode | string;
  message: string;
  elementId?: string;
}

export interface WsPageToolResultData {
  success: boolean;
  result?: unknown;
  error?: WsPageToolError;
  snapshotId?: string;
  pageVersion?: string;
}

export interface WsPageToolResultFrame {
  type: 'page_tool_result';
  sessionId: number;
  requestId: string;
  data: WsPageToolResultData;
}

/**
 * 服务端 → SDK：该会话的页面执行端已切换到其他连接（或页面任务被取消），
 * SDK 应立即中止在途页面动作/批量并拒绝等待中的确认，避免与接管方重复执行 DOM 动作。
 */
export interface WsPageToolCancelData {
  reason?: string;
}

export type WsEmbedOutboundFrame =
  | WsAuthFrame
  | WsAuthRefreshFrame
  | WsPingFrame
  | WsSubscribeFrame
  | WsUnsubscribeFrame
  | WsSendMessageFrame
  | WsCancelFrame
  | WsToolApprovalFrame
  | WsAskUserQuestionsResultFrame
  | WsPageToolResultFrame;


export interface WsConnectedData {
  userId: number;
  /** 能力协商（技术方案 2026-11-06 §4.1）：审批等回声放行。旧后端缺省 → 客户端立即本地放行。 */
  approvalRelay?: boolean;
}

/**
 * 后端 → runner（sidecar）的 runner_auth 握手回执（按需推流方案 §4.2）。
 * binaryFrames/watchGate 是老 sidecar 的兼容面（它们据此选择 binary/JSON 形态与槽模式）；
 * 新 sidecar 不再读取、恒走二进制 + 槽模式，回执仅为老 sidecar 保留，勿删。
 */
export interface WsRunnerConnectedData {
  runner: true;
  /** 后端可收二进制帧（方案 2026-11-28 §6.1.3）：老 sidecar 为 true 才启用 meta+binary 发送。 */
  /** @deprecated 老 sidecar 兼容面；新 sidecar 恒走二进制。计划随老 sidecar 下线移除（≥0.1.x）。 */
  binaryFrames?: true;
  /**
   * 观看槽模式（按需推流方案 §4.2）：老 sidecar 为 true 时连接后默认不持 consumer 槽，
   * 等 browser_live_suspend 驱动；缺省（旧后端回执无字段）= 恒持有观看槽（今天行为）。
   */
  /** @deprecated 老 sidecar 兼容面；新 sidecar 不读此字段。计划随老 sidecar 下线移除（≥0.1.x）。 */
  watchGate?: true;
}

export type WsTaskPhase =
  | 'IDLE'
  | 'RUNNING'
  | 'RESUMING'
  | 'WAITING_APPROVAL'
  | 'CANCELLING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export interface WsSessionStatusData {
  phase: WsTaskPhase;
  executionId?: string;
  unread?: boolean;
  startedAt?: string;
}

export interface WsSessionSnapshotData {
  phase: WsTaskPhase;
  executionId?: string;
}

export interface WsSessionTitleUpdatedData {
  title: string;
  sessionType?: string;
  parentSessionId?: number | null;
}

export interface WsAskUserQuestionOption {
  label: string;
  description?: string;
}

export interface WsAskUserQuestionItem {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: WsAskUserQuestionOption[];
}

/**
 * 追问回答项：形状必须与 ask_user_questions 工具的 outputSchema 一致
 * （backend-ts/src/harness/tool/impl/ask-user-questions-tool.ts getOutputSchema），
 * 否则 LLM 拿不到问题与答案的对应关系。desktop / embed / mao-agent 三端共用。
 */
export interface WsAskUserQuestionAnswer {
  question: string;
  selectedLabels: string[];
  customInput?: string | null;
}

export interface WsAskUserQuestionsData {
  requestId: string;
  questions: WsAskUserQuestionItem[];
  metadata?: Record<string, unknown>;
}

export interface WsAskUserQuestionsCancelledData {
  requestId: string;
}

export interface WsLlmWaitingData {
  phase: string;
  elapsedSeconds?: number;
}

export interface WsLlmRetryData {
  reason?: string;
  statusCode?: number;
  attempt?: number;
  maxRetries?: number;
  delaySeconds?: number;
}

export interface WsErrorData {
  message?: string;
}

/** 服务端 → 客户端 事件信封（data 按 type 判别，宽类型收口在消费端） */
export interface WsServerEvent<T = unknown> {
  type: string;
  sessionId: number | null;
  data?: T;
}

export interface WsSessionDispatchUpdatedEvent extends WsServerEvent<SessionDispatchSnapshot> {
  type: 'session_dispatch_updated';
  sessionId: number;
  data: SessionDispatchSnapshot;
}

/** ─────────────────── embed 使用的 REST 关键类型 ─────────────────── */

export interface EmbedSessionVO {
  id: number;
  userId?: number;
  agentId?: number | null;
  title?: string | null;
  phase?: WsTaskPhase;
  sessionType?: string;
  executionMode?: string | null;
  workspace?: string | null;
  /** 会话来源：web=桌面/Web 端，embed=Embed SDK 浮窗 */
  source?: string;
  updatedAt?: string | null;
  createdAt?: string | null;
}

export interface EmbedCreateSessionRequest {
  agentId: number;
  title?: string | null;
  source?: 'embed' | 'web';
}

/** Embed SDK 历史会话列表分页（GET /sessions?source=embed&agentId=&offset=&limit=） */
export interface EmbedSessionPage {
  items: EmbedSessionVO[];
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
}

export interface EmbedMessageVO {
  id: number | string;
  role: 'USER' | 'ASSISTANT' | 'SYSTEM' | string;
  content?: string;
  thinkingContent?: string | null;
  createdAt?: string;
}

/** ─────────────────── 浏览器直播（browser-use 技能画中画，方案 2026-11-20 v2） ─────────────────── */

/** 直播终止原因；string 兜底给旧 sidecar / 新原因前向兼容。 */
/** 'unknown' 不上线：客户端对解析不到 reason 的 stopped 帧的本地兜底态（OD-31）。 */
export type BrowserLiveStopReason = 'browser_exit' | 'session_end' | 'user_stop' | 'timeout' | 'runner_exit' | 'unknown';

export interface BrowserLiveStartedData {
  width: number;
  height: number;
  pageUrl?: string;
  /** playwright-cli 的命名会话名（-s=xxx），缺省为 default */
  cliSession?: string;
  /**
   * 订阅 / 重连后的状态重放（每场直播真正的 started 只发一次，刷新会丢）。
   * 已持有直播态的客户端只校准元数据，不清当前帧、不重置 seq。
   */
  replay?: boolean;
  /** sidecar 支持协作输入注入时置 true（方案 2026-11-27 D6 能力协商；旧 sidecar 缺省 → 客户端隐藏交互入口） */
  control?: boolean;
  /**
   * sidecar 支持「画质+帧率」双旋钮手动档（常开协作方案 2026-11-28）时置 true（与 control 同范式 D6）。
   * 旧 sidecar 缺省 → 客户端画质档走 legacy `{level}` 单形态、帧率旋钮禁用。
   */
  manualQuality?: boolean;
}

export interface BrowserFrameData {
  seq: number;
  /** epoch ms */
  ts: number;
  /** JPEG base64（采集端上限 2 MiB，超限帧丢弃；legacy JSON 通道） */
  jpeg: string;
  width: number;
  height: number;
  pageUrl?: string;
  cliSession?: string;
  /**
   * 帧元数据（CDP screencastFrame.metadata 子集，方案 2026-11-27 §4）：协作操作的
   * 坐标映射依据。CDP metadata 是可选字段，逐帧可能缺失——客户端沿用上一个已知 meta。
   */
  meta?: BrowserFrameMeta;
}

/**
 * browser_frame_meta 事件数据（方案 2026-11-28 §6.5）：= BrowserFrameData 去掉 jpeg。
 * 与同 seq 的 WS 二进制帧（§5 字节布局，头带 sessionId）按会话配对：后端 binary 过限速
 * 才与 meta 一起转发，同生共死；客户端按头内 sessionId 取该会话 meta（取不到沿用上一个）。
 * BrowserFrameData（legacy JSON 形态）保留不删——「旧 sidecar→后端」「后端→旧客户端」
 * 两个象限仍是线上形态。
 */
export interface BrowserFrameMetaEventData {
  seq: number;
  /** epoch ms */
  ts: number;
  width: number;
  height: number;
  pageUrl?: string;
  cliSession?: string;
  meta?: BrowserFrameMeta;
}

export interface BrowserLiveStoppedData {
  reason: BrowserLiveStopReason;
  cliSession?: string;
}

/**
 * 后端 → 客户端（订阅校准负向帧）：该会话当前无直播。断线期间结束的直播（错过的
 * stopped 广播）只能靠这帧清除客户端残留的 isLive（Web/安卓后台断连典型场景），
 * 否则浏览器 chip 绿点与直播 Tab 永远停在「直播中」；从未直播的会话客户端按 no-op
 * 处理（不动 stoppedReason，避免「等待 Agent 打开浏览器」占位被误标为已结束）。
 */
export interface WsBrowserLiveAbsentFrame {
  type: 'browser_live_absent';
  sessionId: number;
  data: Record<string, never>;
}

/** 帧元数据（CDP screencastFrame.metadata 子集）：协作操作的坐标映射依据（方案 2026-11-27 §4）。 */
export interface BrowserFrameMeta {
  /** 出帧页面的 target（协作输入回带，跨 cliSession 消歧） */
  targetId: string;
  deviceWidth: number;
  deviceHeight: number;
  /** 桌面无缩放时恒 1 */
  pageScaleFactor: number;
  scrollOffsetX: number;
  scrollOffsetY: number;
  /** 滚动条留白 */
  offsetLeft: number;
  offsetTop: number;
}

/**
 * 协作输入事件（视口坐标级原始事件，方案 2026-11-27 §4 / D3；触摸变体 §16.2）。
 * modifiers 为 CDP 组合键位掩码（Alt=1/Ctrl=2/Meta=4/Shift=8）：CDP 每次 dispatch
 * 无状态、不自动跟随键盘会话，mouse 系事件必须显式携带（D10）；macOS Cmd 由客户端
 * 翻译为 Ctrl 后计入（D11），mouseMoved 纯移动不带。
 */
export type BrowserInputEvent =
  | { type: 'mouseMoved'; x: number; y: number }
  | { type: 'mousePressed' | 'mouseReleased'; x: number; y: number; button: 'left' | 'right' | 'middle'; clickCount: number; modifiers?: number }
  | { type: 'mouseWheel'; x: number; y: number; deltaX: number; deltaY: number; modifiers?: number }
  | { type: 'keyDown' | 'keyUp'; key: string; code: string; windowsVirtualKeyCode: number; modifiers?: number }
  /** 单个可打印字符（浏览器 keypress 事件流） */
  | { type: 'char'; text: string }
  /** IME 合成 / 粘贴段（≤1000 字符，compositionend 整段提交） */
  | { type: 'insertText'; text: string }
  /**
   * 触摸事件（§16.2，CDP dispatchTouchEvent 同形；≤5 点，id ∈ [1,5] 不重复）：
   * touchStart 的 points = 新增触点；touchMove = 活跃触点全量快照；
   * touchEnd / touchCancel 的 points = 被释放/取消的触点，空数组 = 全部释放/取消
   * （语义 2026-11-28 真机 POC 实测确认）。
   */
  | { type: 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel'; points: BrowserTouchPoint[]; modifiers?: number }
  /**
   * 导航命令：请求刷新当前页面（无坐标 / 按键 / 文本载荷）。复用 browser_live_input
   * 通道——属主校验、按会话限速、targetId 路由与 Electron/WS 全链路透传均现成，采集端
   * 翻译为 CDP `Page.reload`。不能用 F5/Ctrl+R 按键模拟：Input.dispatchKeyEvent 只把
   * 按键送进页面渲染器，触发不了浏览器进程级的刷新命令（Puppeteer/Playwright 的 reload
   * 同样走 Page.reload）。旧采集端不识别本类型时在事件校验处整批静默丢弃，不报错。
   */
  | { type: 'reload' };

/** 触摸点：id 为触点槽位（同一触摸交互内跨事件保持一致）。 */
export interface BrowserTouchPoint {
  x: number;
  y: number;
  id: number;
}

/** 协作输入批载荷：事件数 ≤32，非法批静默整批丢弃（洪泛防护优先于可观测性）。 */
export interface BrowserInputBatch {
  /** 优先路由的页面 target（最新帧 meta.targetId）；null = 路由到最近出帧页 */
  targetId: string | null;
  events: BrowserInputEvent[];
}

/**
 * 画质档位：0 = 高清（1280×720 q60），1 = 标清（960×540 q45），2 = 流畅（640×360 q30），
 * 3 = 超清（1920×1080 q75）。追加档位不重排旧索引，持久化偏好与 legacy 客户端保持兼容。
 * 新「画质」旋钮使用全部四档；legacy `{level}` 使用同档参数与固定间隔。
 */
export type BrowserQualityLevel = 0 | 1 | 2 | 3;

/** 帧率旋钮档位（常开协作方案 2026-11-28）：用户手动选择的采集帧率。 */
export type BrowserFpsLevel = 4 | 8 | 12;

/**
 * 画质/帧率控制载荷（常开协作方案 2026-11-28，双形态并存）：
 * - 新形态 `{ quality, fps }`：双旋钮手动档（sidecar started.data.manualQuality 声明能力后启用）；
 * - 旧形态 `{ level }`：legacy 单档（旧 sidecar / 旧 preload+hub 回退通道），帧率取该档 baseIntervalMs。
 * 两形态互斥；都不合法时后端整包丢弃。自适应 QualityReporter 已随本方案删除。
 */
export type BrowserQualityControl =
  | { quality: BrowserQualityLevel; fps: BrowserFpsLevel }
  | { level: BrowserQualityLevel };

/**
 * sidecar（runner）→ 后端：/api/ws/stream 上的独立握手帧。
 * 不占用用户 auth 帧、不进 WsClientType 词表、不注册进用户连接表——
 * runner 是会话作用域的旁路连接（token 为 shell JWT）。
 */
export interface WsRunnerAuthFrame {
  type: 'runner_auth';
  token: string;
  sessionId: number;
}

/** sidecar → 后端：直播事件（browser_frame 走限速后转发）。 */
export interface WsRunnerEventFrame {
  type: 'browser_live_started' | 'browser_frame' | 'browser_frame_meta' | 'browser_live_stopped';
  data: BrowserLiveStartedData | BrowserFrameData | BrowserFrameMetaEventData | BrowserLiveStoppedData;
}

/** 后端 → runner：用户停止或会话终态。sidecar 收到后 Browser.close 并回 browser_live_stopped。 */
export interface WsRunnerStopFrame {
  type: 'browser_live_stop';
  data: { reason: BrowserLiveStopReason };
}

/** 桌面客户端 → 后端：协作输入（后端校验属主 + 限速后原样转发 runner；方案 2026-11-27 §4）。 */
export interface WsBrowserLiveInputFrame {
  type: 'browser_live_input';
  sessionId: number;
  data: BrowserInputBatch;
}

/** 后端 → runner：协作输入（校验属主与限速后转发 sidecar，sidecar 校验/限速/路由后注入 CDP）。 */
export interface WsRunnerInputFrame {
  type: 'browser_live_input';
  data: BrowserInputBatch;
}

/** 桌面客户端 → 后端：画质/帧率控制（常开协作方案 2026-11-28；后端校验属主与双形态后原样转发 runner）。 */
export interface WsBrowserLiveQualityFrame {
  type: 'browser_live_quality';
  sessionId: number;
  data: BrowserQualityControl;
}

/** 后端 → runner：画质/帧率控制（同构转发，data 原样透传）。 */
export interface WsRunnerQualityFrame {
  type: 'browser_live_quality';
  data: BrowserQualityControl;
}

/** 客户端 → 后端：观看意图声明（按需推流方案 §4.1）。属主校验 + 按连接限速（1/s + burst 5）；断线自动清账；重复声明幂等。 */
export interface WsBrowserLiveWatchFrame {
  type: 'browser_live_watch';
  sessionId: number;
  data: { watch: boolean };
}

/**
 * 后端 → runner：挂起/恢复帧采集（按需推流方案 §4.2）。零观看持续达迟滞阈值（8s）下发
 * suspend=true，观看恢复立即 suspend=false；sidecar 据此释放/持有观看槽。旧 sidecar
 * 未知帧静默忽略（无 else 兜底）→ 无破坏无收益。
 */
export interface WsRunnerSuspendFrame {
  type: 'browser_live_suspend';
  data: { suspend: boolean };
}

/**
 * sidecar live.json 的 caps 能力数组（D6 能力协商）：'input' = 协作输入注入（LOCAL 客户端
 * 探测协作入口）；'watch' = 观看槽模式（LOCAL hub 经 POST /watch 驱动采集开关）。
 * 旧 sidecar 无 'watch' → hub 不发 POST、视作恒观看（恒采降级）。
 */
export type BrowserLiveCapability = 'input' | 'watch';

/** 桌面客户端 → 后端：停止浏览器（后端校验属主后转发给该会话的 runner）。 */
export interface WsBrowserLiveStopFrame {
  type: 'browser_live_stop';
  sessionId: number;
}

/** ───────────── 浏览器直播二进制帧字节布局（方案 2026-11-28 §5，跨端单一事实源） ───────────── */

/** 头长：4 字节 seq + 8 字节 sessionId。 */
export const BROWSER_FRAME_BINARY_HEADER_SIZE = 12;

/**
 * 直播二进制帧载荷（sidecar→后端、后端→客户端同一布局）：
 *
 * ```
 * ┌────────────┬──────────────────────────────────────┐
 * │ 偏移 0..3   │ seq: u32 大端（会话内单调递增）        │
 * │ 偏移 4..11  │ sessionId: u64 大端（DB BIGINT 原值） │
 * │ 偏移 12..   │ jpeg: JPEG 原始字节（≤2 MiB）          │
 * └────────────┴──────────────────────────────────────┘
 * ```
 *
 * 测试向量（三端实现——contracts / sidecar browser-frame-binary.mjs——必须逐字节对齐）：
 * seq=7、sessionId=42、jpeg=[0xFF,0xD8] → 前 12 字节恰为
 * `00 00 00 07 00 00 00 00 00 00 00 2A`。
 *
 * sessionId 进头的理由：客户端 WS 是 per-user 连接，多会话并行直播（主线 + 边路）时
 * seq 跨会话必然重叠，二进制帧必须自带路由键（评审 2026-11-28）；后端同时校验头内
 * sessionId 与 runner 绑定一致（防御）。seq 用 u32（6fps 回绕需 22.8 年，不考虑）。
 */
export interface BrowserFrameBinary {
  seq: number;
  sessionId: number;
  /** JPEG 原始字节（输入帧的视图，不拷贝）；空（长度 0）合法，等同 legacy jpeg 空串 */
  jpeg: Uint8Array;
}

/**
 * 编码直播二进制帧。sessionId 走 hi/lo 两个 u32 写入（< 2^53 在 JS 安全整数内，
 * 不依赖 BigInt）。jpeg 接受 Buffer / Uint8Array 视图。
 */
export function encodeBrowserFrameBinary(seq: number, sessionId: number, jpeg: Uint8Array): Uint8Array {
  const out = new Uint8Array(BROWSER_FRAME_BINARY_HEADER_SIZE + jpeg.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, seq, false);
  view.setUint32(4, Math.floor(sessionId / 2 ** 32), false);
  view.setUint32(8, sessionId % 2 ** 32, false);
  out.set(jpeg, BROWSER_FRAME_BINARY_HEADER_SIZE);
  return out;
}

/**
 * 解码直播二进制帧；**长度 < 头长返回 null 不抛**（调用方是 WS message 回调——
 * 异常会变成 uncaughtException）。jpeg 是输入的子视图（零拷贝），使用时勿复用底层缓冲。
 */
export function decodeBrowserFrameBinary(raw: ArrayBuffer | Uint8Array): BrowserFrameBinary | null {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.length < BROWSER_FRAME_BINARY_HEADER_SIZE) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    seq: view.getUint32(0, false),
    sessionId: view.getUint32(4, false) * 2 ** 32 + view.getUint32(8, false),
    jpeg: bytes.subarray(BROWSER_FRAME_BINARY_HEADER_SIZE),
  };
}
