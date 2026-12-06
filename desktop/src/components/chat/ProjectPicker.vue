<template>
  <div class="project-picker" :class="{ 'is-mobile': isMobile }">
    <div class="pp-body">
      <div class="pp-title">项目</div>

      <!-- 项目列表未就绪：骨架占位，不渲染任何会跳变的选项（技术方案 2026-12-05 §5.6） -->
      <template v-if="cloudProjects == null">
        <div class="pp-skeleton" aria-hidden="true"></div>
        <div class="pp-skeleton" aria-hidden="true"></div>
        <div class="pp-skeleton" aria-hidden="true"></div>
      </template>

      <!-- 显式预填工作区（总览「用于新任务」带入的目录）：只读展示 + 改选出口，
           避免面板选择与将要落点的显式路径两套口径打架（§4.8）。
           通道工作区例外：列表选中通道条目会路径配对写入 workspace 且带 key，
           那是选择器的正常产物而非显式预填；通道路径但无 key 是通道预填，仍锁定。 -->
      <div v-else-if="explicitWorkspace" class="pp-explicit-wrap">
        <div class="pp-explicit">
          <el-icon :size="14"><FolderOpened /></el-icon>
          <span class="pp-explicit-name">{{ explicitWorkspaceLabel }}</span>
          <span class="pp-explicit-sub">已指定工作区</span>
        </div>
        <button type="button" class="pp-explicit-reset" @click="clearExplicitWorkspace">改选其他项目</button>
      </div>

      <template v-else>
        <!-- 搜索框仅在项目 ≥5 个时出现（§4.2） -->
        <el-input
          v-if="showSearch"
          v-model="search"
          :prefix-icon="Search"
          placeholder="搜索项目"
          :size="fieldSize"
          clearable
          class="pp-search"
        />

        <div class="pp-list">
          <button
            v-for="p in filteredProjects"
            :key="cloudProjectOptionValue(p)"
            type="button"
            class="pp-item"
            :class="{ on: source === 'existing' && p === selectedProject }"
            :aria-pressed="source === 'existing' && p === selectedProject"
            @click="pickProject(p)"
          >
            <!-- 工作区头像：与任务面板分组同一事实源（自定义头像 > 通道品牌 > 云端图标），审查追加项 -->
            <span class="pp-avatar" :class="`tone-${avatarTone(workspaceGroupKey(p))}`">
              <img v-if="workspaceAvatarUrl(p)" class="pp-avatar-img" :src="workspaceAvatarUrl(p)" alt="" />
              <img v-else-if="workspaceIconKind(p) === 'feishu'" class="pp-avatar-brand" :src="feishuLogo" alt="" />
              <img v-else-if="workspaceIconKind(p) === 'dingtalk'" class="pp-avatar-brand" :src="dingtalkLogo" alt="" />
              <svg v-else class="pp-avatar-icon" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M17.5 19H7a4 4 0 0 1-.5-8A5.5 5.5 0 0 1 17 9.5a3.5 3.5 0 0 1 .5 9.5Z" />
              </svg>
            </span>
            <span class="pp-item-name">{{ projectLabel(p) }}</span>
            <span class="pp-item-meta">{{ cloudProjectSessionCount(p) }}</span>
          </button>
          <div v-if="!filteredProjects.length" class="pp-item pp-item-empty">
            <!-- 零项目与搜索无结果分开提示：前者引导走下方动作钮 -->
            <span>{{ cloudProjects && cloudProjects.length === 0 ? '还没有云端项目，用下方按钮新建' : '没有匹配的项目' }}</span>
          </div>
          <!-- 「不关联项目」是列表里的固定一项：四个入口恒定存在（§4.2）。
               新建表单展开时高亮让位给动作钮，避免两个入口同时亮起 -->
          <button
            type="button"
            class="pp-item pp-item-temp"
            :class="{ on: source === 'temp' && !newActive }"
            :aria-pressed="source === 'temp' && !newActive"
            @click="pickTemp"
          >
            <span class="pp-item-name">不关联项目</span>
            <span class="pp-item-meta">临时工作区</span>
          </button>
        </div>

        <div class="pp-actions">
          <button
            type="button"
            class="pp-action"
            :class="{ on: newActive }"
            @click="chooseNew"
          >
            <el-icon :size="12"><Plus /></el-icon> 新建项目
          </button>
          <button
            type="button"
            class="pp-action"
            :class="{ on: source === 'git' }"
            @click="chooseGit"
          >
            <el-icon :size="12"><Connection /></el-icon> 从 Git 克隆
          </button>
        </div>

        <!-- 行内展开：新建项目名（即时校验，错误出现在决策点 P0-3） -->
        <div v-if="newActive" class="pp-inline">
          <el-input
            :model-value="cloudProjectKey"
            placeholder="项目名（字母、数字、下划线、连字符）"
            :size="fieldSize"
            clearable
            @update:model-value="(v: string) => emit('update:cloudProjectKey', v || '')"
          />
          <p v-if="nameError" class="pp-msg err" role="status">{{ nameError }}</p>
          <p v-else-if="nameDup" class="pp-msg warn" role="status">已存在同名项目「{{ nameDup }}」，将直接复用其中的文件</p>
          <p v-else class="pp-msg ok" role="status">可用，将新建项目目录</p>
        </div>

        <!-- 行内展开：Git 地址 + 分支。重名不自动降级，由用户显式选择（§4.3/§9.1-2） -->
        <div v-else-if="source === 'git'" class="pp-inline">
          <GitCloneUrlField
            :model-value="gitCloneUrl"
            :size="fieldSize"
            @update:model-value="v => emit('update:gitCloneUrl', v || '')"
          />
          <el-input
            :model-value="gitBranch"
            placeholder="分支（可选）"
            :size="fieldSize"
            clearable
            @update:model-value="(v: string) => emit('update:gitBranch', v || '')"
          />
          <template v-if="gitCollides">
            <p class="pp-msg err" role="status">已有同名项目「{{ gitSlug }}」，直接克隆会因目录非空而失败，请选择：</p>
            <div class="pp-choice">
              <button type="button" class="pp-choice-btn" :class="{ on: gitChoice === 'reuse' }" @click="reuseExistingProject">复用已有项目</button>
              <button type="button" class="pp-choice-btn" :class="{ on: gitChoice === 'clone' }" @click="gitChoice = 'clone'">仍然克隆</button>
            </div>
            <p v-if="gitChoice === 'reuse'" class="pp-msg ok" role="status">将复用已有项目「{{ gitSlug }}」，不重新克隆</p>
            <p v-else-if="gitChoice === 'clone'" class="pp-msg warn" role="status">仍然克隆：目录「{{ gitSlug }}」非空，后端 clone 会失败</p>
          </template>
          <p v-else-if="gitSlug" class="pp-msg ok" role="status">将克隆到项目「{{ gitSlug }}」</p>
          <!-- 浅克隆说明常驻（§8）：URL 为空 / 非法时也要让用户在提交前看到成本 -->
          <p class="pp-msg dim">仅克隆指定分支的最新一次提交（--depth 1），不含历史；需要完整历史可在会话内 git fetch --unshallow</p>
        </div>
      </template>
    </div>

    <WorkspaceSummary class="pp-footer" :head="summary.head" :name="summary.name" :path="summary.path" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Connection, FolderOpened, Plus, Search } from '@element-plus/icons-vue'
