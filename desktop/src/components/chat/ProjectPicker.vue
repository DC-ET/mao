<template>
  <div class="project-picker" :class="{ 'is-mobile': isMobile }">
    <div ref="bodyRef" class="pp-body">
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
        <button type="button" class="pp-explicit-reset" @click="clearExplicitWorkspace">改选其他工作区</button>
      </div>

      <template v-else>
        <!-- 搜索框仅在项目 ≥5 个时出现（§4.2） -->
        <el-input
          v-if="showSearch"
          v-model="search"
          :prefix-icon="Search"
          placeholder="搜索工作区"
          :size="fieldSize"
          clearable
          class="pp-search"
        />

        <div class="pp-list" :class="{ 'pp-mobile': isMobile }">
          <button
            v-for="p in filteredProjects"
            :key="cloudProjectOptionValue(p)"
            type="button"
            class="pp-item"
            :class="{ on: source === 'existing' && p === selectedProject }"
            :aria-pressed="source === 'existing' && p === selectedProject"
            @click="pickProject(p)"
          >
            <!-- 工作区头像：与任务面板分组同一事实源（自定义头像 > 通道品牌 > 共享工作区默认头像 > 云端图标），审查追加项 -->
            <span class="pp-avatar" :class="[`tone-${avatarTone(workspaceGroupKey(p))}`, { 'is-shared': workspaceIconKind(p) === 'shared' }]">
              <img v-if="workspaceAvatarUrl(p)" class="pp-avatar-img" :src="workspaceAvatarUrl(p)" alt="" />
              <img v-else-if="workspaceIconKind(p) === 'feishu'" class="pp-avatar-brand" :src="feishuLogo" alt="" />
              <img v-else-if="workspaceIconKind(p) === 'dingtalk'" class="pp-avatar-brand" :src="dingtalkLogo" alt="" />
              <SharedWorkspaceGlyph v-else-if="workspaceIconKind(p) === 'shared'" class="pp-avatar-icon" />
              <svg v-else class="pp-avatar-icon" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M17.5 19H7a4 4 0 0 1-.5-8A5.5 5.5 0 0 1 17 9.5a3.5 3.5 0 0 1 .5 9.5Z" />
              </svg>
            </span>
            <span class="pp-item-name">{{ projectLabel(p) }}</span>
            <span class="pp-item-meta">{{ cloudProjectSessionCount(p) }}</span>
          </button>
          <div v-if="!filteredProjects.length" class="pp-item pp-item-empty">
            <!-- 零项目与搜索无结果分开提示：前者引导走下方动作钮 -->
            <span>{{ cloudProjects && cloudProjects.length === 0 ? '还没有云端工作区，用下方按钮新建' : '没有匹配的工作区' }}</span>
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
            <span class="pp-item-name">不关联工作区</span>
            <span class="pp-item-meta">临时工作区</span>
          </button>
        </div>

        <div class="pp-actions" :class="{ 'pp-mobile': isMobile }">
          <button
            type="button"
            class="pp-action"
            :class="{ on: newActive }"
            @click="chooseNew"
          >
            <el-icon :size="12"><Plus /></el-icon> 新建工作区
          </button>
          <button
            type="button"
            class="pp-action"
            :class="{ on: source === 'git' }"
            @click="chooseGit"
          >
            <el-icon :size="12"><Connection /></el-icon> 从 Git 克隆
          </button>
          <button
            type="button"
            class="pp-action"
            :class="{ on: sharedFormOpen }"
            @click="chooseShared"
          >
            <el-icon :size="12"><Plus /></el-icon> 共享
          </button>
        </div>

        <!-- 行内展开：新建项目名（即时校验，错误出现在决策点 P0-3） -->
        <div v-if="newActive" class="pp-inline">
          <el-input
            :model-value="cloudProjectKey"
            placeholder="工作区名（支持中文、字母、数字、下划线、连字符）"
            :size="fieldSize"
            clearable
            @update:model-value="(v: string) => emit('update:cloudProjectKey', v || '')"
          />
          <p v-if="nameError" class="pp-msg err" role="status">{{ nameError }}</p>
          <p v-else-if="nameDup" class="pp-msg warn" role="status">已存在同名工作区「{{ nameDup }}」，将直接复用其中的文件</p>
          <p v-else class="pp-msg ok" role="status">可用，将新建工作区目录</p>
        </div>

        <div v-if="sharedFormOpen" class="pp-inline">
          <el-input
            v-model="sharedName"
            placeholder="共享工作区名称（1–64 字，可含空格）"
            :size="fieldSize"
            clearable
          />
          <p v-if="sharedNameError" class="pp-msg err" role="status">{{ sharedNameError }}</p>
          <p v-else class="pp-msg ok" role="status">将创建共享工作区，创建后可继续配置会话</p>
          <button type="button" class="pp-action" :disabled="creatingShared || !!sharedNameError" @click="createSharedWorkspace">
            {{ creatingShared ? '创建中…' : '创建共享工作区' }}
          </button>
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
            <p class="pp-msg err" role="status">已有同名工作区「{{ gitSlug }}」，直接克隆会因目录非空而失败，请选择：</p>
            <div class="pp-choice">
              <button type="button" class="pp-choice-btn" :class="{ on: gitChoice === 'reuse' }" @click="reuseExistingProject">复用已有工作区</button>
              <button type="button" class="pp-choice-btn" :class="{ on: gitChoice === 'clone' }" @click="gitChoice = 'clone'">仍然克隆</button>
            </div>
            <p v-if="gitChoice === 'reuse'" class="pp-msg ok" role="status">将复用已有工作区「{{ gitSlug }}」，不重新克隆</p>
            <p v-else-if="gitChoice === 'clone'" class="pp-msg warn" role="status">仍然克隆：目录「{{ gitSlug }}」非空，后端 clone 会失败</p>
          </template>
          <p v-else-if="gitSlug" class="pp-msg ok" role="status">将克隆到工作区「{{ gitSlug }}」</p>
          <!-- 浅克隆说明常驻（§8）：URL 为空 / 非法时也要让用户在提交前看到成本 -->
          <p class="pp-msg dim">仅克隆指定分支的最新一次提交（--depth 1），不含历史；需要完整历史可在会话内 git fetch --unshallow</p>
        </div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, ref, watch, type Ref } from 'vue'
