<template>
  <div class="git-change-list">
    <!-- 工具栏：中央 Git 管理器传 hideToolbar（标题与子导航「变更 N」重复，整行省掉；撤销全部由面板放到子导航行） -->
    <div v-if="!hideToolbar" class="git-toolbar">
      <div class="git-toolbar-title">
        变更
        <span v-if="!loading" class="git-count">{{ totalPendingCount }}</span>
      </div>
      <div class="git-toolbar-actions">
        <!-- 窄视口 + 检查器上下文（有展开入口）时只留展开按钮，操作移师中央 Git 管理器 -->
        <template v-if="!showExpand || !isMobileDevice()">
          <el-tooltip v-if="!twoStepCommit" :content="commitDisabledReason || '提交代码'" placement="top" :show-after="300">
            <span>
              <button class="git-action-btn" :disabled="!!commitDisabledReason" aria-label="提交代码" @click="$emit('commit')">
                <el-icon :size="14" :class="{ spinning: operation === 'commit' }"><Check /></el-icon>
              </button>
            </span>
          </el-tooltip>
          <el-tooltip v-if="!hideSync" :content="pullDisabledReason || '拉取代码'" placement="top" :show-after="300">
            <span>
              <button class="git-action-btn" :disabled="!!pullDisabledReason" aria-label="拉取代码" @click="$emit('pull')">
                <el-icon :size="14" :class="{ spinning: operation === 'pull' }"><Download /></el-icon>
              </button>
            </span>
          </el-tooltip>
          <el-tooltip v-if="!hideSync" :content="pushDisabledReason || '推送代码'" placement="top" :show-after="300">
            <span>
              <button class="git-action-btn" :disabled="!!pushDisabledReason" aria-label="推送代码" @click="$emit('push')">
                <el-icon :size="14" :class="{ spinning: operation === 'push' }"><Upload /></el-icon>
              </button>
            </span>
          </el-tooltip>
          <button v-if="!hideRefresh" class="git-action-btn" :disabled="loading || !!operation" title="刷新" aria-label="刷新 Git 状态" @click="$emit('refresh')">
            <el-icon :size="14" :class="{ spinning: loading && !operation }"><Refresh /></el-icon>
          </button>
        </template>
        <el-tooltip v-if="allowDiscard && totalPendingCount > 0" :content="discardDisabledReason || '撤销全部未提交改动'" placement="top" :show-after="300">
          <span>
            <button
              class="git-action-btn git-discard-all"
              :disabled="!!discardDisabledReason"
              aria-label="撤销全部未提交改动"
              @click="handleDiscardAll"
            >
              <el-icon :size="14" :class="{ spinning: discarding }"><GitDiscardIcon /></el-icon>
            </button>
          </span>
        </el-tooltip>
        <el-tooltip v-if="showExpand" content="在中央 Tab 打开 Git 管理器" placement="top" :show-after="300">
          <span>
            <button class="git-action-btn" aria-label="打开 Git 管理器" @click="$emit('expand')">
              <el-icon :size="14"><FullScreen /></el-icon>
            </button>
          </span>
        </el-tooltip>
      </div>
    </div>

    <!-- 两步提交（中央 Git 管理器）：提交信息输入框 + LLM 生成 + 提交按钮，替代工具栏的一步 ✓ -->
    <div v-if="twoStepCommit && !error && totalPendingCount > 0" class="git-commit-box">
      <div class="git-commit-input-row">
        <textarea
          class="git-commit-input"
          :value="commitMessage"
          rows="2"
          placeholder="提交信息（可用右上角按钮让 LLM 生成，之后可自由编辑）"
          @input="emit('update:commit-message', ($event.target as HTMLTextAreaElement).value)"
        />
        <el-tooltip :content="generateDisabledReason || 'LLM 生成提交信息'" placement="top" :show-after="300">
          <span class="git-commit-generate-wrap">
            <button class="git-commit-generate" :disabled="!!generateDisabledReason" aria-label="生成提交信息" @click="emit('generate-commit-message')">
              <el-icon :size="14" :class="{ spinning: generating }"><MagicStick /></el-icon>
            </button>
          </span>
        </el-tooltip>
      </div>
      <button class="git-commit-submit" :disabled="!!commitWithMessageDisabledReason" @click="emit('commit-with-message')">
        <el-icon :size="14" :class="{ spinning: committing }"><Check /></el-icon>
        提交
      </button>
    </div>

    <div v-if="error" class="git-state git-error">
      <p>{{ error }}</p>
      <button class="git-retry" @click="$emit('refresh')">重试</button>
    </div>
    <div v-else-if="loading && totalPendingCount === 0" class="git-state">加载中…</div>
    <div v-else-if="totalPendingCount === 0" class="git-state git-empty">
      <span class="git-empty-icon"><el-icon :size="20"><CircleCheck /></el-icon></span>
      <p class="git-empty-title">工作区很干净</p>
      <p class="git-empty-desc">没有待提交的变更</p>
    </div>
    <div v-else class="git-tree">
      <div class="git-tree-inner" role="tree" aria-label="变更文件">
        <!-- 暂存的更改（HEAD → index）：仅暂存区能力可用且本区非空时渲染，永远排在「更改」之前 -->
        <template v-if="stagedSupported && stagedList.length > 0">
          <div class="git-section-header">
            <div class="git-section-title">
              暂存的更改
              <span class="git-count">{{ stagedList.length }}</span>
            </div>
            <div v-if="showStageActions" class="git-section-actions">
              <el-tooltip :content="unstageAllDisabledReason || '取消暂存全部更改'" placement="top" :show-after="300">
                <span>
                  <button
                    class="git-action-btn git-section-action"
                    :disabled="!!unstageAllDisabledReason"
                    aria-label="取消暂存全部更改"
                    :title="unstageAllDisabledReason || '取消暂存全部更改'"
                    @click="$emit('unstage', null)"
                  >
                    <el-icon :size="14" :class="{ spinning: operation === 'unstage' }"><Minus /></el-icon>
                  </button>
                </span>
              </el-tooltip>
            </div>
          </div>
          <GitChangeTreeNode
            v-for="node in stagedTreeRoots"
            :key="node.path"
            :node="node"
            :depth="0"
            :collapsed="collapsedStaged"
            :show-discard="allowDiscard"
            :discard-disabled-reason="discardDisabledReason"
            :stage-action="showStageActions ? 'unstage' : null"
            :stage-disabled-reason="unstageRowDisabledReason"
            @toggle="toggleStagedDir"
            @open-diff="(file) => $emit('open-diff', file)"
            @contextmenu="(payload) => openContextMenu(payload, 'unstage')"
            @discard="discardNode"
            @unstage="handleNodeUnstage"
          />
        </template>
        <!-- 更改（index → 工作区 + 未跟踪）：降级（旧端）时是唯一的单树，不渲染分区标题 -->
        <template v-if="unstagedTreeRoots.length > 0">
          <div v-if="stagedSupported" class="git-section-header">
            <div class="git-section-title">
              更改
              <span class="git-count">{{ files.length }}</span>
            </div>
            <div v-if="showStageActions" class="git-section-actions">
              <el-tooltip :content="stageAllDisabledReason || '暂存全部更改'" placement="top" :show-after="300">
                <span>
                  <button
                    class="git-action-btn git-section-action"
                    :disabled="!!stageAllDisabledReason"
                    aria-label="暂存全部更改"
                    :title="stageAllDisabledReason || '暂存全部更改'"
                    @click="$emit('stage', null)"
                  >
                    <el-icon :size="14" :class="{ spinning: operation === 'stage' }"><Plus /></el-icon>
                  </button>
                </span>
              </el-tooltip>
            </div>
          </div>
          <GitChangeTreeNode
            v-for="node in unstagedTreeRoots"
            :key="node.path"
            :node="node"
            :depth="0"
            :collapsed="collapsedUnstaged"
            :show-discard="allowDiscard"
            :discard-disabled-reason="discardDisabledReason"
            :stage-action="showStageActions && stagedSupported ? 'stage' : null"
            :stage-disabled-reason="stageRowDisabledReason"
            @toggle="toggleUnstagedDir"
            @open-diff="(file) => $emit('open-diff', file)"
            @contextmenu="(payload) => openContextMenu(payload, stagedSupported ? 'stage' : null)"
            @discard="discardNode"
            @stage="handleNodeStage"
          />
        </template>
      </div>
    </div>

    <GitContextMenu
      :visible="ctxMenu.visible"
      :x="ctxMenu.x"
      :y="ctxMenu.y"
      :show-open-in-finder="executionMode !== 'CLOUD' && canOpenInFinder"
      :show-download-actions="executionMode === 'CLOUD'"
      :show-discard="allowDiscard"
      :discard-label="ctxMenu.node?.kind === 'dir' ? '撤销此目录的改动' : '撤销此改动'"
      :stage-action="menuStageAction"
      :stage-label="menuStageLabel"
      @hide="ctxMenu.visible = false"
      @discard="handleContextDiscard"
      @stage="handleContextStage"
      @copy-absolute="handleCopyAbsolute"
      @copy-relative="handleCopyRelative"
      @open-in-finder="handleOpenInFinder"
      @add-to-chat="handleAddToChat"
      @download-file="handleDownloadFile"
    />

    <DownloadLinkDialog
      :visible="downloadDialog.visible"
      :url="downloadDialog.url"
      :file-name="downloadDialog.fileName"
      @close="downloadDialog.visible = false"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, watch } from 'vue'
