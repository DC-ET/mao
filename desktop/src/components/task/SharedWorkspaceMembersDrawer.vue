<template>
  <el-drawer
    :model-value="visible"
    class="sw-members-drawer"
    :size="isMobile ? '100%' : '420px'"
    :show-close="false"
    append-to-body
    @close="emit('update:visible', false)"
  >
    <template #header>
      <!-- 头部是身份区而不是一句标题：磁贴与任务栏分组、工作区选择器同一套头像（自定义头像优先，
           否则默认剪影），副标题交代「几个人 / 我是什么角色」，不用点进列表再数。 -->
      <div class="sw-head">
        <span class="sw-tile pp-avatar is-shared" aria-hidden="true">
          <img v-if="workspaceAvatarUrl" class="pp-avatar-img" :src="workspaceAvatarUrl" alt="" />
          <SharedWorkspaceGlyph v-else class="sw-tile-glyph" />
        </span>
        <div class="sw-head-main">
          <div class="sw-title" :title="workspaceName">{{ workspaceName }}</div>
          <div class="sw-subtitle">{{ subtitle }}</div>
        </div>
        <button
          type="button"
          class="sw-close"
          aria-label="关闭成员管理"
          title="关闭"
          @click="emit('update:visible', false)"
        >
          <el-icon :size="16"><Close /></el-icon>
        </button>
      </div>
    </template>

    <div class="sw-body">
      <div v-if="workspaceId == null" class="sw-state">未选择共享工作区</div>

      <!-- 首次加载走骨架屏：占住搜索框和列表的位置，避免「加载中」文字闪过后整块重排 -->
      <template v-else-if="initialLoading">
        <div class="sw-skeleton-bar" aria-hidden="true"></div>
        <div v-for="n in 3" :key="n" class="sw-skeleton-row" aria-hidden="true">
          <span class="sw-skeleton-avatar"></span>
          <span class="sw-skeleton-lines">
            <span class="sw-skeleton-line"></span>
            <span class="sw-skeleton-line is-short"></span>
          </span>
        </div>
      </template>

      <template v-else>
        <section v-if="canManage" ref="addSectionRef" class="sw-add">
          <label class="sw-section-label" for="sw-member-search">添加成员</label>
          <div class="sw-search">
            <el-icon class="sw-search-icon" :size="15"><Search /></el-icon>
            <input
              id="sw-member-search"
              ref="searchInputRef"
              v-model="keyword"
              class="sw-search-input"
              type="text"
              role="combobox"
              aria-autocomplete="list"
              aria-controls="sw-candidate-list"
              :aria-expanded="panelOpen && !!trimmedKeyword"
              :aria-activedescendant="activeCandidateId"
              autocomplete="off"
              spellcheck="false"
              placeholder="搜索用户名或显示名"
              @input="onKeywordInput"
              @focus="panelOpen = true"
              @blur="onSearchBlur"
              @keydown="onSearchKeydown"
            />
            <button
              v-if="keyword"
              type="button"
              class="sw-search-clear"
              aria-label="清空搜索"
              title="清空搜索"
              @click="clearKeyword"
            >
              <el-icon :size="13"><Close /></el-icon>
            </button>
          </div>

          <!-- 候选面板浮在列表上方、不进文档流：每敲一个字，下面的人不会跟着上下挪 -->
          <div v-if="panelOpen && trimmedKeyword" class="sw-panel">
            <div v-if="searching && !candidates.length" class="sw-panel-state">搜索中…</div>
            <div v-else-if="!candidates.length" class="sw-panel-state">
              没有找到与「{{ trimmedKeyword }}」匹配的用户
            </div>
            <ul v-else id="sw-candidate-list" class="sw-candidates" role="listbox" aria-label="可添加的用户">
              <li v-for="(c, index) in candidates" :key="c.id">
                <button
                  :id="`sw-candidate-${c.id}`"
                  type="button"
                  class="sw-candidate"
                  :class="{ 'is-active': index === activeIndex, 'is-member': memberIdSet.has(c.id) }"
                  role="option"
                  :aria-selected="index === activeIndex"
                  :aria-disabled="memberIdSet.has(c.id) || undefined"
                  :disabled="memberIdSet.has(c.id) || addingUserId != null"
                  @mousedown.prevent
                  @mouseenter="onCandidateHover(index)"
                  @click="addMember(c)"
                >
                  <span class="sw-avatar" :class="`tone-${avatarTone(c.username)}`">
                    <img
                      v-if="avatarSrc(c.id, c.avatarUrl)"
                      :src="avatarSrc(c.id, c.avatarUrl)"
                      alt=""
                      @error="markAvatarBroken(c.id)"
                    />
                    <template v-else>{{ personMark(c.displayName || c.username) }}</template>
                  </span>
                  <span class="sw-person">
                    <span class="sw-name">{{ c.displayName || c.username }}</span>
                    <span class="sw-handle">@{{ c.username }}</span>
                  </span>
                  <span v-if="memberIdSet.has(c.id)" class="sw-candidate-tag">已是成员</span>
                  <span v-else class="sw-candidate-add">{{ addingUserId === c.id ? '添加中…' : '添加' }}</span>
                </button>
              </li>
            </ul>
          </div>
        </section>
        <p v-else-if="!loadError" class="sw-readonly">只有管理员可以添加成员或修改角色。</p>

        <section class="sw-members">
          <div v-if="loadError" class="sw-state">
            <span>成员列表加载失败</span>
            <button type="button" class="sw-retry" @click="load()">重试</button>
          </div>

          <div v-for="group in groups" :key="group.role" class="sw-group">
            <div class="sw-group-head">
              <span>{{ group.label }}</span>
              <span class="sw-count">{{ group.items.length }}</span>
            </div>
            <ul class="sw-list">
              <li
                v-for="m in group.items"
                :key="m.userId"
                class="sw-item"
                :class="{ 'is-new': m.userId === justAddedUserId }"
              >
                <span class="sw-avatar" :class="`tone-${avatarTone(m.username)}`">
                  <img
                    v-if="avatarSrc(m.userId, m.avatarUrl)"
                    :src="avatarSrc(m.userId, m.avatarUrl)"
                    alt=""
                    @error="markAvatarBroken(m.userId)"
                  />
                  <template v-else>{{ personMark(m.displayName || m.username) }}</template>
                </span>
                <span class="sw-person">
                  <span class="sw-name-row">
                    <span class="sw-name" :title="personName(m)">{{ personName(m) }}</span>
                    <span v-if="m.userId === selfUserId" class="sw-chip-self">你</span>
                  </span>
                  <span class="sw-handle">@{{ m.username }}</span>
                </span>

                <!-- 角色菜单：焦点留在触发按钮上，方向键移动高亮（选择器模式）。
                     抽屉的焦点陷阱会把焦点从弹到 body 的浮层里拽回来，菜单里接焦点会失灵。
                     role="listbox" 交给 EP：它会据此在触发按钮上写 aria-haspopup / aria-expanded /
                     aria-controls（自己绑会被它清掉），浮层本身也成为列表框。 -->
                <el-popover
                  v-if="canManage && m.userId !== creatorUserId"
                  trigger="click"
                  placement="bottom-end"
                  role="listbox"
                  :width="264"
                  :show-arrow="false"
                  :hide-after="0"
                  :disabled="rolePendingId != null"
                  :visible="roleMenuUserId === m.userId"
                  :popper-style="{ padding: '6px' }"
                  popper-class="sw-role-popper"
                  @update:visible="(open: boolean) => setRoleMenu(m, open)"
                >
                  <template #reference>
                    <button
                      type="button"
                      class="sw-role-trigger"
                      :class="{ 'is-open': roleMenuUserId === m.userId, 'is-pending': rolePendingId === m.userId }"
                      role="combobox"
                      :aria-activedescendant="roleMenuUserId === m.userId ? roleOptionId(m.userId, roleActiveValue) : undefined"
                      :aria-disabled="rolePendingId != null || undefined"
                      :aria-label="`${personName(m)} 的角色，当前是${SHARED_WORKSPACE_ROLE_LABELS[m.role]}`"
                      @keydown="onRoleTriggerKeydown($event, m)"
                    >
                      <span>{{ SHARED_WORKSPACE_ROLE_LABELS[m.role] }}</span>
                      <el-icon class="sw-role-caret" :size="12"><ArrowDown /></el-icon>
                    </button>
                  </template>
                  <button
                    v-for="(opt, optIndex) in ROLE_OPTIONS"
                    :id="roleOptionId(m.userId, opt.value)"
                    :key="opt.value"
                    type="button"
                    class="sw-role-opt"
                    :class="{ 'is-current': opt.value === m.role, 'is-active': optIndex === roleActiveIndex }"
                    role="option"
                    :aria-selected="opt.value === m.role"
                    @mouseenter="roleActiveIndex = optIndex"
                    @click="requestRoleChange(m, opt.value)"
                  >
                    <span class="sw-role-opt-head">
                      <span>{{ opt.label }}</span>
                      <el-icon v-if="opt.value === m.role" class="sw-role-opt-check" :size="14"><Check /></el-icon>
                    </span>
                    <span class="sw-role-opt-desc">{{ opt.desc }}</span>
                  </button>
                </el-popover>
                <span v-else class="sw-role-text">{{ SHARED_WORKSPACE_ROLE_LABELS[m.role] }}</span>

                <el-tooltip
                  v-if="m.userId === creatorUserId"
                  content="创建人的角色不可修改"
                  placement="top"
                  :show-after="200"
                >
                  <span class="sw-badge" tabindex="0">创建人</span>
                </el-tooltip>
              </li>
            </ul>
          </div>
        </section>

        <footer v-if="!loadError" class="sw-foot">
          <p><b>管理员</b>可以添加成员、修改成员角色</p>
          <p><b>成员</b>可以在此工作区协作</p>
        </footer>
      </template>
    </div>
  </el-drawer>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowDown, Check, Close, Search } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { getActivePinia } from 'pinia'