import type { CloudProject } from '../../stores/session'
import type { CloudProjectOption, GroupIconKind } from '../../utils/cloud-project'
import {
  channelGroupKey,
  channelWorkspaceLabel,
  cloudProjectOptionLabel,
  cloudProjectOptionValue,
  cloudProjectSessionCount,
  extractGitRepoSlug,
  findCloudProjectOption,
  groupIconKind,
  isChannelWorkspacePath,
  shortWorkspacePath,
  validateProjectSlug,
  validateHttpsGitUrl,
  workspaceTailLabel,
} from '../../utils/cloud-project'
import { resolveAvatarUrl } from '../../utils/avatar'
import { avatarTone } from '../task/sidebarVisual'
import feishuLogo from '../../assets/feishu-logo.svg'
import dingtalkLogo from '../../assets/dingtalk-logo.svg'
import { useTaskPanelPrefs } from '../../composables/useTaskPanelPrefs'
import GitCloneUrlField from './GitCloneUrlField.vue'
import WorkspaceSummary from './WorkspaceSummary.vue'

/**
 * 项目选择器（技术方案 2026-12-05 §4）：列表 + 固定项「不关联项目」+ 并排动作
 * 「新建项目 / 从 Git 克隆」+ 行内展开 + 底栏结果摘要。居中态浮层/抽屉与 docked
 * 配置条弹层共用，消除「多套渲染、chip 版更差」（P1-8）。
 *
 * 状态模型沿用现有字段（workspaceMode/cloudProjectKey/gitCloneUrl/gitBranch），
 * UI 来源由字段推导：existing → 选已有；new+名字 → 新建；new+空 → 临时；git → 克隆，
 * 与 §4.3 的请求映射一致，后端零改动。
 */