import { Check, CircleCheck, Download, FullScreen, MagicStick, Minus, Plus, Refresh, Upload } from '@element-plus/icons-vue'
import GitDiscardIcon from '../git/GitDiscardIcon.vue'
import { ElTooltip, ElMessage, ElMessageBox } from 'element-plus'
import type { GitChangedFile, GitOperationType, GitTreeNode } from '../../types/git'
import GitChangeTreeNode from './GitChangeTreeNode.vue'
import GitContextMenu from './GitContextMenu.vue'
import { copyText } from '../../utils/clipboard'
import type { WorkspaceFileProvider } from '../../composables/workspace-file-provider'
import DownloadLinkDialog from '../common/DownloadLinkDialog.vue'
import { isWechatBrowser } from '../../utils/user-agent'
import { isAndroidCapacitor } from '../../utils/capacitor'
import { isMobileDevice } from '../../composables/usePanelLayout'
import {
  buildGitTree,
  collectDirPaths,
  collectPendingPaths,
  collectStageNodePaths,
  collectTreeFilePaths,
  gitDiscardDigest,
  gitDiscardDisabledReason,
  gitPullDisabledReason,
  gitPushDisabledReason,
  gitStageDisabledReason,
  GIT_NODE_PATH_LIMIT,
  type GitStageAction,
} from '../../utils/git-manager'