import type {
  SharedWorkspaceMemberCandidateVO,
  SharedWorkspaceMemberVO,
  SharedWorkspaceRole,
  SharedWorkspaceVO,
} from '@mao/contracts'
import { api } from '../../api'
import { useAuthStore } from '../../stores/auth'
import { usePanelLayout } from '../../composables/usePanelLayout'
import { useTaskPanelPrefs } from '../../composables/useTaskPanelPrefs'
import { resolveAvatarUrl } from '../../utils/avatar'
import { SHARED_GROUP_PREFIX } from '../../utils/cloud-project'
import { SHARED_WORKSPACE_ROLE_LABELS } from '../../utils/sharedWorkspaceLabels'
import { rememberSharedWorkspaceName, sharedWorkspaceDisplayName } from '../../utils/sharedWorkspaceNames'
import SharedWorkspaceGlyph from '../common/SharedWorkspaceGlyph.vue'
// 只取 .pp-avatar.is-shared 的共享工作区默认头像底色（见 .sw-tile 注释）
import '../chat/workspace-picker-list.css'
import { avatarTone } from './sidebarVisual'

const props = defineProps<{
  visible: boolean
  workspaceId: number | null
}>()

const emit = defineEmits<{
  'update:visible': [value: boolean]
}>()

/** 角色选项：菜单里连「能做什么」一起给出，不让用户猜管理员和成员差在哪。 */
const ROLE_OPTIONS: Array<{ value: SharedWorkspaceRole; label: string; desc: string }> = [
  { value: 'ADMIN', label: SHARED_WORKSPACE_ROLE_LABELS.ADMIN, desc: '可以添加成员、修改成员角色' },
  { value: 'MEMBER', label: SHARED_WORKSPACE_ROLE_LABELS.MEMBER, desc: '可以在此工作区协作' },
]