const props = withDefaults(defineProps<{
  /** cloud-projects 列表；null=尚未就绪（骨架），[] =就绪且无项目。 */
  cloudProjects?: CloudProject[] | null
  cloudProjectKey?: string
  workspaceMode?: string
  gitCloneUrl?: string
  gitBranch?: string
  /** 新建态显式预填工作区（总览复用/通道沿用）。 */
  workspace?: string
  /** 当前选中 Agent：通道条目与项目分组的别名展示按 Agent 命中。 */
  agentId?: string | null
  /** 移动抽屉：控件放大到触屏可用尺寸。 */
  isMobile?: boolean
}>(), {
  cloudProjects: null,
  cloudProjectKey: '',
  workspaceMode: 'new',
  gitCloneUrl: '',
  gitBranch: '',
  workspace: '',
  agentId: null,
  isMobile: false,
})

const emit = defineEmits<{
  'update:workspaceMode': [mode: string]
  'update:cloudProjectKey': [key: string]
  'update:gitCloneUrl': [url: string]
  'update:gitBranch': [branch: string]
  'update:workspace': [workspace: string]
  /** Git 重名用户选择的上抛（demo ⑦：未选择时发送置灰，上层据此拦截） */
  'update:gitChoice': [value: 'reuse' | 'clone' | null]
}>()

const fieldSize = computed(() => (props.isMobile ? 'large' : 'small'))

const projects = computed<CloudProject[]>(() => props.cloudProjects ?? [])

// 展示名与任务面板分组别名同源：通道工作区重命名后这里同步更新；头像同理走 groupAvatars
const { groupAliases, groupAvatars, loadPrefs } = useTaskPanelPrefs()
void loadPrefs()

/** 每个条目对应的任务面板分组 key（与左侧面板同一事实源，别名/头像据此命中）。 */
function workspaceGroupKey(p: CloudProject): string {
  return channelGroupKey(p.path, p.name, props.agentId) ?? `CLOUD:${p.path}`
}

function workspaceIconKind(p: CloudProject): GroupIconKind {
  return groupIconKind(workspaceGroupKey(p))
}

function workspaceAvatarUrl(p: CloudProject): string | undefined {
  return resolveAvatarUrl(groupAvatars.value[workspaceGroupKey(p)])
}

/** 显式预填（总览「用于新任务」/ 通道沿用）：锁定列表，只读展示 + 改选出口。
 * 列表选中通道条目时 workspace 同样被写入通道路径，但一定带 key；通道路径且无 key
 * 才是预填产物，据此区分。 */