import { ElMessage } from 'element-plus'
import { Connection, FolderOpened, Plus, Search } from '@element-plus/icons-vue'
import { api } from '../../api'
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
  sortCloudWorkspaceOptions,
  validateProjectSlug,
  validateSharedWorkspaceName,
  workspaceTailLabel,
} from '../../utils/cloud-project'
import { useSessionStore } from '../../stores/session'
import { channelLabelsVersion } from '../../utils/channel-labels'
import { resolveAvatarUrl } from '../../utils/avatar'
import { avatarTone } from '../task/sidebarVisual'
import SharedWorkspaceGlyph from '../common/SharedWorkspaceGlyph.vue'
import feishuLogo from '../../assets/feishu-logo.svg'
import dingtalkLogo from '../../assets/dingtalk-logo.svg'
import { useTaskPanelPrefs } from '../../composables/useTaskPanelPrefs'
import { rememberSharedWorkspaceName, sharedWorkspaceDisplayName } from '../../utils/sharedWorkspaceNames'
import { sharedWorkspaceAvatarUrl } from '../../utils/sharedWorkspaceAvatars'
import GitCloneUrlField from './GitCloneUrlField.vue'
import './workspace-picker-list.css'

/**
 * 工作区选择器（技术方案 2026-12-05 §4）：列表 + 固定项「不关联工作区」+ 并排动作
 * 「新建工作区 / 从 Git 克隆」+ 行内展开反馈。居中态浮层/抽屉与 docked
 * 配置条弹层共用，消除「多套渲染、chip 版更差」（P1-8）。列表按会话数倒序（2026-12-06）。
 * 选中结果由列表高亮与输入区 chip 回显承载，不再设常驻底栏摘要（2026-12-11 移除，
 * 其信息与高亮/chip/行内校验重复，且挤占弹层有限高度使列表可视行数过少）。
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

// 展示名与任务面板分组别名同源：通道工作区重命名后这里同步更新；头像同理走 groupAvatars。
// 共享工作区例外：名称与头像归工作区所有、成员共用一份，读共享表（WS 事件到达即更新）。
const { groupAliases, groupAvatars, loadPrefs } = useTaskPanelPrefs()
void loadPrefs()

/** 每个条目对应的任务面板分组 key（与左侧面板同一事实源，别名/头像据此命中）。 */
function workspaceGroupKey(p: CloudProject): string {
  if (p.kind === 'shared' && p.sharedWorkspaceId != null) return `SHARED:${p.sharedWorkspaceId}`
  return channelGroupKey(p.path, p.name, props.agentId) ?? `CLOUD:${p.path}`
}