const SEARCH_DEBOUNCE_MS = 250
const FLASH_MS = 2000

const { isMobileViewport: isMobile } = usePanelLayout()

const loading = ref(false)
const loaded = ref(false)
const loadError = ref(false)
const workspace = ref<SharedWorkspaceVO | null>(null)
const members = ref<SharedWorkspaceMemberVO[]>([])

const keyword = ref('')
const searching = ref(false)
const candidates = ref<SharedWorkspaceMemberCandidateVO[]>([])
const panelOpen = ref(false)
const activeIndex = ref(-1)
const addingUserId = ref<number | null>(null)
const justAddedUserId = ref<number | null>(null)

const roleMenuUserId = ref<number | null>(null)
const roleActiveIndex = ref(0)
const rolePendingId = ref<number | null>(null)

/** 头像加载失败的 userId：回落到首字磁贴，不留破图。 */
const brokenAvatars = ref<Set<number>>(new Set())

const addSectionRef = ref<HTMLElement | null>(null)
const searchInputRef = ref<HTMLInputElement | null>(null)

/**
 * 当前用户 id。应用里 Pinia 必然已装；无 DOM 的单测用裸渲染器挂检查器（不装 Pinia）时
 * 抽屉组件也会被创建，这里退化为「未知」，不让取不到 store 炸掉整棵组件树。
 */
const selfUserId = computed<number | null>(() =>
  (getActivePinia() ? useAuthStore().user?.id : null) ?? null)
const creatorUserId = computed(() => workspace.value?.creatorUserId ?? null)
const memberIdSet = computed(() => new Set(members.value.map(m => m.userId)))
const trimmedKeyword = computed(() => keyword.value.trim())
const initialLoading = computed(() => loading.value && !loaded.value)

/**
 * 我的角色优先取成员行：改自己的角色时列表已乐观更新，管理入口能立刻跟着变，
 * 不必等列表接口刷新；成员行缺失（不该发生）才回落工作区列表里的角色。
 */
const myRole = computed<SharedWorkspaceRole | null>(() =>
  members.value.find(m => m.userId === selfUserId.value)?.role ?? workspace.value?.role ?? null)
const canManage = computed(() => myRole.value === 'ADMIN')

/**
 * 头部与任务栏分组同源（分组 key = SHARED:{id}）：用户在任务栏改过的别名 / 头像优先，
 * 抽屉开着时改也立刻跟着变；没改过才显示工作区原名与默认头像。
 * 偏好由任务面板负责加载，这里只读共享的模块级状态，不自己发请求。
 */