const explicitWorkspace = computed(() =>
  !!props.workspace && (!isChannelWorkspacePath(props.workspace) || !props.cloudProjectKey))
const explicitWorkspaceLabel = computed(() => {
  // 展示名口径与 ChatInput.dirName 一致：任务面板分组别名 > 通道推导标签 > 路径尾段
  return channelWorkspaceLabel(props.workspace, props.cloudProjectKey || null, props.agentId, groupAliases.value)
    || workspaceTailLabel(props.workspace)
})

function clearExplicitWorkspace() {
  newFormOpen.value = false
  emit('update:workspace', '')
  emit('update:cloudProjectKey', '')
}

// 接受 CloudProjectOption：selectedProject 由 findCloudProjectOption 解析，
// 结构上比 CloudProject 窄（不要求 overview 富化字段），摘要标签用不到那些字段
function projectLabel(p: CloudProjectOption): string {
  return cloudProjectOptionLabel(p, props.agentId, groupAliases.value)
}

type PickerSource = 'loading' | 'explicit' | 'existing' | 'new' | 'temp' | 'git'

const source = computed<PickerSource>(() => {
  if (props.cloudProjects == null) return 'loading'
  if (explicitWorkspace.value) return 'explicit'
  if (props.workspaceMode === 'git') return 'git'
  if (props.workspaceMode === 'existing') return 'existing'
  return props.cloudProjectKey ? 'new' : 'temp'
})

// 摘要在加载期按字段现状展示：显式预填/通道沿用不能在骨架窗口误报成「临时」
// （§4.6 后果可见）——explicitWorkspace 只依赖 workspace/key，不依赖列表
const effectiveSource = computed<PickerSource>(() => {
  if (source.value !== 'loading') return source.value
  if (explicitWorkspace.value) return 'explicit'
  return props.cloudProjectKey ? 'new' : 'temp'
})

/**
 * 「新建项目」表单是否展开：字段模型里 new + 空 key 与「临时」同态，UI 意图
 * （用户正在新建表单里）只能由本地状态承载，否则从临时态点「新建项目」永远
 * 打不开输入框。选中其他入口 / 列表项即收起。
 */
const newFormOpen = ref(false)
const newActive = computed(() => source.value === 'new' || (newFormOpen.value && source.value === 'temp'))

// 只在真正离开「新建/临时」家族时收起行内表单：清空输入框（new→temp）不算换入口，
// 收起会让用户正在打的表单消失（审查 P1-1）；跨入口兜底收起交给各选择动作的显式复位
watch(source, next => {
  if (next === 'existing' || next === 'git' || next === 'explicit') newFormOpen.value = false
})

/* ---------------- 列表与搜索 ---------------- */
const search = ref('')
const showSearch = computed(() => projects.value.length >= 5)
const filteredProjects = computed(() => {
  const q = search.value.trim().toLowerCase()
  if (!q) return projects.value
  return projects.value.filter(p => projectLabel(p).toLowerCase().includes(q))
})

/**
 * 当前选中项：同名 project/channel 双条目时按 workspace / key 形态精确解析
 * （与 ChatPanel 的 option 配对同口径），高亮与摘要不能只按裸 name 相等。
 */
const selectedProject = computed(() =>
  findCloudProjectOption(projects.value, props.cloudProjectKey, props.workspace),
)

/* ---------------- 新建项目名校验（P0-3：错误出现在决策点） ---------------- */
const nameError = computed(() => (newActive.value ? validateProjectSlug(props.cloudProjectKey) : null))
const nameDup = computed(() => {
  const name = (props.cloudProjectKey || '').trim()
  if (!name || nameError.value) return null
  return projects.value.some(p => p.name === name) ? name : null
})

