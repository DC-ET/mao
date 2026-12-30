/** 浏览器直播画质档（与 @mao/contracts 同义；本声明文件保持自包含）。 */
type BrowserQualityLevel = 0 | 1 | 2 | 3
type BrowserFpsLevel = 4 | 8 | 12

/**
 * TopNav 应用菜单动作 id（Windows/Linux 原生菜单移除后由渲染层接管）。
 * 与 desktop/electron/main.cjs 的 APP_MENU_ACTIONS 白名单一一对应。
 */
type AppMenuAction =
  | 'server-settings' | 'check-update' | 'install-update' | 'quit'
  | 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll'
  | 'reload' | 'force-reload' | 'toggle-devtools'
  | 'reset-zoom' | 'zoom-in' | 'zoom-out' | 'toggle-fullscreen'
  | 'minimize' | 'close'

/**
 * 会话 shell 环境包（与 @mao/contracts SessionShellEnv 同构；本声明文件自包含）。
 * 服务端随 tool_execute / 中继 open 下发，桌面内嵌终端经 shell_env_request 按需拉取。
 */
interface SessionShellEnv {
  sessionId: number
  workspace: string | null
  expiresAt: number
  env: Record<string, string>
  unset: string[]
  gitAskpassScript: string | null
}

interface TerminalCreateOptions {
  cwd?: string
  cols?: number
  rows?: number
  shell?: string
  /** 会话 shell 环境包（2026-12-04）：主进程按本机规则合并进 spawn env。 */
  shellEnv?: SessionShellEnv | null
}

/** 浏览器直播回放（V202）：与 @mao/contracts browser-replay 同构（electron.d.ts 自包含，不引入包依赖） */
interface BrowserReplayFrameMeta {
  seq: number
  ts: number
  pageUrl: string
  width: number
  height: number
  bytes: number
  file: string
}

interface BrowserReplayManifest {
  version: number
  liveId: string
  sessionId: number
  startedAt: number
  endedAt: number | null
  frameCount: number
  durationMs: number | null
  approxBytes: number
  cliSessions: string[]
  urls: string[]
  truncated: boolean
}

interface BrowserReplaySummary {
  liveId: string
  startedAt: number
  endedAt: number | null
  frameCount: number
  durationMs: number | null
  approxBytes: number
  truncated: boolean
}

/**
 * 跨会话本机回放扫描行（技术方案 2026-11-27 §6.3）：与 @mao/contracts BrowserReplayListItem
 * 的录制字段同构，缺会话标题 / Agent（由渲染层按 sessionId 批量补齐）。
 * electron.d.ts 自包含，不引入包依赖，故手写镜像。
 */
interface BrowserReplayListAllRow {
  sessionId: number
  liveId: string
  startedAt: number
  endedAt: number | null
  durationMs: number | null
  frameCount: number
  approxBytes: number
  truncated: boolean
  /** manifest.urls[0] ?? '' */
  pageUrl: string
}

interface TerminalCreateResult {
  id: string
  shell: string
  cwd: string
}

interface TerminalDataPayload {
  id: string
  data: string
}

interface TerminalExitPayload {
  id: string
  exitCode: number
}

interface WorkspaceFile {
  path: string
  name: string
  size: number
}

interface DirectoryEntry {
  name: string
  path: string
  isDirectory: boolean
  size: number
  mtime: number
  isSymlink: boolean
}

interface DirectoryResult {
  entries?: DirectoryEntry[]
  error?: string
  truncated?: boolean
}

interface LocalSkillDoc {
  folderName: string
  name: string
  description: string
  folderPath: string
}

interface LocalSkillListResult {
  skills?: LocalSkillDoc[]
  skillsDir?: string
  error?: string
}

interface LocalSkillFileEntry {
  relativePath: string
  base64: string
}

interface LocalSkillFilesResult {
  folderName?: string
  files?: LocalSkillFileEntry[]
  error?: string
}

interface LocalSkillDetail {
  folderName: string
  name: string
  description: string
  body: string
  folderPath: string
  filePath: string
}

interface AuthTokens {
  token: string | null
  refreshToken: string | null
}