const { groupAliases, groupAvatars } = useTaskPanelPrefs()
const groupKey = computed(() => (props.workspaceId != null ? `${SHARED_GROUP_PREFIX}${props.workspaceId}` : null))

const workspaceName = computed(() =>
  (groupKey.value ? groupAliases.value[groupKey.value]?.trim() : '')
  || workspace.value?.name?.trim()
  || (props.workspaceId != null ? sharedWorkspaceDisplayName(props.workspaceId) : null)
  || '共享工作区')

/** 自定义头像与任务栏分组、工作区选择器同一事实源；未设置时回落到默认剪影磁贴。 */
const workspaceAvatarUrl = computed(() =>
  (groupKey.value ? resolveAvatarUrl(groupAvatars.value[groupKey.value]) : undefined))

const subtitle = computed(() => {
  if (initialLoading.value) return '正在加载成员…'
  if (loadError.value) return '成员列表加载失败'
  const count = `${members.value.length} 位成员`
  return myRole.value ? `${count} · 你是${SHARED_WORKSPACE_ROLE_LABELS[myRole.value]}` : count
})

/** 管理员在前、成员在后；组内创建人置顶，其余保持加入顺序。 */
const groups = computed(() => {
  const creator = creatorUserId.value
  const byCreatorFirst = (a: SharedWorkspaceMemberVO, b: SharedWorkspaceMemberVO) =>
    Number(b.userId === creator) - Number(a.userId === creator)
  return (['ADMIN', 'MEMBER'] as const)
    .map(role => ({
      role,
      label: SHARED_WORKSPACE_ROLE_LABELS[role],
      items: members.value.filter(m => m.role === role).sort(byCreatorFirst),
    }))
    .filter(group => group.items.length > 0)
})

/** 可添加候选的下标：键盘只在这几项之间移动，已是成员的项不可选。 */
const addableIndexes = computed(() => candidates.value.reduce<number[]>((acc, c, index) => {
  if (!memberIdSet.value.has(c.id)) acc.push(index)
  return acc
}, []))

const activeCandidateId = computed(() => {
  const c = candidates.value[activeIndex.value]
  return c ? `sw-candidate-${c.id}` : undefined
})

const roleActiveValue = computed(() => ROLE_OPTIONS[roleActiveIndex.value]?.value ?? 'MEMBER')

function personName(m: { displayName: string | null; username: string }): string {
  return m.displayName?.trim() || m.username
}

/** 人名首字：中文取首字，拉丁取首字母大写（工作区那套取两字母的规则不适合人名）。 */
function personMark(name: string): string {
  const [first] = Array.from(name.trim())
  if (!first) return '?'
  return /[a-z]/i.test(first) ? first.toUpperCase() : first
}

function avatarSrc(userId: number, url: string | null): string | undefined {
  return brokenAvatars.value.has(userId) ? undefined : resolveAvatarUrl(url)
}

function markAvatarBroken(userId: number) {
  if (brokenAvatars.value.has(userId)) return
  brokenAvatars.value = new Set(brokenAvatars.value).add(userId)
}

function roleOptionId(userId: number, role: SharedWorkspaceRole): string {
  return `sw-role-opt-${userId}-${role}`
}

// ===== 加载 =====

/** 每次打开 / 切换工作区自增：晚到的旧响应一律丢弃，切工作区时不会被上一份数据盖掉。 */
let loadSeq = 0

async function load(options: { focusSearch?: boolean } = {}) {
  const id = props.workspaceId
  if (id == null) return
  const seq = ++loadSeq
  loading.value = true
  loadError.value = false
  try {
    const [listRes, memberRes] = await Promise.all([
      api.get('/shared-workspaces'),
      api.get(`/shared-workspaces/${id}/members`),
    ])
    if (seq !== loadSeq) return
    const rows = Array.isArray(listRes.data) ? listRes.data as SharedWorkspaceVO[] : []
    workspace.value = rows.find(row => row.id === id) ?? null
    rememberSharedWorkspaceName(id, workspace.value?.name)
    members.value = Array.isArray(memberRes.data) ? memberRes.data : []
    loaded.value = true
    // 桌面端打开即聚焦搜索框：管理员进来最常做的事就是加人；移动端不聚焦，避免自动弹键盘。
    if (options.focusSearch && !isMobile.value && canManage.value) {
      await nextTick()
      searchInputRef.value?.focus()
    }
  } catch {
    if (seq === loadSeq) loadError.value = true
  } finally {
    if (seq === loadSeq) loading.value = false
  }
}

// ===== 搜索与添加 =====

let searchTimer: ReturnType<typeof setTimeout> | undefined
let searchSeq = 0

