<template>
  <el-drawer
    :model-value="visible"
    :title="title"
    :size="isMobile ? '100%' : '380px'"
    append-to-body
    @close="emit('update:visible', false)"
  >
    <div class="sw-members">
      <div v-if="canManage" class="sw-rename">
        <el-input v-model="renameDraft" maxlength="64" placeholder="共享工作区名称" />
        <el-button type="primary" :disabled="renaming || !renameDraft.trim()" @click="rename">保存名称</el-button>
      </div>

      <div v-if="canManage" class="sw-add">
        <el-input
          v-model="keyword"
          placeholder="搜索用户名或显示名"
          clearable
          @input="searchCandidates"
        />
        <div v-if="candidates.length" class="sw-candidates">
          <button
            v-for="c in candidates"
            :key="c.id"
            type="button"
            class="sw-candidate"
            @click="addMember(c.id)"
          >
            <span>{{ c.displayName || c.username }}</span>
            <span class="sw-candidate-sub">{{ c.username }}</span>
          </button>
        </div>
      </div>

      <div v-if="loading" class="sw-empty">加载中</div>
      <div v-else-if="members.length === 0" class="sw-empty">还没有成员</div>
      <ul v-else class="sw-list">
        <li v-for="m in members" :key="m.userId" class="sw-item">
          <span class="sw-name">{{ m.displayName || m.username }}</span>
          <span class="sw-role">{{ SHARED_WORKSPACE_ROLE_LABELS[m.role] }}</span>
          <el-select
            v-if="canManage && m.userId !== creatorUserId"
            :model-value="m.role"
            size="small"
            class="sw-role-select"
            @change="(role: SharedWorkspaceRole) => changeRole(m.userId, role)"
          >
            <el-option value="ADMIN" :label="SHARED_WORKSPACE_ROLE_LABELS.ADMIN" />
            <el-option value="MEMBER" :label="SHARED_WORKSPACE_ROLE_LABELS.MEMBER" />
          </el-select>
        </li>
      </ul>
    </div>
  </el-drawer>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import type { SharedWorkspaceMemberCandidateVO, SharedWorkspaceMemberVO, SharedWorkspaceRole, SharedWorkspaceVO } from '@mao/contracts'
import { api } from '../../api'
import { SHARED_WORKSPACE_ROLE_LABELS } from '../../utils/sharedWorkspaceLabels'

const props = defineProps<{
  visible: boolean
  workspaceId: number | null
  isMobile?: boolean
}>()

const emit = defineEmits<{
  'update:visible': [value: boolean]
  renamed: [name: string]
}>()

const loading = ref(false)
const renaming = ref(false)
const workspace = ref<SharedWorkspaceVO | null>(null)
const members = ref<SharedWorkspaceMemberVO[]>([])
const candidates = ref<SharedWorkspaceMemberCandidateVO[]>([])
const keyword = ref('')
const renameDraft = ref('')

const title = computed(() => workspace.value?.name ? `成员 · ${workspace.value.name}` : '共享工作区成员')
const canManage = computed(() => workspace.value?.role === 'ADMIN')
const creatorUserId = computed(() => workspace.value?.creatorUserId ?? null)

async function load() {
  if (props.workspaceId == null) return
  loading.value = true
  try {
    const listRes = await api.get('/shared-workspaces')
    const rows = Array.isArray(listRes.data) ? listRes.data as SharedWorkspaceVO[] : []
    workspace.value = rows.find(r => r.id === props.workspaceId) ?? null
    renameDraft.value = workspace.value?.name ?? ''
    const memberRes = await api.get(`/shared-workspaces/${props.workspaceId}/members`)
    members.value = Array.isArray(memberRes.data) ? memberRes.data : []
  } finally {
    loading.value = false
  }
}

async function rename() {
  if (props.workspaceId == null) return
  renaming.value = true
  try {
    const { data } = await api.patch(`/shared-workspaces/${props.workspaceId}`, { name: renameDraft.value })
    workspace.value = data
    emit('renamed', data?.name ?? renameDraft.value)
    ElMessage.success('已更新共享名称')
  } finally {
    renaming.value = false
  }
}

let searchTimer: ReturnType<typeof setTimeout> | undefined
function searchCandidates() {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(async () => {
    const q = keyword.value.trim()
    if (!q) {
      candidates.value = []
      return
    }
    const { data } = await api.get('/shared-workspaces/member-candidates', { params: { keyword: q } })
    candidates.value = Array.isArray(data) ? data : []
  }, 250)
}

async function addMember(userId: number) {
  if (props.workspaceId == null) return
  await api.post(`/shared-workspaces/${props.workspaceId}/members`, { userId, role: 'MEMBER' })
  keyword.value = ''
  candidates.value = []
  await load()
}

async function changeRole(userId: number, role: SharedWorkspaceRole) {
  if (props.workspaceId == null) return
  await api.patch(`/shared-workspaces/${props.workspaceId}/members/${userId}`, { role })
  await load()
}

watch(() => [props.visible, props.workspaceId] as const, ([open]) => {
  if (open) void load()
})
</script>

<style scoped>
.sw-members { display: flex; flex-direction: column; gap: 12px; }
.sw-rename, .sw-add { display: flex; flex-direction: column; gap: 8px; }
.sw-candidates { display: flex; flex-direction: column; gap: 4px; }
.sw-candidate {
  display: flex; justify-content: space-between; gap: 8px;
  border: 1px solid var(--aw-divider); background: var(--aw-surface-pearl);
  border-radius: 8px; padding: 8px 10px; cursor: pointer; text-align: left;
}
.sw-candidate-sub { color: var(--aw-ink-muted); font-size: 12px; }
.sw-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.sw-item { display: flex; align-items: center; gap: 8px; }
.sw-name { flex: 1; min-width: 0; }
.sw-role { color: var(--aw-ink-muted); font-size: 12px; }
.sw-role-select { width: 110px; }
.sw-empty { color: var(--aw-ink-muted); }
</style>