/** 目录级操作（撤销 / 暂存 / 取消暂存）一次最多提交的路径数（与后端 / Electron 的显式路径上限一致） */
const MAX_NODE_PATHS = GIT_NODE_PATH_LIMIT
/** 目录暂存路径超上限时的统一提示（右键菜单与行内按钮同口径） */
const DIR_TOO_MANY_PATHS_MESSAGE = '该目录改动过多，请使用分区的「暂存全部更改 / 取消暂存全部更改」'

const props = defineProps<{
  /** 未暂存清单（新端 = unstagedFiles；降级（旧端）时仍是旧 files 清单） */
  files: GitChangedFile[]
  /** 暂存清单（HEAD → index）；降级（旧端）时缺省 / 空数组 */
  stagedFiles?: GitChangedFile[]
  /** 新端支持暂存区能力（旧后端 / 旧 Electron 缺失按 false → 单列表降级） */
  stagingSupported?: boolean
  /** 只有中央 Tab 传 true（分组头 / 行内 / 右键的暂存、取消暂存动作）；侧边栏只读不传 */
  showStageActions?: boolean
  loading?: boolean
  error?: string
  hasRemote?: boolean
  hasHead?: boolean
  detachedHead?: boolean
  upstream?: string
  remoteStatusAvailable?: boolean
  remoteStatusError?: string
  aheadCount?: number
  behindCount?: number
  hasCommitsToPush?: boolean
  operation?: GitOperationType | null
  executionMode?: string
  workspace?: string
  repoPath?: string
  provider?: WorkspaceFileProvider | null
  /** 侧边栏 Git 页签展示「展开到中央 Tab」按钮；中央大 Tab 自身不展示 */
  showExpand?: boolean
  /** 中央 Git 管理器：顶部状态条已有刷新入口（含 fetch），工具栏 ↻ 隐藏避免重复；侧边栏不传，默认展示 */
  hideRefresh?: boolean
  /** 中央 Git 管理器：拉取 / 推送已上移到顶部状态条，工具栏不再重复；侧边栏不传，默认展示 */
  hideSync?: boolean
  /** 中央 Git 管理器两步提交：显示提交信息框并隐藏工具栏 ✓；侧边栏不传，保持一步提交 */
  twoStepCommit?: boolean
  /** 中央 Git 管理器：整行工具栏不渲染（标题与子导航「变更 N」重复）；撤销全部改由面板放在子导航行 */
  hideToolbar?: boolean
  /** 提交信息输入框内容（草稿由父级持有，切仓库 / 提交成功后清空） */
  commitMessage?: string
  /** LLM 生成提交信息中（✨ 旋转态） */
  generating?: boolean
  /** 两步提交进行中（提交按钮旋转态） */
  committing?: boolean
  /** 中央 Git 管理器：显示「撤销全部」、文件行撤销按钮和右键撤销项；侧边栏不传 */
  allowDiscard?: boolean
  /** 撤销进行中（撤销按钮旋转态，提交 / 生成一并禁用） */
  discarding?: boolean
  /** 当前会话 Agent 正在运行：确认框追加风险提示，不禁用撤销 */
  agentRunning?: boolean
}>()