/* ---------------- Git 克隆（浅克隆告知 + 重名由用户决定） ---------------- */
const gitSlug = computed(() => extractGitRepoSlug(props.gitCloneUrl || ''))
const gitCollides = computed(() => !!gitSlug.value && projects.value.some(p => p.name === gitSlug.value))
/** Git 重名时用户的显式选择：null=未选 | reuse=复用切 existing | clone=仍然克隆。 */
const gitChoice = ref<'reuse' | 'clone' | null>(null)

// 地址变了重名关系可能变，清掉上次的选择；重名消失同理；离开 Git 入口也复位。
// 选择与复位都随 watch 上抛，上层（ChatInput）据此在「重名且未选择」时拦住发送。
// immediate：CLOUD→LOCAL→CLOUD 会重挂载本组件，内部 ref 回到 null 而 ChatInput
// 还留着上一轮的旧值，挂载即补发一次完成同步，否则旧选择会绕过发送门禁。
watch(gitChoice, value => {
  emit('update:gitChoice', value)
}, { immediate: true })
watch(() => props.gitCloneUrl, () => {
  gitChoice.value = null
})
watch(gitCollides, collides => {
  if (!collides) gitChoice.value = null
})
watch(source, (next, prev) => {
  if (prev === 'git' && next !== 'git') gitChoice.value = null
})

const gitUrlValid = computed(() => !props.gitCloneUrl.trim() || validateHttpsGitUrl(props.gitCloneUrl) === null)

/* ---------------- 选择动作 ----------------
 * 发射顺序固定「先 mode 后 key」：上层 handleNewTaskWorkspaceModeChange 切换来源时
 * 会清空显式 workspace，若先发 key，通道条目的路径配对会被随后的 mode 切换抹掉。
 */
function pickProject(p: CloudProject) {
  newFormOpen.value = false
  emit('update:workspaceMode', 'existing')
  // 通道/项目同名时用带来源前缀的 option 值，上层按 kind 精确区分（与旧下拉契约一致）
  emit('update:cloudProjectKey', cloudProjectOptionValue(p))
}

function pickTemp() {
  newFormOpen.value = false
  emit('update:workspaceMode', 'new')
  emit('update:cloudProjectKey', '')
}

function chooseNew() {
  if (newActive.value) return
  newFormOpen.value = true
  emit('update:workspaceMode', 'new')
  // 清掉可能残留的项目名：默认落在「新建」上的静默复用是 P0-1，不带走旧 key
  emit('update:cloudProjectKey', '')
}

function chooseGit() {
  if (source.value === 'git') return
  newFormOpen.value = false
  emit('update:workspaceMode', 'git')
}

function reuseExistingProject() {
  if (!gitSlug.value) return
  gitChoice.value = 'reuse'
  emit('update:workspaceMode', 'existing')
  emit('update:cloudProjectKey', `project:${gitSlug.value}`)
}

/* ---------------- 结果摘要（底栏两行，P0-2 解药） ---------------- */
const summary = computed(() => {
  if (effectiveSource.value === 'explicit') {
    return { head: '已指定工作区', name: explicitWorkspaceLabel.value, path: shortWorkspacePath(props.workspace) }
  }
  switch (effectiveSource.value) {
    case 'existing': {
      const picked = selectedProject.value
      if (picked) return { head: '将使用项目', name: projectLabel(picked), path: shortWorkspacePath(picked.path) }
      return {
        head: '将使用项目',
        name: props.cloudProjectKey || '—',
        path: props.cloudProjectKey ? `…/projects/${props.cloudProjectKey}` : '—',
      }
    }
    case 'new': {
      const name = (props.cloudProjectKey || '').trim()
      if (!name || nameError.value) return { head: '项目名待修正', name: '—', path: '—' }
      return nameDup.value
        ? { head: '将复用已有项目', name, path: `…/projects/${name}` }
        : { head: '将新建项目', name, path: `…/projects/${name}` }
    }
    case 'temp':
      return { head: '将使用临时工作区', name: '', path: '…/{sessionId}' }
    case 'git': {
      if (!gitSlug.value || !gitUrlValid.value) return { head: '将克隆 Git 仓库', name: '—', path: '—' }
      if (gitCollides.value && gitChoice.value === null) {
        // 与 demo ⑦ 一致：重名未选择时摘要不预告一条注定失败的路径
        return { head: '存在同名项目，请先选择', name: gitSlug.value, path: '—' }
      }
      return gitCollides.value
        ? { head: '将克隆到项目（目录非空，预计失败）', name: gitSlug.value, path: `…/projects/${gitSlug.value}` }
        : { head: '将克隆到项目（浅克隆）', name: gitSlug.value, path: `…/projects/${gitSlug.value}` }
    }
    default:
      return { head: '工作区', name: '—', path: '—' }
  }
})
</script>

