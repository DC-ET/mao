import type { FileChange } from './chat'

export interface FileNode {
  name: string
  path: string          // relative to workspace
  isDirectory: boolean
  isSymlink?: boolean
  /** 团队经验挂载及其内容：可浏览，不能在文件管理里改 */
  readOnly?: boolean
  size?: number
  mtime?: number        // epoch ms；目录列表提供（本地 IPC 恒有，CLOUD 由后端 mtimeMs 提供），搜索接口不返回
  children?: FileNode[]
  expanded?: boolean
  error?: string
}

/** 文件管理器的本地偏好：视图模式与排序，跨会话/刷新保留 */
export interface FileManagerPrefs {
  viewMode: 'grid' | 'list'
  sortBy: 'name' | 'size' | 'mtime'
  sortOrder: 'asc' | 'desc'
}

/** 边路任务创建时的上下文继承方式：不继承 / 主会话摘要 / Fork 主会话（复制主会话历史消息） */
export type SideTaskContextMode = 'none' | 'summary' | 'fork'

/** 分叉来源：messageId 是被点击那一轮的助手最终回复 id（即切点），label 是该轮的来源摘录 */
export interface SideTaskForkSource {
  messageId: string
  label: string
}

export interface Tab {
  id: string            // 'chat' for chat tab, relative path for file tabs
  type: 'chat' | 'file' | 'diff' | 'side_task' | 'subagent' | 'trace' | 'file_manager' | 'git' | 'workspace_overview' | 'browser_live'
  title: string
  filePath?: string     // relative path within workspace
  fileChange?: FileChange
  /** Diff 快照打开时的文件引用修订号。之后的实时变更不会改这份快照。 */
  quoteRevision?: number
  version?: number      // increment on each re-open to force remount
  /** 边路任务 / 子代理子会话 ID（type === 'side_task' | 'subagent'） */
  sideSessionId?: number
  /** 轨迹 Tab 展示的会话 ID（type === 'trace'）：主会话自身，或某个边路 / 子代理会话 */
  traceSessionId?: string
  /**
   * 浏览器直播 Tab 观看的会话 ID（type === 'browser_live'）。
   * 缺省（旧 Tab / 画中画放大）跟随「最近活跃直播」；由 chip 打开时写死点击会话，
   * 避免点了 A 会话的入口却看到 B 会话的画面。
   */
  browserLiveSessionId?: number
  /** 创建入口预置的上下文继承方式（占位 Tab 有意义：SideChatPanel 首条消息发出前展示并生效） */
  contextMode?: SideTaskContextMode
  /** 分叉来源（占位 Tab 有意义：首条消息发出时随 create_side_session 一起上报，之后不再变化） */
  forkFrom?: SideTaskForkSource
  /**
   * 本次创建的来源会话 id（占位 Tab 有意义，创建成功后作废）。
   * 缺省 = 主会话；从边路任务发起 fork 时为该边路会话 id（新边路的父会话）。
   * 同时用于 side_session_created 事件的占位精确匹配，防止跨会话错配。
   */
  sourceSessionId?: number
  /**
   * 工作区总览打开的文件管理，以及从那里打开的文件：该目录的绝对路径。
   * 缺省表示当前会话工作区。
   */
  workspaceRoot?: string
  /**
   * Agent 发送文件（send_file）的会话副本 URL：存在时文件预览走远端 URL provider，
   * 不与工作区相对路径混用。
   */
  deliveryUrl?: string
  deliveryMime?: string
/** 快照字节数（send_file 投递）：预览超过 20MB 时只提示下载，不 arrayBuffer 整份。 */
  deliveryBytes?: number
  /** 快照 id（send-file ref）：下载时换短时票据，不把 JWT 放进 URL。 */
  deliveryFileId?: string
  /**
   * 从检查器摘要点某个子仓库打开 Git Tab 时的选中请求。
   * nonce 每次点击加一，同一个仓库再点一次也会重新选中。
   */
  gitRepoFocus?: { path: string; nonce: number }
}

export interface SessionTabState {
  tabs: Tab[]           // file tabs + side_task tabs only (chat tab is implicit)
  activeTabId: string   // 'chat' or file/side_task tab id
}