interface GitCommitGenerationInput {
  files: Array<{
    path: string
    changeType: string
    insertions: number
    deletions: number
    binary: boolean
    sensitive: boolean
    truncated: boolean
    diff?: string
  }>
  truncated: boolean
  diffBytes: number
  error?: string
}

interface GitStatusResult {
  isGit: boolean
  repoRoot?: string
  branch?: string
  insertions?: number
  deletions?: number
  changedFileCount?: number
  remotes?: string[]
  hasRemote?: boolean
  hasHead?: boolean
  detachedHead?: boolean
  upstream?: string
  remoteStatusAvailable: boolean
  remoteStatusError?: string
  aheadCount?: number
  behindCount?: number
  hasCommitsToPush?: boolean
  files?: Array<{
    path: string
    oldPath?: string
    changeType: string
    untracked?: boolean
    insertions?: number
    deletions?: number
    binary?: boolean
    staged?: boolean
  }>
  /** 暂存的更改（HEAD → index），staged: true；旧端缺失时前端按 [] 兜底。 */
  stagedFiles?: GitChangedFileItem[]
  /** 更改（index → 工作区 + 未跟踪），staged: false；旧端缺失时前端用 files 兜底。 */
  unstagedFiles?: GitChangedFileItem[]
  /** 新端是否支持暂存区能力；旧后端 / 旧 Electron 缺失按 false。 */
  stagingSupported?: boolean
  error?: string
}

interface GitChangedFileItem {
  path: string
  oldPath?: string
  changeType: string
  untracked?: boolean
  insertions: number
  deletions: number
  binary?: boolean
  staged?: boolean
}

interface GitOperationResult {
  success: boolean
  operation: 'commit' | 'pull' | 'push' | 'fetch' | 'switch' | 'stash' | 'discard' | 'stage' | 'unstage'
  message?: string
  error?: string
  branch?: string
  commitHash?: string
  commitTitle?: string
  stashRef?: string
  conflict?: boolean
}

interface GitLogEntry {
  hash: string
  shortHash: string
  title: string
  author: string
  date: string
  refs?: string
  parents: string[]
}

interface GitBranchInfo {
  name: string
  isCurrent: boolean
  isRemote: boolean
  upstream?: string
  ahead?: number
  behind?: number
  lastCommitHash?: string
  lastCommitTitle?: string
}

interface GitStashEntry {
  ref: string
  message: string
  date: string
}

interface GitRemoteInfo {
  name: string
  fetchUrl: string
  pushUrl: string
}

interface GitCommitFilesResult {
  hash: string
  files: Array<{
    path: string
    oldPath?: string
    changeType: string
    untracked?: boolean
    insertions?: number
    deletions?: number
    binary?: boolean
  }>
  /** 提交正文：`git show -s --format=%B` 去除首行标题后的剩余部分（trim，空串表示无正文）。 */
  body: string
}

type GitStashAction = 'apply' | 'pop' | 'drop'
type GitDiffScope = 'staged' | 'unstaged'
type GitCommitScope = 'staged' | 'all'

type RemoveListener = () => void

/** 桌面壳（P1/P2/P3）契约类型集中在 ./desktop.ts，这里用行内 import 引用（避免把本文件变成 module） */
type LocalCopyAttachmentParams = import('./desktop').LocalCopyAttachmentParams
type LocalCopyAttachmentResult = import('./desktop').LocalCopyAttachmentResult
type LocalSaveAttachmentParams = import('./desktop').LocalSaveAttachmentParams
type LocalSaveAttachmentResult = import('./desktop').LocalSaveAttachmentResult
type DesktopPrefs = import('./desktop').DesktopPrefs
type DesktopPrefsGetResult = import('./desktop').DesktopPrefsGetResult
type DesktopPrefsSetResult = import('./desktop').DesktopPrefsSetResult
type DesktopDeviceInfo = import('./desktop').DesktopDeviceInfo
type DesktopShortcutFailedPayload = import('./desktop').DesktopShortcutFailedPayload

interface AppUpdateInfo {
  version?: string
  releaseName?: string
  releaseNotes?: string | Array<{ version: string; note: string }>
  releaseDate?: string
  files?: Array<{ url: string; sha512: string; size?: number }>
}

interface AppUpdateProgress {
  percent?: number
  bytesPerSecond?: number
  transferred?: number
  total?: number
}

interface AppUpdateError {
  message: string
  stack?: string
}