<style scoped>
.project-picker {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1 1 auto;
}

.pp-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 2px 2px 4px;
}

.pp-footer {
  flex: none;
  margin-top: 10px;
}

.pp-title {
  font-size: var(--aw-text-micro);
  color: var(--aw-ink-muted-48);
  font-weight: 500;
  margin: 0 0 6px;
}

/* 骨架 */
.pp-skeleton {
  height: 36px;
  border-radius: var(--aw-radius-sm);
  background: linear-gradient(90deg, var(--aw-divider), var(--aw-surface-pearl), var(--aw-divider));
  background-size: 200% 100%;
  animation: pp-sk 1.2s linear infinite;
  margin-bottom: 8px;
}

@keyframes pp-sk {
  from { background-position: 200% 0; }
  to { background-position: -200% 0; }
}

/* 显式工作区只读展示 + 改选出口 */
.pp-explicit-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.pp-explicit {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface-pearl);
  color: var(--aw-ink);
}

.pp-explicit-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--aw-text-caption);
}

.pp-explicit-sub {
  flex: none;
  margin-left: auto;
  font-size: var(--aw-text-micro);
  color: var(--aw-ink-muted-48);
}

.pp-explicit-reset {
  align-self: flex-start;
  border: 0;
  background: transparent;
  color: var(--aw-primary);
  font-size: var(--aw-text-fine);
  cursor: pointer;
  padding: 0;
}

/* 列表 */
.pp-search {
  margin-bottom: 8px;
}

.pp-list {
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-md);
  overflow: hidden auto;
  max-height: 204px;
}

.pp-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 9px 12px;
  border: 0;
  border-bottom: 1px solid var(--aw-divider);
  background: var(--aw-surface);
  text-align: left;
  cursor: pointer;
}

.pp-item:last-child {
  border-bottom: 0;
}

.pp-item:hover {
  background: var(--aw-surface-pearl);
}

.pp-item.on {
  background: var(--aw-primary-lighter);
}

/* 工作区头像（2026-12-06）：任务面板侧栏同款观感的紧凑版。tone 调色板与
   task-index-panel.css 的 avatar 家族一致，但作用域独立——那边全部规则挂在
   .task-index-panel 下，跨面板复用会裸奔，不直接引 TaskSidebarAvatar。 */
.pp-avatar {
  flex: none;
  width: 24px;
  height: 24px;
  border-radius: 7px;
  display: grid;
  place-items: center;
  overflow: hidden;
  box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.055);
}

.pp-avatar-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.pp-avatar-brand {
  width: 14px;
  height: 14px;
  object-fit: contain;
}