function onKeywordInput() {
  panelOpen.value = true
  activeIndex.value = -1
  clearTimeout(searchTimer)
  const q = trimmedKeyword.value
  const seq = ++searchSeq
  if (!q) {
    searching.value = false
    candidates.value = []
    return
  }
  searching.value = true
  searchTimer = setTimeout(async () => {
    try {
      const { data } = await api.get('/shared-workspaces/member-candidates', { params: { keyword: q } })
      if (seq !== searchSeq) return
      candidates.value = Array.isArray(data) ? data : []
    } catch {
      if (seq === searchSeq) candidates.value = []
    } finally {
      if (seq === searchSeq) searching.value = false
    }
  }, SEARCH_DEBOUNCE_MS)
}

function clearKeyword() {
  keyword.value = ''
  onKeywordInput()
  panelOpen.value = false
  searchInputRef.value?.focus()
}

function onCandidateHover(index: number) {
  if (memberIdSet.value.has(candidates.value[index].id)) return
  activeIndex.value = index
}

function scrollActiveIntoView() {
  const c = candidates.value[activeIndex.value]
  if (!c) return
  void nextTick(() => {
    document.getElementById(`sw-candidate-${c.id}`)?.scrollIntoView?.({ block: 'nearest' })
  })
}

function onSearchKeydown(event: KeyboardEvent) {
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const addable = addableIndexes.value
    if (!panelOpen.value || !addable.length) return
    event.preventDefault()
    const pos = addable.indexOf(activeIndex.value)
    const next = event.key === 'ArrowDown'
      ? (pos + 1) % addable.length
      : (pos <= 0 ? addable.length - 1 : pos - 1)
    activeIndex.value = addable[next]
    scrollActiveIntoView()
    return
  }
  if (event.key === 'Enter') {
    const c = candidates.value[activeIndex.value]
    // 不默认高亮首项：后端没有移除成员的接口，误触 Enter 加错人没法在界面上撤回。
    if (panelOpen.value && c && !memberIdSet.value.has(c.id)) {
      event.preventDefault()
      void addMember(c)
    }
    return
  }
  if (event.key === 'Escape' && panelOpen.value) {
    // 先收候选面板，不让抽屉跟着一起关（抽屉的 Esc 监听在 document 上，阻断冒泡即可）
    event.preventDefault()
    event.stopPropagation()
    panelOpen.value = false
  }
}

function onSearchBlur(event: FocusEvent) {
  const next = event.relatedTarget as Node | null
  if (next && addSectionRef.value?.contains(next)) return
  panelOpen.value = false
}

function onDocumentMouseDown(event: MouseEvent) {
  if (!panelOpen.value) return
  const target = event.target as Node | null
  if (target && addSectionRef.value?.contains(target)) return
  panelOpen.value = false
}

let flashTimer: ReturnType<typeof setTimeout> | undefined

function flashRow(userId: number) {
  justAddedUserId.value = userId
  clearTimeout(flashTimer)
  flashTimer = setTimeout(() => { justAddedUserId.value = null }, FLASH_MS)
}

async function addMember(candidate: SharedWorkspaceMemberCandidateVO) {
  const id = props.workspaceId
  if (id == null || addingUserId.value != null || memberIdSet.value.has(candidate.id)) return
  const seq = loadSeq
  addingUserId.value = candidate.id
  try {
    const { data } = await api.post(`/shared-workspaces/${id}/members`, { userId: candidate.id, role: 'MEMBER' })
    const created = data as SharedWorkspaceMemberVO | null
    if (seq !== loadSeq) return
    if (created && Number.isSafeInteger(created.userId)
      && !members.value.some(m => m.userId === created.userId)) {
      members.value.push(created)
      flashRow(created.userId)
    }
    keyword.value = ''
    candidates.value = []
    panelOpen.value = false
    activeIndex.value = -1
    ElMessage.success(`已添加 ${personName(created ?? candidate)}`)
    await nextTick()
    searchInputRef.value?.focus()
  } catch {
    // 失败提示由 api 拦截器统一弹出，这里只需恢复可继续操作的状态
  } finally {
    addingUserId.value = null
  }
}

// ===== 角色 =====

function setRoleMenu(member: SharedWorkspaceMemberVO, open: boolean) {
  if (open) {
    if (rolePendingId.value != null) return
    roleMenuUserId.value = member.userId
    roleActiveIndex.value = Math.max(0, ROLE_OPTIONS.findIndex(opt => opt.value === member.role))
    return
  }
  if (roleMenuUserId.value === member.userId) roleMenuUserId.value = null
}