type ServerUpdateFeedMode = 'follow-site' | 'package-default' | 'disabled'

interface ServerConfigHistoryEntry {
  serverBaseUrl: string
  allowHttp: boolean
  lastConnectedAt: string | null
}

interface ServerConfigInfo {
  serverBaseUrl: string
  updateFeedMode: ServerUpdateFeedMode
  allowHttp: boolean
  configured: boolean
  envOverride: boolean
  appVersion: string
  hostKey: string
  apiBase: string
  updateFeed: { mode: string; url: string | null }
  history?: ServerConfigHistoryEntry[]
}

interface ServerConfigSetResult {
  ok: boolean
  serverBaseUrl?: string
  hostChanged?: boolean
  updateFeedMode?: ServerUpdateFeedMode
  error?: string
  probe?: { ok: boolean; error?: string; detail?: string }
}

interface ServerConfigProbeResult {
  ok: boolean
  baseUrl?: string
  detail?: string
  error?: string
}

interface ElectronAPI {
  getAuthTokens(): Promise<AuthTokens>
  setAuthTokens(tokens: { token: string; refreshToken: string }): Promise<void>
  clearAuthTokens(): Promise<void>

  serverConfig: {
    get(): Promise<ServerConfigInfo>
    set(payload: {
      serverBaseUrl: string
      updateFeedMode?: ServerUpdateFeedMode
      allowHttp?: boolean
      skipProbe?: boolean
    }): Promise<ServerConfigSetResult>
    probe(serverBaseUrl: string, options?: { allowHttp?: boolean }): Promise<ServerConfigProbeResult>
    openPicker(): Promise<{ ok: boolean }>
    closePicker(): Promise<{ ok: boolean }>
    removeHistory(serverBaseUrl: string): Promise<{ ok: boolean; error?: string; history?: ServerConfigHistoryEntry[]; authCleared?: boolean }>
  }