const emit = defineEmits<{
  refresh: []
  commit: []
  pull: []
  push: []
  'update:commit-message': [message: string]
  'generate-commit-message': []
  'commit-with-message': []
  'open-diff': [file: GitChangedFile]
  'add-file-to-chat': [filePath: string]
  expand: []
  /** 用户确认后发出：paths 为 null = 全部（附确认清单摘要），否则只撤这些文件 */
  discard: [paths: string[] | null, expectedDigest?: string]
  /** 暂存 / 取消暂存：paths 为 null = 全部，否则只操作这些文件（暂存区能力可用时才发出） */
  stage: [paths: string[] | null]
  unstage: [paths: string[] | null]
}>()

const canOpenInFinder = computed(() => typeof window !== 'undefined' && !!window.electronAPI?.showItemInFolder)

const ctxMenu = reactive({
  visible: false,
  x: 0,
  y: 0,
  node: null as GitTreeNode | null,
  /** 右键来源分区对应的暂存动作：'stage' = 未暂存区 / 'unstage' = 暂存区；降级模式为 null */
  stageAction: null as GitStageAction | null,
})

const downloadDialog = reactive({
  visible: false,
  url: '',
  fileName: '',
})

/** 同一节点对象在两区树里各自触发右键，来源分区不能从 node 推断，必须由触发处带进来。 */
function openContextMenu(payload: { node: GitTreeNode; x: number; y: number }, stageAction: GitStageAction | null) {
  ctxMenu.x = payload.x
  ctxMenu.y = payload.y
  ctxMenu.node = payload.node
  ctxMenu.stageAction = stageAction
  ctxMenu.visible = true
}

/** 右键菜单的暂存项：仅中央可操作模式且暂存区能力可用时展示（侧边栏 / 降级不出现） */
const menuStageAction = computed<GitStageAction | null>(() =>
  props.showStageActions && stagedSupported.value ? ctxMenu.stageAction : null,
)

const menuStageLabel = computed(() => {
  const isDir = ctxMenu.node?.kind === 'dir'
  if (menuStageAction.value === 'stage') return isDir ? '暂存此目录的更改' : '暂存此改动'
  if (menuStageAction.value === 'unstage') return isDir ? '取消暂存此目录的更改' : '取消暂存此改动'
  return ''
})

function getAbsolutePath(nodePath: string): string {
  if (!props.workspace) return nodePath
  // 使用与 FileTree 相同的路径解析逻辑
  const isAbsolutePath = (filePath: string): boolean => {
    const normalized = filePath.replace(/\\/g, '/')
    return /^[a-zA-Z]:/.test(normalized) || normalized.startsWith('/')
  }

  if (isAbsolutePath(nodePath)) return nodePath
  const sep = props.workspace.includes('\\') ? '\\' : '/'
  return props.workspace.replace(/[\\/]+$/, '') + sep + nodePath.replace(/^[\\/]+/, '')
}

function handleCopyAbsolute() {
  if (!ctxMenu.node) return
  const path = ctxMenu.node.kind === 'file' ? ctxMenu.node.file.path : ctxMenu.node.path
  copyText(getAbsolutePath(path))
}

function handleCopyRelative() {
  if (!ctxMenu.node) return
  const path = ctxMenu.node.kind === 'file' ? ctxMenu.node.file.path : ctxMenu.node.path
  copyText(path)
}

function handleOpenInFinder() {
  if (!ctxMenu.node) return
  if (!canOpenInFinder.value) {
    ElMessage.info('当前环境不支持在文件管理器中打开')
    return
  }
  const path = ctxMenu.node.kind === 'file' ? ctxMenu.node.file.path : ctxMenu.node.path
  const absPath = getAbsolutePath(path)
  window.electronAPI?.showItemInFolder?.(absPath)
}