function onRoleTriggerKeydown(event: KeyboardEvent, member: SharedWorkspaceMemberVO) {
  const open = roleMenuUserId.value === member.userId
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    if (!open) {
      setRoleMenu(member, true)
      return
    }
    const step = event.key === 'ArrowDown' ? 1 : -1
    roleActiveIndex.value = (roleActiveIndex.value + step + ROLE_OPTIONS.length) % ROLE_OPTIONS.length
    return
  }
  if (!open) return
  if (event.key === 'Enter' || event.key === ' ') {
    // 阻止按钮自身再触发一次 click（否则菜单会被重新打开）
    event.preventDefault()
    void requestRoleChange(member, roleActiveValue.value)
    return
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    setRoleMenu(member, false)
    return
  }
  if (event.key === 'Tab') setRoleMenu(member, false)
}

async function requestRoleChange(member: SharedWorkspaceMemberVO, role: SharedWorkspaceRole) {
  setRoleMenu(member, false)
  const id = props.workspaceId
  if (id == null || rolePendingId.value != null || member.role === role) return
  if (member.userId === selfUserId.value && role !== 'ADMIN') {
    try {
      await ElMessageBox.confirm(
        '设为成员后，你将不能再添加成员或修改角色，需要其他管理员恢复。',
        '把自己设为成员？',
        { confirmButtonText: '设为成员', cancelButtonText: '取消', type: 'warning' },
      )
    } catch {
      return
    }
  }
  const seq = loadSeq
  const previous = member.role
  member.role = role
  rolePendingId.value = member.userId
  try {
    const { data } = await api.patch(`/shared-workspaces/${id}/members/${member.userId}`, { role })
    const updated = data as SharedWorkspaceMemberVO | null
    if (seq === loadSeq && (updated?.role === 'ADMIN' || updated?.role === 'MEMBER')) member.role = updated.role
    ElMessage.success(`${personName(member)} 已设为${SHARED_WORKSPACE_ROLE_LABELS[role]}`)
  } catch {
    if (seq === loadSeq) member.role = previous
  } finally {
    if (seq === loadSeq) rolePendingId.value = null
  }
}

// ===== 生命周期 =====

function resetState() {
  clearTimeout(searchTimer)
  clearTimeout(flashTimer)
  searchSeq++
  keyword.value = ''
  searching.value = false
  candidates.value = []
  panelOpen.value = false
  activeIndex.value = -1
  addingUserId.value = null
  justAddedUserId.value = null
  roleMenuUserId.value = null
  rolePendingId.value = null
  loadError.value = false
  loaded.value = false
  workspace.value = null
  members.value = []
}

watch(() => [props.visible, props.workspaceId] as const, ([open]) => {
  if (!open) return
  resetState()
  void load({ focusSearch: true })
}, { immediate: true })

onMounted(() => {
  // 纯 Node 单测用无 DOM 渲染器挂检查器，抽屉也会被创建：没有 document 就不绑事件
  if (typeof document === 'undefined') return
  document.addEventListener('mousedown', onDocumentMouseDown, true)
})

onBeforeUnmount(() => {
  clearTimeout(searchTimer)
  clearTimeout(flashTimer)
  if (typeof document === 'undefined') return
  document.removeEventListener('mousedown', onDocumentMouseDown, true)
})
</script>

<style scoped>
.sw-body {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

/* ===== 头部身份区 ===== */

.sw-head {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

/* 共享工作区默认头像：底色直接复用工作区选择器的 .pp-avatar.is-shared（workspace-picker-list.css），
   不在这里再抄一份渐变——配色调整时抽屉自动跟着变。这里只覆盖尺寸 / 圆角 / 投影，
   background 与 color 留给 .pp-avatar.is-shared（两者同特异性，别在这里写同名字段）。
   自定义头像时底色被图片盖住（.pp-avatar-img 绝对定位铺满），与工作区选择器同一口径。 */
.sw-tile {
  width: 40px;
  height: 40px;
  border-radius: 11px;
  box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.06);
}

.sw-tile-glyph {
  width: 22px;
  height: 22px;
}

.sw-head-main {
  flex: 1;
  min-width: 0;
}

.sw-title {
  font-size: 16px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--aw-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sw-subtitle {
  margin-top: 2px;
  font-size: 12px;
  color: var(--aw-ink-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sw-close {
  flex: none;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--aw-ink-muted);
  cursor: pointer;
}

.sw-close:hover {
  background: var(--aw-surface-hover);
  color: var(--aw-ink);
}

/* ===== 添加成员 ===== */

.sw-add {
  position: relative;
}

.sw-section-label {
  display: block;
  margin-bottom: 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--aw-ink-muted-64);
}

.sw-search {
  position: relative;
  display: flex;
  align-items: center;
}

.sw-search-icon {
  position: absolute;
  left: 11px;
  color: var(--aw-ink-muted);
  pointer-events: none;
}

.sw-search-input {
  width: 100%;
  height: 38px;
  padding: 0 34px;
  border: 1px solid var(--aw-border);
  border-radius: 10px;
  background: var(--aw-surface);
  color: var(--aw-ink);
  font-family: var(--aw-font-text);
  font-size: 14px;
  outline: none;
  transition: border-color 0.15s, box-shadow 0.15s;
}

.sw-search-input::placeholder {
  color: var(--aw-ink-muted-40);
}

.sw-search-input:focus {
  border-color: var(--aw-primary);
  box-shadow: 0 0 0 3px var(--aw-primary-ring);
}

.sw-search-clear {
  position: absolute;
  right: 6px;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--aw-ink-muted);
  cursor: pointer;
}

.sw-search-clear:hover {
  background: var(--aw-surface-hover);
  color: var(--aw-ink);
}

.sw-panel {
  position: absolute;
  z-index: 5;
  top: calc(100% + 6px);
  left: 0;
  right: 0;
  max-height: 264px;
  overflow: auto;
  padding: 4px;
  border: 1px solid var(--aw-hairline);
  border-radius: 12px;
  background: var(--aw-surface);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.12);
}