  getAppVersion(): Promise<string>
  /** 本机剪贴板纯文本。直播画面粘贴用；菜单快捷键被屏蔽时页面读不到 clipboardData。 */
  readClipboardText(): Promise<string>
  getPlatform(): Promise<string>
  getEnvironmentInfo(workspace?: string): Promise<{
    isGit: boolean
    platform: string
    shell: string
    osVersion: string
  }>
  gitStatus(workspace?: string, repoPath?: string): Promise<GitStatusResult>
  refreshGitStatus(workspace?: string, repoPath?: string): Promise<GitStatusResult>
  gitFileDiff(workspace: string | undefined, repoPath: string | undefined, path: string, scope?: GitDiffScope): Promise<{
    path: string
    changeType: string
    beforeContent: string
    afterContent: string
    truncated?: boolean
    binary?: boolean
    unavailableReason?: string
  }>
  gitRepos(workspace?: string): Promise<{
    isRootGit: boolean
    repos: Array<{
      name: string
      path: string
      branch?: string
      changedFileCount: number
      insertions: number
      deletions: number
      unavailable?: boolean
    }>
    error?: string
  }>
  gitCommitInput(workspace?: string, repoPath?: string, scope?: GitCommitScope): Promise<GitCommitGenerationInput>
  gitCommit(workspace: string | undefined, repoPath: string | undefined, message: string, scope?: GitCommitScope): Promise<GitOperationResult>
  gitPull(workspace?: string, repoPath?: string): Promise<GitOperationResult>
  gitPush(workspace?: string, repoPath?: string): Promise<GitOperationResult>
  gitLog(workspace: string | undefined, repoPath: string | undefined, options?: { limit?: number; offset?: number; path?: string; keyword?: string; allBranches?: boolean }): Promise<GitLogEntry[] | { error: string }>
  gitCommitFiles(workspace: string | undefined, repoPath: string | undefined, hash: string): Promise<GitCommitFilesResult | { error: string }>
  gitCommitFileDiff(workspace: string | undefined, repoPath: string | undefined, hash: string, path: string, oldPath?: string): Promise<{
    path: string
    changeType: string
    beforeContent: string
    afterContent: string
    truncated?: boolean
    binary?: boolean
    unavailableReason?: string
  }>
  gitBranchCompare(workspace: string | undefined, repoPath: string | undefined, base: string, target: string): Promise<{
    base: string
    target: string
    aheadCount: number
    behindCount: number
    files: Array<{
      path: string
      oldPath?: string
      changeType: string
      insertions: number
      deletions: number
      binary?: boolean
    }>
  } | { error: string }>
  gitBranchCompareFileDiff(workspace: string | undefined, repoPath: string | undefined, base: string, target: string, path: string, oldPath?: string): Promise<{
    path: string
    changeType: string
    beforeContent: string
    afterContent: string
    truncated?: boolean
    binary?: boolean
    unavailableReason?: string
  }>
  gitBranches(workspace: string | undefined, repoPath: string | undefined): Promise<GitBranchInfo[] | { error: string }>
  gitStashes(workspace: string | undefined, repoPath: string | undefined): Promise<GitStashEntry[] | { error: string }>
  gitRemotes(workspace: string | undefined, repoPath: string | undefined): Promise<GitRemoteInfo[] | { error: string }>
  gitFetch(workspace: string | undefined, repoPath: string | undefined): Promise<GitOperationResult>
  gitSwitchBranch(workspace: string | undefined, repoPath: string | undefined, branch: string, create?: boolean): Promise<GitOperationResult>
  gitStashOp(workspace: string | undefined, repoPath: string | undefined, action: GitStashAction, ref: string): Promise<GitOperationResult>
  gitDiscard(workspace: string | undefined, repoPath: string | undefined, paths: string[] | null, expectedDigest?: string): Promise<GitOperationResult>
  gitStage(workspace: string | undefined, repoPath: string | undefined, paths: string[] | null): Promise<GitOperationResult>
  gitUnstage(workspace: string | undefined, repoPath: string | undefined, paths: string[] | null): Promise<GitOperationResult>
  checkForUpdate(): Promise<{ skipped?: boolean; reason?: string; updateInfo?: AppUpdateInfo | null }>
  installUpdate(): Promise<{ success: boolean; error?: string }>
  onUpdateChecking(callback: (data: { feedUrl?: string }) => void): RemoveListener
  onDownloadProgress(callback: (data: AppUpdateProgress) => void): RemoveListener
  onUpdateAvailable(callback: (data: AppUpdateInfo) => void): RemoveListener
  onUpdateNotAvailable(callback: (data: AppUpdateInfo) => void): RemoveListener
  onUpdateDownloaded(callback: (data: AppUpdateInfo) => void): RemoveListener
  onUpdateError(callback: (data: AppUpdateError) => void): RemoveListener
  minimizeWindow(): Promise<void>
  maximizeWindow(): Promise<void>
  closeWindow(): Promise<void>
  /** TopNav 应用菜单动作；主进程按白名单校验，未知 id 返回 { ok: false }。 */
  appMenuAction(action: AppMenuAction): Promise<{ ok: boolean }>
  openExternal(url: string): Promise<void>
  openFeishuAuthWindow(authUrl: string, callbackPath?: string): Promise<{ state: string; code?: string }>
  selectDirectory(): Promise<string | null>
  openFolder(folderPath: string): Promise<void>
  openTerminal(folderPath: string): Promise<void>
  showItemInFolder(fullPath: string): Promise<void>
  /** 在系统浏览器中打开本机 HTML 文件（仅在 LOCAL 工作区可用；主进程只放行 .html / .htm）。 */
  openInBrowser(fullPath: string): Promise<{ ok: boolean; error?: string }>