function workspaceIconKind(p: CloudProject): GroupIconKind {
  return groupIconKind(workspaceGroupKey(p))
}

/** 共享工作区条目 → 工作区 id；非共享条目返回 null。 */
function sharedIdOf(p: CloudProjectOption): number | null {
  return p.kind === 'shared' && p.sharedWorkspaceId != null ? p.sharedWorkspaceId : null
}

function workspaceAvatarUrl(p: CloudProject): string | undefined {
  const sharedId = sharedIdOf(p)
  if (sharedId != null) return resolveAvatarUrl(sharedWorkspaceAvatarUrl(sharedId))
  return resolveAvatarUrl(groupAvatars.value[workspaceGroupKey(p)])
}

/** 显式预填（总览「用于新任务」/ 通道沿用）：锁定列表，只读展示 + 改选出口。
 * 列表选中通道条目时 workspace 同样被写入通道路径，但一定带 key；通道路径且无 key
 * 才是预填产物，据此区分。 */
const explicitWorkspace = computed(() =>
  !!props.workspace && (!isChannelWorkspacePath(props.workspace) || !props.cloudProjectKey))
const explicitWorkspaceLabel = computed(() => {
  // 通道工作区展示名异步到达：读版本号建立依赖，名称表更新后重新计算。
  void channelLabelsVersion.value
  // 展示名口径与 ChatInput.dirName 一致：任务面板分组别名 > 接口名称 > 路径尾段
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
  // 通道工作区展示名异步到达：读版本号建立依赖，名称表更新后重新计算。
  void channelLabelsVersion.value
  const sharedId = sharedIdOf(p)
  if (sharedId != null) return sharedWorkspaceDisplayName(sharedId) || p.name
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

/**
 * 「新建工作区」表单是否展开：字段模型里 new + 空 key 与「临时」同态，UI 意图
 * （用户正在新建表单里）只能由本地状态承载，否则从临时态点「新建项目」永远
 * 打不开输入框。选中其他入口 / 列表项即收起。
 */
const newFormOpen = ref(false)
const sharedFormOpen = ref(false)
const sharedName = ref('')
const creatingShared = ref(false)
const sessionStore = useSessionStore()
const newTaskCloudProjects = inject<Ref<CloudProject[] | null> | null>('newTaskCloudProjects', null)
const sharedNameError = computed(() => (sharedFormOpen.value ? validateSharedWorkspaceName(sharedName.value) : null))
const newActive = computed(() => source.value === 'new' || (newFormOpen.value && source.value === 'temp'))

// 只在真正离开「新建/临时」家族时收起行内表单：清空输入框（new→temp）不算换入口，
// 收起会让用户正在打的表单消失（审查 P1-1）；跨入口兜底收起交给各选择动作的显式复位
watch(source, next => {
  if (next === 'existing' || next === 'git' || next === 'explicit') {
    newFormOpen.value = false
    sharedFormOpen.value = false
  }
})

/* 行内表单（新建/克隆）展开时把 pp-body 滚到底部：面板限高时表单落在可视区外，
   不自动滚会让用户以为输入框没出现（2026-12-06 移动抽屉反馈；桌面弹层同理受益） */
const bodyRef = ref<HTMLElement | null>(null)
watch(
  () => newActive.value || source.value === 'git',
  async (open, prevOpen) => {
    if (!open || prevOpen) return
    await nextTick()
    bodyRef.value?.scrollTo({ top: bodyRef.value.scrollHeight, behavior: 'smooth' })
  },
)

/* ---------------- 列表与搜索 ---------------- */
const search = ref('')
const showSearch = computed(() => projects.value.length >= 5)
// 会话数倒序为默认排序（未富化的条目垫底），搜索过滤后保持该顺序
const sortedProjects = computed(() => sortCloudWorkspaceOptions(projects.value))
const filteredProjects = computed(() => {
  const q = search.value.trim().toLowerCase()
  if (!q) return sortedProjects.value
  return sortedProjects.value.filter(p => projectLabel(p).toLowerCase().includes(q))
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
// 重名比对按 NFC 后值（D14）：NFD 粘贴与磁盘 NFC 目录名视觉相同，需归一后再比。
const nameDup = computed(() => {
  const name = (props.cloudProjectKey || '').trim().normalize('NFC')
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

/* ---------------- 选择动作 ----------------
 * 发射顺序固定「先 mode 后 key」：上层 handleNewTaskWorkspaceModeChange 切换来源时
 * 会清空显式 workspace，若先发 key，通道条目的路径配对会被随后的 mode 切换抹掉。
 */
function pickProject(p: CloudProject) {
  newFormOpen.value = false
  sharedFormOpen.value = false
  emit('update:workspaceMode', 'existing')
  // 通道/项目同名时用带来源前缀的 option 值，上层按 kind 精确区分（与旧下拉契约一致）
  emit('update:cloudProjectKey', cloudProjectOptionValue(p))
}

function pickTemp() {
  newFormOpen.value = false
  sharedFormOpen.value = false
  emit('update:workspaceMode', 'new')
  emit('update:cloudProjectKey', '')
}

function chooseNew() {
  if (newActive.value) return
  newFormOpen.value = true
  sharedFormOpen.value = false
  emit('update:workspaceMode', 'new')
  // 清掉可能残留的项目名：默认落在「新建」上的静默复用是 P0-1，不带走旧 key
  emit('update:cloudProjectKey', '')
}

function chooseGit() {
  if (source.value === 'git') return
  newFormOpen.value = false
  sharedFormOpen.value = false
  emit('update:workspaceMode', 'git')
}

function chooseShared() {
  sharedFormOpen.value = true
  newFormOpen.value = false
}

async function createSharedWorkspace() {
  const error = validateSharedWorkspaceName(sharedName.value)
  if (error) return
  creatingShared.value = true
  try {
    const { data } = await api.post('/shared-workspaces', { name: sharedName.value.trim() })
    rememberSharedWorkspaceName(Number(data.id), data.name ?? sharedName.value)
    sessionStore.invalidateCloudProjectsCache()
    const projects = await sessionStore.fetchCloudProjects()
    if (newTaskCloudProjects) newTaskCloudProjects.value = projects
    void sessionStore.fetchSessions(true)
    const created = projects.find(p => p.kind === 'shared' && p.sharedWorkspaceId === data.id)
    sharedFormOpen.value = false
    sharedName.value = ''
    emit('update:workspaceMode', 'existing')
    emit('update:cloudProjectKey', created ? cloudProjectOptionValue(created) : `shared:${data.id}`)
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '创建共享工作区失败')
  } finally {
    creatingShared.value = false
  }
}

function reuseExistingProject() {
  if (!gitSlug.value) return
  gitChoice.value = 'reuse'
  emit('update:workspaceMode', 'existing')
  emit('update:cloudProjectKey', `project:${gitSlug.value}`)
}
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
  /* 隐藏滚动条（与 .pp-list 同口径），滚轮/触摸滚动不受影响 */
  scrollbar-width: none;
}

.pp-body::-webkit-scrollbar {
  display: none;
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

/* 列表/头像/动作钮观感在 workspace-picker-list.css（与 LocalWorkspaceList 共享） */

/* 动作行：新建工作区 / 从 Git 克隆 并排 */
.pp-actions {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}

/* 行内展开区。sticky bottom：面板限高裁剪内容时表单始终钉在可视区底部，
   配合展开时的自动滚动双保险（2026-12-06 移动抽屉「看不到输入框」反馈） */
.pp-inline {
  position: sticky;
  bottom: 0;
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

/* 触屏抽屉：选择钮对齐大号输入框（列表行/动作钮已在共享 css 用 .pp-mobile 放大） */
.project-picker.is-mobile .pp-choice-btn {
  height: 40px;
  font-size: var(--aw-text-caption);
}
</style>