.sw-panel-state {
  padding: 14px 10px;
  font-size: 13px;
  color: var(--aw-ink-muted);
  text-align: center;
}

.sw-candidates {
  list-style: none;
  margin: 0;
  padding: 0;
}

.sw-candidate {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 10px;
  width: 100%;
  padding: 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--aw-ink);
  font-family: var(--aw-font-text);
  text-align: left;
  cursor: pointer;
}

.sw-candidate.is-active {
  background: var(--aw-surface-hover);
}

.sw-candidate:disabled {
  cursor: default;
  opacity: 0.55;
}

.sw-candidate-add,
.sw-candidate-tag {
  flex: none;
  margin-left: auto;
  font-size: 12px;
  color: var(--aw-ink-muted);
}

.sw-candidate.is-active .sw-candidate-add {
  color: var(--aw-primary);
  font-weight: 600;
}

.sw-readonly {
  margin: 0;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--aw-canvas-parchment);
  color: var(--aw-ink-muted-64);
  font-size: 12px;
  line-height: 1.5;
}

/* ===== 成员列表 ===== */

.sw-group + .sw-group {
  margin-top: 16px;
}

.sw-group-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 4px;
  padding: 0 8px;
  font-size: 12px;
  font-weight: 600;
  color: var(--aw-ink-muted);
}

.sw-count {
  min-width: 18px;
  height: 18px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--aw-canvas-parchment);
  color: var(--aw-ink-muted-64);
  font-size: 11px;
  line-height: 18px;
  text-align: center;
}

.sw-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.sw-item {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px;
  border-radius: 10px;
}

.sw-item:hover {
  background: var(--aw-surface-hover);
}

.sw-item.is-new {
  animation: sw-flash 1.8s ease-out;
}