function handleAddToChat() {
  if (!ctxMenu.node) return
  const path = ctxMenu.node.kind === 'file' ? ctxMenu.node.file.path : ctxMenu.node.path
  emit('add-file-to-chat', path)
}

async function handleDownloadFile() {
  const node = ctxMenu.node
  if (!node || node.kind !== 'file') return
  if (!props.provider?.downloadFile) {
    ElMessage.warning('当前模式不支持下载')
    return
  }
  try {
    const relativePath = props.repoPath
      ? `${props.repoPath.replace(/[\\/]+$/, '')}/${node.file.path.replace(/^[\\/]+/, '')}`
      : node.file.path
    const result = await props.provider.downloadFile(relativePath, node.name)
    if (result.ok) {
      if ((isWechatBrowser() || isAndroidCapacitor()) && result.url) {
        // 微信浏览器和安卓 WebView 可能阻止 Blob 自动下载，显示可鉴权的下载链接
        downloadDialog.url = result.url
        downloadDialog.fileName = node.name
        downloadDialog.visible = true
      } else {
        ElMessage.success(`已触发下载：${node.name}`)
      }
    } else {
      ElMessage.error(result.error || '下载失败')
      // 如果有URL，显示下载链接对话框
      if (result.url) {
        downloadDialog.url = result.url
        downloadDialog.fileName = node.name
        downloadDialog.visible = true
      }
    }
  } catch (e: any) {
    ElMessage.error(e?.message || '下载失败')
  }
}

/** 暂存清单：降级（旧端）恒为空数组；新端为 unstaged/list 之一 */
const stagedList = computed<GitChangedFile[]>(() =>
  props.stagingSupported === true ? (props.stagedFiles ?? []) : [],
)
const stagedSupported = computed(() => props.stagingSupported === true)

/**
 * 当前待处理路径并集（两区去重、排序）：空态、提交 / 生成 / 撤销全部按钮的出现与禁用、
 * 撤销摘要都按这份并集判断，取代过去只看旧 files.length 的口径。
 * 降级态 stagedFiles 为空，并集等于 files 本身。
 */
const pendingPaths = computed<string[]>(() => collectPendingPaths(stagedList.value, props.files ?? []))

const totalPendingCount = computed(() => pendingPaths.value.length)

/**
 * 暂存 / 取消暂存入口的禁用原因（分组头、行内按钮、右键菜单共用同一口径，底层走 gitStageDisabledReason）。
 * 返回空串表示可点。
 */
function stagingDisabledReason(action: GitStageAction, hasFiles: boolean): string {
  // 提交 / 生成 / 撤销进行中（commit-with-message 不在 operation 透传范围内，靠 committing 兜住）
  if (props.discarding) return '撤销进行中'
  if (props.committing) return '提交进行中'
  if (props.generating) return '正在生成提交信息…'
  return gitStageDisabledReason(
    {
      operation: props.operation,
      loading: props.loading,
      error: props.error,
      stagingSupported: stagedSupported.value,
      hasFiles,
    },
    action,
  )
}

const stageAllDisabledReason = computed(() =>
  stagingDisabledReason('stage', (props.files ?? []).length > 0),
)
const unstageAllDisabledReason = computed(() => stagingDisabledReason('unstage', stagedList.value.length > 0))
/** 行内按钮与分组头同一口径（行内目标始终有文件，hasFiles 恒真） */
const stageRowDisabledReason = computed(() => stagingDisabledReason('stage', true))
const unstageRowDisabledReason = computed(() => stagingDisabledReason('unstage', true))

const commitDisabledReason = computed(() => {
  if (props.operation) return 'Git 操作进行中'
  if (props.loading) return '正在读取 Git 状态'
  if (props.error) return 'Git 状态不可用'
  if (totalPendingCount.value === 0) return '没有待提交的变更'
  return ''
})

/** ✨ 生成：没有可生成的变更时按钮上直接说明原因 */
const generateDisabledReason = computed(() => {
  if (props.generating) return '正在生成提交信息…'
  if (props.committing) return '提交进行中'
  if (props.discarding) return '撤销进行中'
  if (props.operation) return 'Git 操作进行中'
  if (props.loading) return '正在读取 Git 状态'
  if (props.error) return 'Git 状态不可用'
  if (totalPendingCount.value === 0) return '没有待提交的变更'
  return ''
})