  toolExecute(toolName: string, args: any, requestId: string, workspace: string, sessionId: number, needApproval: boolean, dangerReason?: string, approvalHint?: any, shellEnv?: SessionShellEnv | null): Promise<any>
  localReadFile(args: any): Promise<any>
  /** LOCAL 二进制字节读取（技术方案 §5.2）：zip / xlsx / docx / 媒体预览取数，返回 Buffer（结构化克隆为 Uint8Array）。 */
  localReadBytes(args: { path: string }): Promise<{ bytes?: Uint8Array; size?: number; error?: string }>
  /** file_fetch 委托读取（方案 2026-11-18）：workspace + 相对路径，主进程 containment 校验后读字节。 */
  localReadWorkspaceBytes?(args: { workspace: string; path: string }): Promise<{ bytes?: Uint8Array; size?: number; error?: string }>
  /** LOCAL 文件管理写操作（技术方案 2026-12-28）：六操作 + upload，返回 { ok, data|error, code }。 */
  localWorkspaceWrite?(args: { workspace: string; op: string; params: Record<string, unknown> }): Promise<{ ok: true; data: { path: string } } | { ok: false; error: string; code?: number }>
  /**
   * delivery_read 委托读取（2026-11-25 send_file 1GB R2）：open 校验路径并返回 size / mtimeMs，
   * read 按 offset 读一片（512KB），close 释放句柄。
   */
  localDeliveryOpen?(args: { workspace: string; path: string; maxBytes?: number }): Promise<{ ok?: boolean; openId?: string; size?: number; mtimeMs?: number; error?: string }>
  localDeliveryRead?(args: { openId: string; offset: number; length: number }): Promise<{ ok?: boolean; bytes?: Uint8Array; size?: number; mtimeMs?: number; error?: string }>
  localDeliveryDigest?(args: { openId: string }): Promise<{ ok?: boolean; sha256?: string; size?: number; mtimeMs?: number; error?: string }>
  localDeliveryClose?(args: { openId: string }): Promise<{ ok?: boolean; error?: string }>
  /** 大文件下载（R6）：票据 URL 交给 Chromium 下载，不 fetch 成 Blob。 */
  downloadUrl?(url: string): Promise<boolean>
  localWriteFile(args: any): Promise<any>
  localEditFile(args: any): Promise<any>
  listWorkspaceFiles(workspace: string, filter?: string, limit?: number): Promise<WorkspaceFile[]>
  listDirectory(dirPath: string, workspace: string): Promise<DirectoryResult>

  onToolApprovalRequest(callback: (data: any) => void): void
  removeToolApprovalRequestListener(): void
  onToolApprovalDismiss(callback: (data: any) => void): void
  removeToolApprovalDismissListener(): void
  respondToolApprovalRemote(requestId: string, approved: boolean, alwaysAllow?: boolean): Promise<boolean>

  skillSync(sessionId: number, syncUrl: string, token: string, workspace: string, apiBase?: string): Promise<any>
  onSkillSyncComplete(callback: (data: any) => void): void
  removeSkillSyncCompleteListener(): void

  listLocalSkills(): Promise<LocalSkillListResult>
  getLocalSkillDetail(folderName: string): Promise<LocalSkillDetail | { error: string }>
  readLocalSkillFiles(folderName: string): Promise<LocalSkillFilesResult>

  terminal: {
    create(options: TerminalCreateOptions): Promise<TerminalCreateResult>
    write(id: string, data: string): void
    resize(id: string, cols: number, rows: number): void
    kill(id: string): Promise<void>
    list(): Promise<Array<{ id: string; shell: string; cwd: string; createdAt: number }>>
    onData(callback: (payload: TerminalDataPayload) => void): () => void
    onExit(callback: (payload: TerminalExitPayload) => void): () => void
  }

  // LOCAL attachments (P1)
  localCopyAttachment(params: LocalCopyAttachmentParams): Promise<LocalCopyAttachmentResult>
  /** LOCAL 附件中继落盘（2026-12-29）：旧 Electron 壳无此桥，按可选声明供能力探测 */
  localSaveAttachment?(params: LocalSaveAttachmentParams): Promise<LocalSaveAttachmentResult>
  /** Electron 32+ 的 webUtils.getPathForFile 兜底（28-31 恒走 File.path）；取不到返回空串 */
  getPathForFile(file: File): string

