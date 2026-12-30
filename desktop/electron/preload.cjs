const { contextBridge, ipcRenderer } = require('electron')

function onIpc(channel, callback) {
  const handler = (_event, data) => callback(data)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

// 钉死在本文档加载时的服务器 host。切换后旧页面的刷新回写仍进原槽，不会串到新站。
let pageAuthHost = ''
try {
  pageAuthHost = ipcRenderer.sendSync('auth-current-host') || ''
} catch {
  pageAuthHost = ''
}

contextBridge.exposeInMainWorld('electronAPI', {
  // Auth token persistence (Electron userData/auth.json, all load protocols)
  getAuthTokens: () => ipcRenderer.invoke('auth-get-tokens', { serverHost: pageAuthHost }),
  setAuthTokens: (tokens) => ipcRenderer.invoke('auth-set-tokens', { ...(tokens || {}), serverHost: pageAuthHost }),
  clearAuthTokens: () => ipcRenderer.invoke('auth-clear-tokens', { serverHost: pageAuthHost }),

  // Multi-server baseUrl configuration
  serverConfig: {
    get: () => ipcRenderer.invoke('server-config-get'),
    set: (payload) => ipcRenderer.invoke('server-config-set', payload),
    probe: (serverBaseUrl, options) =>
      ipcRenderer.invoke('server-config-probe', {
        serverBaseUrl,
        allowHttp: options?.allowHttp === true,
      }),
    openPicker: () => ipcRenderer.invoke('server-config-open-picker'),
    closePicker: () => ipcRenderer.invoke('server-picker-close'),
    removeHistory: (serverBaseUrl) =>
      ipcRenderer.invoke('server-config-remove-history', { serverBaseUrl }),
  },

  // Original APIs
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  readClipboardText: () => ipcRenderer.invoke('clipboard-read-text'),
  getPlatform: () => ipcRenderer.invoke('get-platform'),
  getEnvironmentInfo: (workspace) => ipcRenderer.invoke('get-environment-info', { workspace }),
  gitStatus: (workspace, repoPath) => ipcRenderer.invoke('git-status', { workspace, repoPath }),
  refreshGitStatus: (workspace, repoPath) => ipcRenderer.invoke('git-status-refresh', { workspace, repoPath }),
  gitFileDiff: (workspace, repoPath, filePath, scope) => ipcRenderer.invoke('git-file-diff', { workspace, repoPath, path: filePath, scope }),
  gitRepos: (workspace) => ipcRenderer.invoke('git-repos', { workspace }),
  gitCommitInput: (workspace, repoPath, scope) => ipcRenderer.invoke('git-commit-input', { workspace, repoPath, scope }),
  gitCommit: (workspace, repoPath, message, scope) => ipcRenderer.invoke('git-commit', { workspace, repoPath, message, scope }),
  gitPull: (workspace, repoPath) => ipcRenderer.invoke('git-pull', { workspace, repoPath }),
  gitPush: (workspace, repoPath) => ipcRenderer.invoke('git-push', { workspace, repoPath }),
  gitLog: (workspace, repoPath, options) => ipcRenderer.invoke('git-log', { workspace, repoPath, options }),
  gitCommitFiles: (workspace, repoPath, hash) => ipcRenderer.invoke('git-commit-files', { workspace, repoPath, hash }),
  gitCommitFileDiff: (workspace, repoPath, hash, path, oldPath) => ipcRenderer.invoke('git-commit-file-diff', { workspace, repoPath, hash, path, oldPath }),
  gitBranchCompare: (workspace, repoPath, base, target) => ipcRenderer.invoke('git-branch-compare', { workspace, repoPath, base, target }),
  gitBranchCompareFileDiff: (workspace, repoPath, base, target, path, oldPath) => ipcRenderer.invoke('git-branch-compare-file-diff', { workspace, repoPath, base, target, path, oldPath }),
  gitBranches: (workspace, repoPath) => ipcRenderer.invoke('git-branches', { workspace, repoPath }),
  gitStashes: (workspace, repoPath) => ipcRenderer.invoke('git-stashes', { workspace, repoPath }),
  gitRemotes: (workspace, repoPath) => ipcRenderer.invoke('git-remotes', { workspace, repoPath }),
  gitFetch: (workspace, repoPath) => ipcRenderer.invoke('git-fetch', { workspace, repoPath }),
  gitSwitchBranch: (workspace, repoPath, branch, create) => ipcRenderer.invoke('git-switch-branch', { workspace, repoPath, branch, create }),
  gitStashOp: (workspace, repoPath, action, ref) => ipcRenderer.invoke('git-stash-op', { workspace, repoPath, action, ref }),
  gitDiscard: (workspace, repoPath, paths, expectedDigest) => ipcRenderer.invoke('git-discard', { workspace, repoPath, paths, expectedDigest }),
  gitStage: (workspace, repoPath, paths) => ipcRenderer.invoke('git-stage', { workspace, repoPath, paths }),
  gitUnstage: (workspace, repoPath, paths) => ipcRenderer.invoke('git-unstage', { workspace, repoPath, paths }),
  checkForUpdate: () => ipcRenderer.invoke('check-for-update'),
  installUpdate: () => ipcRenderer.invoke('install-update'),
  onUpdateChecking: (callback) => onIpc('update-checking', callback),
  onDownloadProgress: (callback) => onIpc('download-progress', callback),
  onUpdateAvailable: (callback) => onIpc('update-available', callback),
  onUpdateNotAvailable: (callback) => onIpc('update-not-available', callback),
  onUpdateDownloaded: (callback) => onIpc('update-downloaded', callback),
  onUpdateError: (callback) => onIpc('update-error', callback),
  minimizeWindow: () => ipcRenderer.invoke('window-minimize'),
  maximizeWindow: () => ipcRenderer.invoke('window-maximize'),
  closeWindow: () => ipcRenderer.invoke('window-close'),
  // TopNav 应用菜单（Windows/Linux 原生菜单已移除）：动作 id 由主进程白名单校验
  appMenuAction: (action) => ipcRenderer.invoke('app-menu-action', action),
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  openFeishuAuthWindow: (authUrl, callbackPath) => ipcRenderer.invoke('open-feishu-auth-window', { authUrl, callbackPath }),
  selectDirectory: () => ipcRenderer.invoke('select-directory'),
  openFolder: (folderPath) => ipcRenderer.invoke('open-folder', folderPath),
  openTerminal: (folderPath) => ipcRenderer.invoke('open-terminal', folderPath),
  showItemInFolder: (fullPath) => ipcRenderer.invoke('show-item-in-folder', fullPath),
  openInBrowser: (fullPath) => ipcRenderer.invoke('open-in-browser', fullPath),

  // Tool execution via Streaming WS (called by renderer when server sends tool_execute)
  // approvalHint（V135）为第 8 参：服务端生成的「总是允许」模式提示，透传给审批卡片；旧调用缺省 null
  // shellEnv（2026-12-04）为第 9 参：会话 shell 环境包，主进程按会话缓存后每条命令前注入
  toolExecute: (toolName, args, requestId, workspace, sessionId, needApproval, dangerReason, approvalHint, shellEnv) =>
    ipcRenderer.invoke('tool-execute', { toolName, args, requestId, workspace, sessionId, needApproval, dangerReason, approvalHint: approvalHint ?? null, shellEnv: shellEnv ?? null }),

  // Local tool execution - direct IPC (for renderer-initiated calls)
  localReadFile: (args) => ipcRenderer.invoke('local-read-file', args),
  localReadBytes: (args) => ipcRenderer.invoke('local-read-bytes', args),
  // file_fetch 委托读取（方案 2026-11-18）：workspace + 相对路径，主进程 containment 校验
  localReadWorkspaceBytes: (payload) => ipcRenderer.invoke('local-read-workspace-bytes', payload),
  // LOCAL 文件管理写操作（技术方案 2026-12-28）：workspace 相对路径在主进程 containment 校验后执行。
  localWorkspaceWrite: (payload) => ipcRenderer.invoke('local-workspace-write', payload),
  // delivery_read 委托读取（2026-11-25 send_file 1GB R2）：open / read / close 三段，
  // open 校验路径并返回 size / mtimeMs，read 按 offset 读一片（512KB）。
  localDeliveryOpen: (payload) => ipcRenderer.invoke('local-delivery-open', payload),
  localDeliveryRead: (payload) => ipcRenderer.invoke('local-delivery-read', payload),
  localDeliveryDigest: (payload) => ipcRenderer.invoke('local-delivery-digest', payload),
  localDeliveryClose: (payload) => ipcRenderer.invoke('local-delivery-close', payload),
  // 大文件下载（R6）：票据 URL 交给 Chromium 下载，不进页面内存、不 window.open
  downloadUrl: (url) => ipcRenderer.invoke('download-url', url),
  localWriteFile: (args) => ipcRenderer.invoke('local-write-file', args),
  localEditFile: (args) => ipcRenderer.invoke('local-edit-file', args),

  // Workspace file listing for file references
  listWorkspaceFiles: (workspace, filter, limit) =>
    ipcRenderer.invoke('list-workspace-files', { workspace, filter, limit }),

  // Directory listing for file browser (non-recursive, single level)
  listDirectory: (dirPath, workspace) =>
    ipcRenderer.invoke('list-directory', { dirPath, workspace }),

  // Tool approval — renderer UI, main process waits for response
  onToolApprovalRequest: (callback) => {
    ipcRenderer.on('tool-approval-request', (event, data) => callback(data))
  },
  removeToolApprovalRequestListener: () => {
    ipcRenderer.removeAllListeners('tool-approval-request')
  },
  onToolApprovalDismiss: (callback) => {
    ipcRenderer.on('tool-approval-dismiss', (event, data) => callback(data))
  },
  removeToolApprovalDismissListener: () => {
    ipcRenderer.removeAllListeners('tool-approval-dismiss')
  },
  // 多端审批（技术方案 2026-11-06）：本地卡点击 / 远端回声 / 清理都走这一个解锁入口。
  // alwaysAllow 仅在需要时透传，主进程不消费（规则由服务端按 hint 生成）。
  respondToolApprovalRemote: (requestId, approved, alwaysAllow) =>
    ipcRenderer.invoke('tool-approval-remote-response', { requestId, approved, alwaysAllow: alwaysAllow === true }),

  // Skill sync — renderer triggers, main process downloads & extracts zip
  skillSync: (sessionId, syncUrl, token, workspace, apiBase) =>
    ipcRenderer.invoke('skill-sync', { sessionId, syncUrl, token, workspace, apiBase }),
  onSkillSyncComplete: (callback) => {
    ipcRenderer.on('skill-sync-complete', (event, data) => callback(data))
  },
  removeSkillSyncCompleteListener: () => {
    ipcRenderer.removeAllListeners('skill-sync-complete')
  },

  // MCP — renderer triggers, main process connects & lists tools
  mcpSync: (sessionId, servers) =>
    ipcRenderer.invoke('mcp-sync', { sessionId, servers }),
  mcpClose: (sessionId) =>
    ipcRenderer.invoke('mcp-close', { sessionId }),

  // Local skills in ~/.agents/skills
  listLocalSkills: () => ipcRenderer.invoke('list-local-skills'),
  getLocalSkillDetail: (folderName) => ipcRenderer.invoke('get-local-skill-detail', { folderName }),
  readLocalSkillFiles: (folderName) => ipcRenderer.invoke('read-local-skill-files', { folderName }),

  // Read AGENTS.md from workspace root (for LOCAL mode system prompt injection)
  readAgentsMd: (workspace) => ipcRenderer.invoke('read-agents-md', { workspace }),

  // Terminal (node-pty) — embedded terminal panel
  terminal: {
    create: (options) => ipcRenderer.invoke('terminal:create', options),
    write: (id, data) => ipcRenderer.send('terminal:data', { id, data }),
    resize: (id, cols, rows) => ipcRenderer.send('terminal:resize', { id, cols, rows }),
    kill: (id) => ipcRenderer.invoke('terminal:kill', { id }),
    list: () => ipcRenderer.invoke('terminal:list'),
    onData: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('terminal:data', handler)
      return () => ipcRenderer.removeListener('terminal:data', handler)
    },
    onExit: (callback) => {
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('terminal:exit', handler)
      return () => ipcRenderer.removeListener('terminal:exit', handler)
    },
  },

  // LOCAL attachments (P1) — copy a machine-local file into ~/.mao/attachments/<host>/<sid>/
  localCopyAttachment: (payload) => ipcRenderer.invoke('local-copy-attachment', payload),
  // LOCAL attachment relay (2026-12-29): download staged URL into ~/.mao/attachments/<host>/<sid>/
  localSaveAttachment: (payload) => ipcRenderer.invoke('local-save-attachment', payload),
  // LOCAL text dump — Agent 的 dump_user_messages 经服务端委托走 tool-execute；本桥为备用入口。
  localWriteTextFile: (payload) => ipcRenderer.invoke('local-write-text-file', payload),
  // Electron 32.0 removes File.path; webUtils.getPathForFile (same version) replaces it.
  // Implemented in the preload (a File object cannot cross structured-clone IPC); 28-31 keep
  // using file.path and never call this. Renderer compat: file.path ?? electronAPI.getPathForFile(file).
  getPathForFile: (file) => {
    try {
      const { webUtils } = require('electron')
      if (webUtils && typeof webUtils.getPathForFile === 'function') {
        return webUtils.getPathForFile(file) || ''
      }
    } catch {
      // Electron < 32: webUtils missing — caller falls back to File.path
    }
    return ''
  },

  // Desktop shell (P2/P3) — prefs / shortcut / tray
  // 等待审批任务栏闪烁（批次 29 提案 5）：渲染层发沿信号，flashFrame(false) 复位
  flashFrame: (on) => ipcRenderer.invoke('desktop-flash-frame', on),
  /** 有任务在跑时菜单栏羽毛切到金色书写动画，全部停下后回到单色剪影 */
  desktopTrayActivity: (active) => ipcRenderer.invoke('desktop-tray-activity', !!active),
  /** 羽毛旁的未读完成数，以及单击菜单里的最近会话 */
  desktopTrayMenu: (payload) => ipcRenderer.invoke('desktop-tray-menu', payload),
  desktopPrefsGet: () => ipcRenderer.invoke('desktop-prefs-get'),
  desktopPrefsSet: (patch) => ipcRenderer.invoke('desktop-prefs-set', patch),
  getDeviceInfo: () => ipcRenderer.invoke('device-info-get'),
  desktopShortcutSet: (accel) => ipcRenderer.invoke('desktop-shortcut-set', accel),
  onDesktopShortcutFailed: (callback) => onIpc('desktop-shortcut-failed', callback),
  onTrayNewTask: (callback) => onIpc('tray-new-task', callback),
  onTrayOpenSession: (callback) => onIpc('tray-open-session', callback),
  onTrayFirstCloseHint: (callback) => onIpc('tray-first-close-hint', callback),
  // 会话深链（方案 2026-12-26 §4.3）：主窗当前文档就绪后推送命中的 mao://tasks/{id}；
  // takePendingOpen 由渲染层注册监听后调用一次，取回早于监听到达的链接（无则 null）。
  // 专用通道而非复用 tray-open-session：托盘那条的监听是登录后才注册的，冷启动 / 登录页推送会丢
  onAppOpenSession: (callback) => onIpc('app-open-session', callback),
  takePendingOpen: () => ipcRenderer.invoke('desktop-take-pending-open'),

  // 浏览器直播（方案 2026-11-20 v2 D10）— 画中画窗口 / 直播 Tab 的桥。
  // 帧枢纽在主进程 browserLive.cjs：CLOUD 由 useStreamWS 收帧后 relayEvent 回灌，
  // LOCAL 由主进程直连 sidecar；两侧 renderer（主窗 + 画中画）统一经 onEvent 消费。
  browserLive: {
    getState: () => ipcRenderer.invoke('browser-live-get-state'),
    relayEvent: (msg) => ipcRenderer.send('browser-live-relay', msg),
    stop: (sessionId) => ipcRenderer.send('browser-live-stop', { sessionId }),
    // 会话已删除（租约方案 2026-12-14 §3.2）：主进程向 sidecar 发停止。任务终态不再调用
    sessionEnded: (sessionId, phase) => ipcRenderer.send('browser-live-session-ended', { sessionId, phase }),
    expand: () => ipcRenderer.send('browser-live-expand'),
    // 协作输入（技术方案 2026-11-27 §8）：高频小包逐批 invoke；'unsupported' = LOCAL 旧 sidecar
    input: (sessionId, payload) => ipcRenderer.invoke('browser-live-input', { sessionId, payload }),
    // 协作画质反馈（§16.1 legacy 通道）：低频档位上报，send 即忘。新 renderer 在
    // qualityControl 可用时不再走此路；保留供「新 renderer + 旧壳」发布倾斜（P0-1 范式）
    quality: (sessionId, level) => ipcRenderer.send('browser-live-quality', { sessionId, level }),
    // 画质/帧率控制（常开协作方案 2026-11-28）：透传整个 control 对象（{quality,fps}
    // 双旋钮或 {level} legacy 回退），send 即忘
    qualityControl: (payload) => ipcRenderer.send('browser-live-quality-control', payload),
    // 协作键盘捕获（§7.1）：overlay 聚焦时屏蔽菜单加速键（Cmd+W/Q 等留给远端）
    setCollabKeys: (active) => ipcRenderer.send('browser-live-collab-keys', { active }),
    restore: () => ipcRenderer.send('browser-live-restore'),
    // 收起画中画（仅停止观看）：与关窗同语义，不影响浏览器与 Agent
    hide: () => ipcRenderer.send('browser-live-hide'),
    // 回放读取（V202）：主进程 fs 直读本机 runtime 目录，liveId/seq 由主进程白名单校验
    replayList: (sessionId) => ipcRenderer.invoke('browser-live-replay-list', { sessionId }),
    // 跨会话本机扫描（技术方案 2026-11-27 §6.3）：只传数字时间窗（epoch ms，null = 无界）
    replayListAll: (from, to) => ipcRenderer.invoke('browser-live-replay-list-all', { from, to }),
    replayTimeline: (sessionId, liveId) => ipcRenderer.invoke('browser-live-replay-timeline', { sessionId, liveId }),
    replayFrame: (sessionId, liveId, seq) => ipcRenderer.invoke('browser-live-replay-frame', { sessionId, liveId, seq }),
    onEvent: (callback) => onIpc('browser-live-event', callback),
    onActiveSession: (callback) => onIpc('browser-live-active-session', callback),
    onExpand: (callback) => onIpc('browser-live-expand', callback),
    // CLOUD 停止下行：主进程 → 主窗 renderer，由 useStreamWS 发 browser_live_stop WS 帧
    onStopRelay: (callback) => onIpc('browser-live-stop-relay', callback),
    // CLOUD 协作输入下行（技术方案 2026-11-27）：主进程 → 主窗 renderer 发 browser_live_input WS 帧
    onInputRelay: (callback) => onIpc('browser-live-input-relay', callback),
    // CLOUD 协作画质下行（方案 §16.1）：主进程 → 主窗 renderer 发 browser_live_quality WS 帧
    onQualityRelay: (callback) => onIpc('browser-live-quality-relay', callback),
    // CLOUD 画质/帧率控制下行（常开协作方案 2026-11-28）：主进程 → 主窗 renderer 发
    // browser_live_quality WS 帧（data 为完整 control 对象）
    onQualityControlRelay: (callback) => onIpc('browser-live-quality-control-relay', callback),
    // 按需推流（方案 2026-11-28 §6.3/§6.4）：直播 Tab 观看边沿上报（主窗）；hub 聚合
    //（Tab OR PiP）翻转后经 onWatchRelay 转请本 renderer 发 browser_live_watch WS 帧
    watchSet: (sessionId, watch) => ipcRenderer.send('browser-live-watch-set', { sessionId, watch }),
    onWatchRelay: (callback) => onIpc('browser-live-watch-relay', callback),
  },
})