/** 提交按钮：输入框为空时禁用（消息内容不限定格式，只查非空） */
const commitWithMessageDisabledReason = computed(() => {
  if (props.committing) return '提交进行中'
  if (props.generating) return '正在生成提交信息…'
  if (props.discarding) return '撤销进行中'
  if (props.operation) return 'Git 操作进行中'
  if (props.loading) return '正在读取 Git 状态'
  if (props.error) return 'Git 状态不可用'
  if (totalPendingCount.value === 0) return '没有待提交的变更'
  if (!(props.commitMessage ?? '').trim()) return '请先填写提交信息'
  return ''
})

const discardDisabledReason = computed(() =>
  gitDiscardDisabledReason({
    discarding: props.discarding,
    committing: props.committing,
    generating: props.generating,
    operation: props.operation,
    loading: props.loading,
    error: props.error,
    fileCount: totalPendingCount.value,
  }),
)

async function confirmDiscard(message: string): Promise<boolean> {
  const warning = props.agentRunning ? 'Agent 正在运行，可能仍在修改这些文件。' : ''
  try {
    await ElMessageBox.confirm(`${message}${warning}`, '撤销改动', {
      type: 'warning',
      confirmButtonText: '撤销',
      cancelButtonText: '取消',
    })
    return true
  } catch {
    return false
  }
}

/** 撤销全部：在点击时快照两区并集清单，确认后把这份快照的摘要交给服务端核对 */
async function handleDiscardAll() {
  if (discardDisabledReason.value) return
  const paths = pendingPaths.value
  const confirmed = await confirmDiscard(
    `将撤销全部 ${paths.length} 个文件的未提交改动。已跟踪文件回到最近一次提交，未跟踪的新文件会被删除。此操作无法恢复。`,
  )
  if (!confirmed) return
  emit('discard', null, await gitDiscardDigest(paths))
}

async function discardNode(node: GitTreeNode) {
  if (discardDisabledReason.value) {
    ElMessage.warning(discardDisabledReason.value)
    return
  }
  if (node.kind === 'file') {
    const scopeNote = node.file.staged ? '（含已暂存内容，暂存区与工作区一起清除）' : ''
    if (await confirmDiscard(`将撤销「${node.file.path}」的未提交改动${scopeNote}。此操作无法恢复。`)) {
      emit('discard', [node.file.path])
    }
    return
  }
  const paths = collectTreeFilePaths(node)
  if (paths.length === 0) return
  if (paths.length > MAX_NODE_PATHS) {
    ElMessage.warning('该目录改动过多，请使用撤销全部')
    return
  }
  if (await confirmDiscard(`将撤销该目录下 ${paths.length} 个文件的未提交改动（含已暂存与未暂存内容，两区一起清除）。此操作无法恢复。`)) {
    emit('discard', paths)
  }
}

function handleContextDiscard() {
  if (ctxMenu.node) void discardNode(ctxMenu.node)
}

/** 行内 / 右键暂存动作要提交的路径：文件取自身，目录收齐子树文件；空 / 超上限返回 null。 */
function collectNodeStagePaths(node: GitTreeNode): string[] | null {
  const { paths, tooMany } = collectStageNodePaths(node, MAX_NODE_PATHS)
  if (paths.length === 0) return null
  if (tooMany) {
    ElMessage.warning(DIR_TOO_MANY_PATHS_MESSAGE)
    return null
  }
  return paths
}

/** 行内暂存 / 取消暂存：文件行发单路径，目录行发子树全部文件路径 */
function handleNodeStage(node: GitTreeNode) {
  if (stageRowDisabledReason.value) {
    ElMessage.warning(stageRowDisabledReason.value)
    return
  }
  const paths = collectNodeStagePaths(node)
  if (paths) emit('stage', paths)
}

function handleNodeUnstage(node: GitTreeNode) {
  if (unstageRowDisabledReason.value) {
    ElMessage.warning(unstageRowDisabledReason.value)
    return
  }
  const paths = collectNodeStagePaths(node)
  if (paths) emit('unstage', paths)
}

/**
 * 右键菜单的暂存 / 取消暂存：文件按自身路径；目录收齐子树文件路径（服务端只认文件路径），
 * 取消暂存由服务端把重命名条目的 oldPath 一并 reset。
 */
function handleContextStage() {
  const action = menuStageAction.value
  const node = ctxMenu.node
  if (!action || !node) return
  const disabledReason = action === 'stage' ? stageAllDisabledReason.value : unstageAllDisabledReason.value
  if (disabledReason) {
    ElMessage.warning(disabledReason)
    return
  }
  const paths = collectNodeStagePaths(node)
  if (!paths) return
  emitStage(action, paths)
}