.sw-person {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.sw-name-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.sw-name {
  font-size: 14px;
  font-weight: 500;
  color: var(--aw-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sw-handle {
  font-size: 12px;
  color: var(--aw-ink-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sw-chip-self {
  flex: none;
  height: 18px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--aw-primary-lighter);
  color: var(--aw-primary);
  font-size: 11px;
  font-weight: 600;
  line-height: 18px;
}

/* 人名头像用圆形，与工作区磁贴的圆角方形区分开；tone 调色板取自 workspace-picker-list.css */
.sw-avatar {
  flex: none;
  position: relative;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  overflow: hidden;
  font-size: 13px;
  font-weight: 600;
  user-select: none;
  box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.055);
}

/* 与侧栏 .avatar-photo 同理：绝对定位铺满，竖图才不会把 grid 的 auto 行轨道撑高（会被裁成只露上半张） */
.sw-avatar img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.sw-avatar.tone-blue { background: linear-gradient(145deg, #e7f0ff, #d5e6ff); color: #1d5fd6; }
.sw-avatar.tone-mint { background: linear-gradient(145deg, #e4f7ee, #cdf0df); color: #197a54; }
.sw-avatar.tone-violet { background: linear-gradient(145deg, #f1ebff, #e2d5ff); color: #683dc4; }
.sw-avatar.tone-orange { background: linear-gradient(145deg, #fff2df, #ffe2bc); color: #b56108; }
.sw-avatar.tone-cyan { background: linear-gradient(145deg, #e2f5fb, #c9ebf6); color: #167391; }
.sw-avatar.tone-rose { background: linear-gradient(145deg, #fdebf0, #fad4df); color: #b8335b; }
.sw-avatar.tone-slate { background: linear-gradient(145deg, #eceef2, #dfe2e8); color: #5b6472; }

[data-theme="dark"] .sw-avatar.tone-blue { background: linear-gradient(145deg, #1b2f52, #162642); color: #7bb2ff; }
[data-theme="dark"] .sw-avatar.tone-mint { background: linear-gradient(145deg, #16382b, #112b21); color: #63d8a3; }
[data-theme="dark"] .sw-avatar.tone-violet { background: linear-gradient(145deg, #2d204a, #23183b); color: #bda1ff; }
[data-theme="dark"] .sw-avatar.tone-orange { background: linear-gradient(145deg, #422c14, #33220f); color: #f7b267; }
[data-theme="dark"] .sw-avatar.tone-cyan { background: linear-gradient(145deg, #153542, #102933); color: #67d1ed; }
[data-theme="dark"] .sw-avatar.tone-rose { background: linear-gradient(145deg, #421c2a, #331520); color: #f58ba9; }
[data-theme="dark"] .sw-avatar.tone-slate { background: linear-gradient(145deg, #2c2f36, #23262c); color: #9ea6b5; }

/* ===== 角色 ===== */

.sw-role-trigger {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--aw-border);
  border-radius: 999px;
  background: var(--aw-surface);
  color: var(--aw-ink-muted-80);
  font-family: var(--aw-font-text);
  font-size: 12px;
  cursor: pointer;
  transition: border-color 0.15s, background-color 0.15s, color 0.15s;
}

.sw-role-trigger:hover,
.sw-role-trigger.is-open {
  border-color: var(--aw-primary-line);
  background: var(--aw-primary-soft);
  color: var(--aw-ink);
}

.sw-role-trigger.is-pending {
  opacity: 0.6;
  cursor: progress;
}

.sw-role-caret {
  transition: transform 0.15s;
}

.sw-role-trigger.is-open .sw-role-caret {
  transform: rotate(180deg);
}

.sw-role-text {
  flex: none;
  font-size: 12px;
  color: var(--aw-ink-muted);
}

.sw-badge {
  flex: none;
  display: inline-flex;
  align-items: center;
  height: 24px;
  padding: 0 8px;
  border-radius: 999px;
  background: var(--aw-canvas-parchment);
  color: var(--aw-ink-muted-64);
  font-size: 12px;
  cursor: default;
}

.sw-role-opt + .sw-role-opt {
  margin-top: 2px;
}

.sw-role-opt {
  display: flex;
  flex-direction: column;
  justify-content: flex-start;
  align-items: stretch;
  gap: 2px;
  width: 100%;
  padding: 8px 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--aw-ink);
  font-family: var(--aw-font-text);
  text-align: left;
  cursor: pointer;
}

.sw-role-opt:hover,
.sw-role-opt.is-active {
  background: var(--aw-surface-hover);
}

.sw-role-opt-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 13px;
  font-weight: 600;
}

.sw-role-opt-check {
  color: var(--aw-primary);
}

.sw-role-opt-desc {
  font-size: 12px;
  line-height: 1.4;
  color: var(--aw-ink-muted);
}

/* ===== 状态 ===== */

.sw-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 28px 0;
  font-size: 13px;
  color: var(--aw-ink-muted);
}

.sw-retry {
  height: 30px;
  padding: 0 14px;
  border: 1px solid var(--aw-border);
  border-radius: 8px;
  background: var(--aw-surface);
  color: var(--aw-ink);
  font-family: var(--aw-font-text);
  font-size: 13px;
  cursor: pointer;
}

.sw-retry:hover {
  border-color: var(--aw-primary-line);
  background: var(--aw-primary-soft);
}

.sw-skeleton-bar {
  height: 38px;
  border-radius: 10px;
  background: var(--aw-canvas-parchment);
  animation: sw-pulse 1.4s ease-in-out infinite;
}

.sw-skeleton-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px;
}

.sw-skeleton-avatar {
  flex: none;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  background: var(--aw-canvas-parchment);
  animation: sw-pulse 1.4s ease-in-out infinite;
}

.sw-skeleton-lines {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.sw-skeleton-line {
  width: 46%;
  height: 10px;
  border-radius: 5px;
  background: var(--aw-canvas-parchment);
  animation: sw-pulse 1.4s ease-in-out infinite;
}

.sw-skeleton-line.is-short {
  width: 28%;
}

.sw-foot {
  padding-top: 12px;
  border-top: 1px solid var(--aw-divider);
  font-size: 12px;
  line-height: 1.7;
  color: var(--aw-ink-muted);
}

.sw-foot p {
  margin: 0;
}

.sw-foot b {
  margin-right: 6px;
  font-weight: 600;
  color: var(--aw-ink-muted-80);
}

@keyframes sw-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.55; }
}

@keyframes sw-flash {
  from { background: var(--aw-primary-lighter); }
  to { background: transparent; }
}

@media (prefers-reduced-motion: reduce) {
  .sw-skeleton-bar,
  .sw-skeleton-avatar,
  .sw-skeleton-line {
    animation: none;
  }

  .sw-item.is-new {
    animation: none;
    background: var(--aw-primary-lighter);
  }
}
</style>