  // Desktop shell (P2/P3)
  /** 有任务在跑时菜单栏羽毛切到金色书写动画；false 回到空闲剪影 */
  desktopTrayActivity(active: boolean): Promise<{ ok: boolean }>
  desktopTrayMenu(payload: {
    unreadCount: number
    sessions: Array<{ id: string; title: string; unread?: boolean; running?: boolean; parentSessionId?: string }>
  }): Promise<{ ok: boolean }>
  desktopPrefsGet(): Promise<DesktopPrefsGetResult>
  desktopPrefsSet(patch: Partial<DesktopPrefs>): Promise<DesktopPrefsSetResult>
  /** 本机设备身份（稳定 deviceId + 主机名 + 平台）：WS auth 帧与建 LOCAL 会话使用 */
  getDeviceInfo(): Promise<DesktopDeviceInfo>
  desktopShortcutSet(accel: string | null): Promise<DesktopPrefsSetResult>
  onDesktopShortcutFailed(callback: (data: DesktopShortcutFailedPayload) => void): RemoveListener
  /** 等待审批任务栏闪烁（批次 29 提案 5）：flashFrame(true) 起闪，flashFrame(false) 复位 */
  flashFrame(on: boolean): Promise<unknown>
  onTrayNewTask(callback: () => void): RemoveListener
  onTrayOpenSession(callback: (data: { sessionId?: string; parentSessionId?: string | null; title?: string }) => void): RemoveListener
  onTrayFirstCloseHint(callback: () => void): RemoveListener
  /** 会话深链（方案 2026-12-26 §4.3）：主窗当前文档就绪后推送命中的 mao://tasks/{id} */
  onAppOpenSession(callback: (data: { sessionId: string }) => void): RemoveListener
  /** 渲染层注册监听后调用一次：取回早于监听到达的深链（无则返回 null）；主进程只认主窗 */
  takePendingOpen(): Promise<{ sessionId: string } | null>
  /** 浏览器直播（方案 2026-11-20 v2 D10）：画中画窗口与直播 Tab 的桥 */
  browserLive: {
    getState(): Promise<BrowserLiveStateSnapshot>
    /** CLOUD 帧：useStreamWS 收到 browser_live_* 事件后回灌主进程枢纽 */
    relayEvent(msg: { sessionId: number | null; type: string; data?: Record<string, unknown> }): void
    /** 停止浏览器：LOCAL 主进程直停 sidecar；CLOUD 主进程转请 renderer 发 WS 帧 */
    stop(sessionId: number): void
    /** 会话已删除：主进程向 sidecar 发停止（杀浏览器 + 收窗）。终态不再调用（租约方案 2026-12-14 §3.2） */
    sessionEnded(sessionId: number, phase?: string): void
    /** 画中画双击放大 → 主进程 hide 小窗并通知主窗开 Tab */
    expand(): void
    /**
     * 协作输入（技术方案 2026-11-27 §8）：LOCAL 主进程直 POST sidecar /input；
     * CLOUD 主进程转请 renderer 发 WS 帧。'unsupported' = LOCAL 旧 sidecar 无 /input
     * 路由（renderer 据此关闭交互入口并提示「采集端版本过旧」）。
     */
    input(sessionId: number, payload: { targetId: string | null; events: unknown[] }): Promise<'ok' | 'unsupported'>
    /** 协作画质反馈（方案 §16.1 legacy 通道）：低频档位上报，send 即忘。新壳的 qualityControl 可用时不再走此路 */
    quality(sessionId: number, level: BrowserQualityLevel): void
    /**
     * 画质/帧率控制（常开协作方案 2026-11-28）：透传整个 control 对象（{quality,fps}
     * 双旋钮或 {level} legacy 回退），LOCAL 直 POST / CLOUD 转请 WS，send 即忘。
     * 旧壳无此方法——renderer 据此回退 quality(level) 通道（P0-1 通道可用性范式）。
     */
    qualityControl(payload: { sessionId: number; data: { level: BrowserQualityLevel } | { quality: BrowserQualityLevel; fps: BrowserFpsLevel } }): void
    /** 协作键盘捕获（§7.1）：overlay 聚焦时屏蔽主窗菜单加速键，失焦 / 退出时恢复 */
    setCollabKeys(active: boolean): void
    /** Tab 内还原画中画 */
    restore(): void
    /** 收起画中画（仅停止观看）：只隐藏窗口，不停浏览器、不中断 Agent */
    hide(): void
    /** 回放场次列表（V202）：fs 直读本机 runtime 目录，含未结算场；与 CLOUD API 同结构 */
    replayList(sessionId: number): Promise<BrowserReplaySummary[]>
    /**
     * 跨会话本机回放扫描（技术方案 2026-11-27 §6.3）：扫当前 hostKey 下全部会话目录，
     * 按数字时间窗（epoch ms，null = 无界）过滤，单次上限 2000 场，按 startedAt 倒序。
     * truncated = 触达返回场数上限或会话目录枚举上限，结果可能不完整（与后端
     * truncatedCandidates 同口径，由渲染层提示缩小时间范围）。
     */
    replayListAll(from: number | null, to: number | null): Promise<{ rows: BrowserReplayListAllRow[]; truncated: boolean }>
    /** 回放 manifest + 全量帧索引 */
    replayTimeline(sessionId: number, liveId: string): Promise<{ manifest: BrowserReplayManifest; frames: BrowserReplayFrameMeta[] } | null>
    /** 单帧 JPEG 字节（invoke 结构化克隆直达，非法/缺失返回 null） */
    replayFrame(sessionId: number, liveId: string, seq: number): Promise<Uint8Array | null>
    onEvent(callback: (payload: { sessionId: number; type: string; data?: Record<string, unknown> }) => void): RemoveListener
    onActiveSession(callback: (payload: { sessionId: number | null }) => void): RemoveListener
    onExpand(callback: (payload: { sessionId: number | null }) => void): RemoveListener
    /** CLOUD 停止下行：主进程 → 主窗 renderer，由 useStreamWS 发 browser_live_stop 帧 */
    onStopRelay(callback: (payload: { sessionId: number }) => void): RemoveListener
    /** CLOUD 协作输入下行：主进程 → 主窗 renderer，由 useStreamWS 发 browser_live_input 帧 */
    onInputRelay(callback: (payload: { sessionId: number; payload: { targetId: string | null; events: unknown[] } }) => void): RemoveListener
    /** CLOUD 协作画质下行（方案 §16.1）：主进程 → 主窗 renderer，由 useStreamWS 发 browser_live_quality 帧 */
    onQualityRelay(callback: (payload: { sessionId: number; level: BrowserQualityLevel }) => void): RemoveListener
    /** CLOUD 画质/帧率控制下行（常开协作方案 2026-11-28）：主进程 → 主窗 renderer，data 为完整 control 对象 */
    onQualityControlRelay(callback: (payload: { sessionId: number; data: { level: BrowserQualityLevel } | { quality: BrowserQualityLevel; fps: BrowserFpsLevel } }) => void): RemoveListener
    /** 按需推流（方案 2026-11-28 §6.3/§6.4）：直播 Tab 观看边沿上报（主窗）；send 即忘 */
    watchSet(sessionId: number, watch: boolean): void
    /** 观看边沿下行：主进程 → 主窗 renderer，由 useStreamWS 发 browser_live_watch 帧 */
    onWatchRelay(callback: (payload: { sessionId: number; watch: boolean }) => void): RemoveListener
  }