/** emit 重载按事件名分派：动作是联合类型，不能直接把 union 当 emit 事件名传入 */
function emitStage(action: GitStageAction, paths: string[]) {
  if (action === 'stage') emit('stage', paths)
  else emit('unstage', paths)
}

/** 拉取 / 推送禁用原因与中央 Git 管理器顶部状态条同一口径（utils/git-manager），避免两处漂移 */
const pullDisabledReason = computed(() => gitPullDisabledReason(props))
const pushDisabledReason = computed(() => gitPushDisabledReason(props))

/** 折叠目录集合：暂存区 / 未暂存区各自持有，避免同目录名在两区联动折叠（默认全部展开） */
const collapsedStaged = reactive(new Set<string>())
const collapsedUnstaged = reactive(new Set<string>())

const stagedTreeRoots = computed(() => buildGitTree(stagedList.value))
const unstagedTreeRoots = computed(() => buildGitTree(props.files ?? []))

function pruneCollapsed(collapsedSet: Set<string>, roots: GitTreeNode[]) {
  const valid = new Set<string>()
  collectDirPaths(roots, valid)
  for (const path of [...collapsedSet]) {
    if (!valid.has(path)) collapsedSet.delete(path)
  }
}

watch(stagedTreeRoots, (roots) => pruneCollapsed(collapsedStaged, roots))
watch(unstagedTreeRoots, (roots) => pruneCollapsed(collapsedUnstaged, roots))

function toggleDir(collapsedSet: Set<string>, path: string) {
  if (collapsedSet.has(path)) collapsedSet.delete(path)
  else collapsedSet.add(path)
}

function toggleStagedDir(path: string) {
  toggleDir(collapsedStaged, path)
}

function toggleUnstagedDir(path: string) {
  toggleDir(collapsedUnstaged, path)
}

/**
 * 「撤销全部」按钮在中央 Git 管理器里位于子导航行（hideToolbar 时工具栏整行不渲染）：
 * 面板通过 ref 触发这里同一套「确认 → 摘要 → discard」流程，不在面板侧复制一份。
 */
defineExpose({ discardAll: handleDiscardAll })

// buildGitTree / collectDirPaths 已下沉至 utils/git-manager.ts（与分支对比视图共用同一树实现）。
</script>

<style scoped>
.git-change-list {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.git-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border-bottom: 1px solid var(--aw-divider-soft);
  flex-shrink: 0;
}

.git-toolbar-title {
  /* 侧栏用 GitChangeList 时 --git-fs-* 未定义，此前全走 12px 兜底；字距 0.04em 也是全项目孤例 */
  font-size: var(--git-fs-meta, var(--aw-text-fine));
  font-weight: 600;
  color: var(--panel-muted);
  letter-spacing: var(--aw-tracking);
  display: flex;
  align-items: center;
  gap: 6px;
}

/* 计数胶囊与左栏 .count-pill 同款（灰底 + muted + 等宽数字） */
.git-count {
  min-width: 18px;
  padding: 0 6px;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-hover);
  font-size: var(--aw-text-micro);
  font-weight: 550;
  line-height: 16px;
  text-align: center;
  color: var(--panel-muted);
  font-variant-numeric: tabular-nums;
}

.git-toolbar-actions {
  display: flex;
  align-items: center;
  flex-shrink: 0;
}

.git-action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--aw-btn-height);
  height: var(--aw-btn-height);
  border: none;
  border-radius: var(--panel-row-radius);
  background: transparent;
  color: var(--panel-muted);
  cursor: pointer;
  transition: color var(--aw-motion-fast) ease, background var(--aw-motion-fast) ease;
}

.git-action-btn:hover:not(:disabled) {
  background: var(--panel-hover);
  color: var(--panel-ink);
}

.git-action-btn:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--aw-primary-ring);
}

.git-action-btn:disabled {
  opacity: 0.38;
  cursor: default;
}

.spinning {
  animation: git-spin 0.8s linear infinite;
}

@keyframes git-spin {
  to { transform: rotate(360deg); }
}

.git-commit-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--aw-divider-soft);
  flex-shrink: 0;
}

.git-commit-input-row {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 6px;
}