.pp-avatar-icon {
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2.2;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.pp-avatar.tone-blue { background: linear-gradient(145deg, #e7f0ff, #d5e6ff); color: #1d5fd6; }
.pp-avatar.tone-mint { background: linear-gradient(145deg, #e4f7ee, #cdf0df); color: #197a54; }
.pp-avatar.tone-violet { background: linear-gradient(145deg, #f1ebff, #e2d5ff); color: #683dc4; }
.pp-avatar.tone-orange { background: linear-gradient(145deg, #fff2df, #ffe2bc); color: #b56108; }
.pp-avatar.tone-cyan { background: linear-gradient(145deg, #e2f5fb, #c9ebf6); color: #167391; }
.pp-avatar.tone-rose { background: linear-gradient(145deg, #fdebf0, #fad4df); color: #b8335b; }
.pp-avatar.tone-slate { background: linear-gradient(145deg, #eceef2, #dfe2e8); color: #5b6472; }

[data-theme="dark"] .pp-avatar.tone-blue { background: linear-gradient(145deg, #1b2f52, #162642); color: #7bb2ff; }
[data-theme="dark"] .pp-avatar.tone-mint { background: linear-gradient(145deg, #16382b, #112b21); color: #63d8a3; }
[data-theme="dark"] .pp-avatar.tone-violet { background: linear-gradient(145deg, #2d204a, #23183b); color: #bda1ff; }
[data-theme="dark"] .pp-avatar.tone-orange { background: linear-gradient(145deg, #422c14, #33220f); color: #f7b267; }
[data-theme="dark"] .pp-avatar.tone-cyan { background: linear-gradient(145deg, #153542, #102933); color: #67d1ed; }
[data-theme="dark"] .pp-avatar.tone-rose { background: linear-gradient(145deg, #421c2a, #331520); color: #f58ba9; }
[data-theme="dark"] .pp-avatar.tone-slate { background: linear-gradient(145deg, #2c2f36, #23262c); color: #9ea6b5; }

.pp-item-name {
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--aw-text-caption);
  color: var(--aw-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pp-item.on .pp-item-name {
  color: var(--aw-primary);
  font-weight: 500;
}

.pp-item-meta {
  flex: none;
  font-size: var(--aw-text-fine);
  color: var(--aw-ink-muted-48);
  white-space: nowrap;
}

.pp-item-temp .pp-item-name {
  color: var(--aw-ink-muted-64);
}

.pp-item-temp.on .pp-item-name {
  color: var(--aw-primary);
}

.pp-item-empty {
  cursor: default;
  color: var(--aw-ink-muted-48);
  font-size: var(--aw-text-fine);
}

/* 动作行：新建项目 / 从 Git 克隆 并排 */
.pp-actions {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}

.pp-action {
  flex: 1 1 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 36px;
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface);
  font-size: var(--aw-text-fine);
  color: var(--aw-ink-muted-80);
  cursor: pointer;
}

.pp-action.on {
  border-color: var(--aw-primary);
  background: var(--aw-primary-lighter);
  color: var(--aw-primary);
  font-weight: 500;
}

/* 行内展开区 */
.pp-inline {
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-md);
  padding: 10px;
  margin-top: 8px;
  background: var(--aw-surface-pearl);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.pp-msg {
  margin: 0;
  font-size: var(--aw-text-fine);
  line-height: 1.45;
}

.pp-msg.err {
  color: var(--aw-danger);
}

.pp-msg.warn {
  color: #b37400;
}

.pp-msg.ok {
  color: #1a7f37;
}

.pp-msg.dim {
  color: var(--aw-ink-muted-48);
}

.pp-choice {
  display: flex;
  gap: 6px;
}

.pp-choice-btn {
  flex: 1 1 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 32px;
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-pill);
  background: var(--aw-surface);
  font-size: var(--aw-text-fine);
  color: var(--aw-ink-muted-80);
  cursor: pointer;
}

.pp-choice-btn.on {
  border-color: var(--aw-primary);
  background: var(--aw-primary-lighter);
  color: var(--aw-primary);
  font-weight: 500;
}

/* 触屏抽屉：控件对齐大号输入框（40px），列表行加大 */
.project-picker.is-mobile .pp-item {
  padding: 12px;
}

.project-picker.is-mobile .pp-action {
  height: 40px;
  font-size: var(--aw-text-caption);
}

.project-picker.is-mobile .pp-choice-btn {
  height: 40px;
  font-size: var(--aw-text-caption);
}
</style>