  /** MCP — renderer 触发，主进程连接并枚举工具 */
  mcpSync(sessionId: number, servers: Array<{ name: string; connected: boolean; tools: unknown[]; error: string | null }>): Promise<{ reports?: Array<{ name: string; connected: boolean; tools: unknown[]; error: string | null }> } | null | undefined>
  mcpClose(sessionId: number): Promise<unknown>
  /** LOCAL 工作区根 AGENTS.md 读取（系统提示注入用）；读取失败返回 error 字段 */
  readAgentsMd(workspace: string): Promise<{ error?: string; content?: string } | null | undefined>
}

declare interface BrowserLiveStateSnapshot {
  activeSessionId: number | null
  sessions: Record<string, {
    isLive: boolean
    pageUrl: string
    width: number
    height: number
    cliSession: string
    stoppedReason: string | null
    lastSeq: number
    source: 'local' | 'cloud'
    /** sidecar 能力协商（D6）：刷新后经 getState 快照恢复协作输入入口（评审 P2-1） */
    startedControl: boolean
    /** 手动画质档（镜像 preload snapshot()，缺了会让 renderer 内存态被 Object.assign 抹掉） */
    manualQuality: boolean
    inputUnsupported: boolean
    /** 聚合观看态随快照下发（§12.4 R4）：renderer 刷新后据此重放 CLOUD watch 声明 */
    watching: boolean
    /** 最近一帧 JPEG（live 时才有；二进制链路下为 Uint8Array） */
    frame: string | Uint8Array | null
  }>
}

declare interface Window {
  /** Electron 壳注入的桥：Web / 安卓（Capacitor）下不存在，全部调用点必须走可选链或存在性判断 */
  electronAPI?: ElectronAPI
}