.git-commit-input {
  flex: 1;
  min-width: 0;
  min-height: 52px;
  padding: 8px 44px 8px 12px; /* 右侧为框内右上角悬浮的 ✨ 按钮预留 */
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface-pearl);
  color: var(--aw-ink);
  font-family: inherit;
  font-size: var(--git-fs-row, 13px);
  line-height: 1.6;
  resize: vertical;
  transition: border-color 0.15s, box-shadow 0.15s, background-color 0.15s;
}

.git-commit-input::placeholder {
  color: var(--aw-ink-muted-40);
}

.git-commit-input:focus {
  outline: none;
  border-color: var(--aw-primary);
  background: var(--aw-surface);
  box-shadow: 0 0 0 3px var(--aw-primary-ring);
}

/* tooltip 以 span 为锚点：绝对定位加在包裹层上，避免锚点漂到输入框右缘 */
.git-commit-generate-wrap {
  position: absolute;
  top: 6px;
  right: 8px;
  z-index: 1;
  display: inline-flex;
}

.git-commit-generate {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: var(--aw-radius-sm);
  background: var(--aw-primary-soft);
  color: var(--aw-primary);
  cursor: pointer;
  transition: background-color 0.15s;
}

.git-commit-generate:hover:not(:disabled) {
  background: var(--aw-primary-hover);
  color: var(--aw-primary);
}

.git-commit-generate:disabled {
  opacity: 0.38;
  cursor: default;
}

.git-action-btn.git-discard-all:hover:not(:disabled) {
  color: var(--aw-danger);
}

.git-commit-submit {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 28px;
  padding: 0 14px;
  border: none;
  border-radius: var(--aw-radius-sm);
  background: var(--aw-primary);
  color: var(--aw-on-primary);
  font-size: var(--git-fs-meta, 12px);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08), inset 0 1px 0 rgba(255, 255, 255, 0.12);
  cursor: pointer;
  transition: filter 0.15s, opacity 0.15s;
}

.git-commit-submit:hover:not(:disabled) {
  filter: brightness(1.08);
}

.git-commit-submit:disabled {
  opacity: 0.4;
  box-shadow: none;
  cursor: default;
}

.git-state {
  padding: 24px 16px;
  text-align: center;
  color: var(--panel-muted);
  font-size: var(--git-fs-row, var(--aw-text-caption));
}

/* 错误态此前与「加载中…」同为灰字，仅靠文案区分：补语义色 + 描边卡片 */
.git-state.git-error {
  margin: 12px;
  padding: 16px;
  border: 1px solid var(--panel-line);
  border-radius: var(--aw-radius-sm);
  background: var(--panel-red-soft);
  color: var(--panel-red);
}

.git-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 48px 16px;
  max-height: 260px;
}

.git-empty-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  margin-bottom: 8px;
  border-radius: 50%;
  background: color-mix(in srgb, var(--aw-success) 10%, transparent);
  box-shadow: 0 0 0 6px color-mix(in srgb, var(--aw-success) 5%, transparent);
  color: var(--aw-success);
}

.git-empty-title {
  margin: 0;
  font-size: var(--git-fs-row, var(--aw-text-caption));
  font-weight: 600;
  color: var(--panel-ink);
}

.git-empty-desc {
  margin: 0;
  font-size: var(--git-fs-meta, var(--aw-text-fine));
  color: var(--panel-muted);
}

.git-error p {
  margin: 0 0 8px;
}

.git-retry {
  border: none;
  background: transparent;
  color: var(--panel-red);
  cursor: pointer;
  font-size: var(--git-fs-meta, var(--aw-text-fine));
  font-weight: 500;
  text-decoration: underline;
}

.git-tree {
  overflow: auto;
  flex: 1;
  min-height: 0;
  padding: 4px 0;
}

.git-tree-inner {
  width: 100%;
  padding: 0 4px;
}

/* 两分区标题行（暂存的更改 / 更改）：标题 + 计数胶囊 + 暂存动作按钮 */
.git-section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 8px 6px 4px 10px;
  flex-shrink: 0;
}

.git-section-title {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: var(--git-fs-meta, var(--aw-text-fine));
  font-weight: 600;
  color: var(--panel-muted);
  letter-spacing: var(--aw-tracking);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.git-section-actions {
  display: flex;
  align-items: center;
  flex-shrink: 0;
}

.git-section-actions > span {
  display: inline-flex;
}

[data-theme="dark"] .git-toolbar {
  border-bottom-color: var(--aw-hairline);
}

[data-theme="dark"] .git-commit-box {
  border-bottom-color: var(--aw-hairline);
}

[data-theme="dark"] .git-action-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.06);
}
</style>
