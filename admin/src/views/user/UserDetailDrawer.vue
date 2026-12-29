<template>
  <el-drawer
    :model-value="visible"
    :title="drawerTitle"
    :size="isMobile ? '100%' : '70%'"
    destroy-on-close
    @update:model-value="$emit('update:visible', $event)"
    @open="handleOpen"
  >
    <div v-if="user" class="user-detail">
      <el-descriptions :column="isMobile ? 1 : 3" size="small" border class="user-summary">
        <el-descriptions-item label="头像">
          <el-avatar :size="40" :src="resolveAvatarUrl(user.avatarUrl)">
            {{ (user.displayName || user.username)?.slice(0, 1) || 'U' }}
          </el-avatar>
        </el-descriptions-item>
        <el-descriptions-item label="用户名">{{ user.username }}</el-descriptions-item>
        <el-descriptions-item label="显示名称">{{ user.displayName || '-' }}</el-descriptions-item>
        <el-descriptions-item label="邮箱">{{ user.email || '-' }}</el-descriptions-item>
        <el-descriptions-item label="角色">
          <el-tag v-for="name in user.roleNames || []" :key="name" size="small" class="role-tag">{{ name }}</el-tag>
          <span v-if="!user.roleNames?.length">-</span>
        </el-descriptions-item>
        <el-descriptions-item label="状态">
          <el-tag :type="statusTagType(user.status)" size="small">
            {{ statusLabel(user.status) }}
          </el-tag>
        </el-descriptions-item>
        <el-descriptions-item label="最后登录">{{ formatDateTime(user.lastLoginAt) || '-' }}</el-descriptions-item>
      </el-descriptions>

      <div v-if="canManageContainer" class="drawer-actions">
        <el-button type="warning" size="small" :loading="recycling" @click="recycleContainer">重建容器</el-button>
        <span class="action-hint">重建会「停 → 删 → 重新创建」该用户容器，中断容器内正在执行的任务（仅 Docker 模式）</span>
      </div>

      <el-tabs v-model="activeTab" class="detail-tabs">
        <!-- 会话 -->
        <el-tab-pane label="会话" name="sessions">
          <el-table :data="sessions" v-loading="loadingTabs['sessions']" size="small" stripe>
            <template #empty><el-empty description="暂无会话" :image-size="48" /></template>
            <el-table-column prop="id" label="ID" width="64" />
            <el-table-column prop="title" label="标题" min-width="180" show-overflow-tooltip />
            <el-table-column prop="agentName" label="Agent" width="110" show-overflow-tooltip />
            <el-table-column prop="phase" label="阶段" width="100">
              <template #default="{ row }">
                <el-tag :type="phaseTagType(row.phase, row.pendingQuestionCount)" size="small">{{ phaseLabel(row.phase, row.pendingQuestionCount) }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column prop="createdAt" label="创建时间" width="160" :formatter="formatDateTimeColumn" />
            <el-table-column label="操作" width="80" fixed="right">
              <template #default="{ row }">
                <el-button type="primary" link size="small" @click="goSession(row)">查看</el-button>
              </template>
            </el-table-column>
          </el-table>
          <div class="tab-footer">
            <el-pagination
              v-model:current-page="sessionsPage"
              layout="prev, pager, next, total"
              :total="sessionsTotal"
              :page-size="TAB_PAGE_SIZE"
              @current-change="() => loadTab('sessions')"
            />
          </div>
        </el-tab-pane>

        <!-- 用量（lazy：首个懒加载 Tab，首次激活才请求 summary/trends；其余 Tab 由 handleOpen 预载） -->
        <el-tab-pane v-if="canViewUsage" label="用量" name="usage" lazy>
          <UserUsageTab :user-id="user.id" />
        </el-tab-pane>

        <!-- 模型偏好（lazy：首次激活才请求；读 user:read，写操作由组件按 user:write 禁用） -->
        <el-tab-pane v-if="canViewModels" label="模型偏好" name="models" lazy>
          <UserAgentModelPreferences :user-id="user.id" />
        </el-tab-pane>

        <!-- 定时任务 -->
        <el-tab-pane label="定时任务" name="tasks">
          <el-table :data="tasks" v-loading="loadingTabs['tasks']" size="small" stripe>
            <template #empty><el-empty description="暂无定时任务" :image-size="48" /></template>
            <el-table-column prop="id" label="ID" width="64" />
            <el-table-column prop="name" label="任务名称" min-width="150" show-overflow-tooltip />
            <el-table-column prop="cronExpression" label="Cron" width="130" show-overflow-tooltip />
            <el-table-column prop="status" label="状态" width="80">
              <template #default="{ row }">
                <el-tag :type="row.status === 'ACTIVE' ? 'success' : 'info'" size="small">
                  {{ row.status === 'ACTIVE' ? '启用' : '暂停' }}
                </el-tag>
              </template>
            </el-table-column>
            <el-table-column prop="lastExecutionStatus" label="上次执行" width="90">
              <template #default="{ row }">
                <span v-if="row.lastExecutionStatus">{{ execStatusLabel(row.lastExecutionStatus) }}</span>
                <span v-else class="text-muted">-</span>
              </template>
            </el-table-column>
            <el-table-column prop="nextFireTime" label="下次触发" width="160" :formatter="formatDateTimeColumn" />
          </el-table>
          <div class="tab-footer">
            <el-pagination
              v-model:current-page="tasksPage"
              layout="prev, pager, next, total"
              :total="tasksTotal"
              :page-size="TAB_PAGE_SIZE"
              @current-change="() => loadTab('tasks')"
            />
          </div>
        </el-tab-pane>

        <!-- 快捷指令 -->
        <el-tab-pane label="快捷指令" name="commands">
          <el-table :data="commands" v-loading="loadingTabs['commands']" size="small" stripe>
            <template #empty><el-empty description="暂无快捷指令" :image-size="48" /></template>
            <el-table-column prop="id" label="ID" width="64" />
            <el-table-column prop="name" label="名称" width="160" show-overflow-tooltip />
            <el-table-column prop="content" label="内容" min-width="240" show-overflow-tooltip />
            <el-table-column prop="createdAt" label="创建时间" width="160" :formatter="formatDateTimeColumn" />
          </el-table>
        </el-tab-pane>

        <!-- 个人技能 -->
        <el-tab-pane label="个人技能" name="skills">
          <el-table :data="skills" v-loading="loadingTabs['skills']" size="small" stripe>
            <template #empty><el-empty description="暂无个人技能" :image-size="48" /></template>
            <el-table-column prop="name" label="名称" width="180" show-overflow-tooltip />
            <el-table-column prop="description" label="描述" min-width="240" show-overflow-tooltip>
              <template #default="{ row }">{{ row.description || '-' }}</template>
            </el-table-column>
            <el-table-column prop="folderPath" label="目录" min-width="160" show-overflow-tooltip />
          </el-table>
        </el-tab-pane>

        <!-- 记忆（lazy + memory:read 门控；面板定人模式自带加载/筛选/管理操作，写操作另需 memory:write） -->
        <el-tab-pane v-if="canViewMemory" label="记忆" name="memory" lazy>
          <MemoryManagePanel :fixed-user-id="user.id" :fixed-user-label="user.displayName || user.username" />
        </el-tab-pane>

        <!-- Git 凭证 -->
        <el-tab-pane label="Git 凭证" name="git">
          <el-table :data="gitCredentials" v-loading="loadingTabs['git']" size="small" stripe>
            <template #empty><el-empty description="暂无 Git 凭证" :image-size="48" /></template>
            <el-table-column prop="id" label="ID" width="64" />
            <el-table-column prop="domain" label="域名" width="180" />
            <el-table-column label="Token" width="140">
              <template #default="{ row }">
                <span class="git-token-hint">{{ row.accessToken || '-' }}</span>
              </template>
            </el-table-column>
            <el-table-column prop="description" label="备注" min-width="160" show-overflow-tooltip>
              <template #default="{ row }">{{ row.description || '-' }}</template>
            </el-table-column>
            <el-table-column prop="updatedAt" label="更新时间" width="160" :formatter="formatDateTimeColumn" />
            <el-table-column v-if="canWrite" label="操作" width="80" fixed="right">
              <template #default="{ row }">
                <el-button type="danger" link size="small" @click="handleDeleteGitCredential(row)">删除</el-button>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>

        <!-- 环境变量（需求变更 c：管理员只读可见，键名明文 + 值掩码） -->
        <el-tab-pane label="环境变量" name="env">
          <el-alert
            type="info"
            :closable="false"
            show-icon
            title="只读视图。查看行为将被审计。值已脱敏，无法查看明文；管理员不可代配用户变量。"
            class="env-readonly-tip"
          />
          <el-table :data="envVariables" v-loading="loadingTabs['env']" size="small" stripe>
            <template #empty><el-empty description="暂无环境变量" :image-size="48" /></template>
            <el-table-column label="作用域" width="150" show-overflow-tooltip>
              <template #default="{ row }">
                <span>{{ row.workspacePath || '全局' }}</span>
              </template>
            </el-table-column>
            <el-table-column prop="envKey" label="变量名" min-width="160" show-overflow-tooltip />
            <el-table-column prop="maskedValue" label="值" width="170" show-overflow-tooltip />
            <el-table-column prop="note" label="备注" min-width="140" show-overflow-tooltip>
              <template #default="{ row }">{{ row.note || '-' }}</template>
            </el-table-column>
            <el-table-column prop="updatedAt" label="更新时间" width="160" :formatter="formatDateTimeColumn" />
          </el-table>
        </el-tab-pane>

        <!-- MCP 服务器 -->
        <el-tab-pane label="MCP 服务器" name="mcp">
          <el-table :data="mcpServers" v-loading="loadingTabs['mcp']" size="small" stripe>
            <template #empty><el-empty description="暂无个人 MCP 服务器" :image-size="48" /></template>
            <el-table-column prop="id" label="ID" width="64" />
            <el-table-column prop="name" label="名称" width="160" show-overflow-tooltip />
            <el-table-column prop="serverType" label="类型" width="90" />
            <el-table-column prop="command" label="命令 / URL" min-width="220" show-overflow-tooltip>
              <template #default="{ row }">{{ row.command || row.url || '-' }}</template>
            </el-table-column>
            <el-table-column prop="status" label="状态" width="90">
              <template #default="{ row }">
                <el-tag :type="row.status === 'ENABLED' ? 'success' : 'info'" size="small">
                  {{ row.status === 'ENABLED' ? '启用' : '停用' }}
                </el-tag>
              </template>
            </el-table-column>
          </el-table>
        </el-tab-pane>
      </el-tabs>
    </div>
  </el-drawer>
</template>

<script setup lang="ts">
import { ref, reactive, computed } from 'vue'
import { api, apiGet, apiPost } from '../../api'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { resolveAvatarUrl } from '../../utils/avatar'
import { formatDateTime, formatDateTimeColumn } from '../../utils/datetime'
// 复用全站统一的阶段文案（含 IDLE / WAITING_APPROVAL），勿在本页自造映射
import { phaseLabel } from '../../utils/labels'
import { useAuthStore } from '../../stores/auth'
import { useBreakpoint } from '../../composables/useBreakpoint'
import UserUsageTab from './components/UserUsageTab.vue'
import UserAgentModelPreferences from './components/UserAgentModelPreferences.vue'
import MemoryManagePanel from '../memory/components/MemoryManagePanel.vue'

interface UserRow {
  id: number
  username: string
  displayName?: string | null
  email?: string | null
  avatarUrl?: string | null
  status?: number
  roleNames?: string[]
  lastLoginAt?: string | null
}

const props = defineProps<{
  visible: boolean
  user: UserRow | null
  /** 深链定位 Tab（/users?detail=&tab=usage 或 tab=memory）；非法/无权限值回落 sessions。 */
  initialTab?: string
}>()

defineEmits<{
  (e: 'update:visible', value: boolean): void
}>()

const TAB_PAGE_SIZE = 10

const authStore = useAuthStore()
const router = useRouter()
const { isMobile } = useBreakpoint()

const activeTab = ref('sessions')
// 六个 Tab 的数据是并行加载的，加载态必须按 Tab 独立记录：
// 早期用单个字符串 ref，后发起的请求会覆盖先发起的，最先返回的又把它清空，
// 结果默认展示的「会话」Tab 几乎从不显示骨架，其余在途 Tab 也提前失去 spinner。
const loadingTabs = reactive<Record<string, boolean>>({})
const canWrite = computed(() => authStore.hasPermission('user:write'))
/** 容器重建（Docker 模式，V177）：独立权限 container:manage，默认仅管理员角色。 */
const canManageContainer = computed(() => authStore.hasPermission('container:manage'))
/** 用量 Tab（2026-11-10 用户用量方案）：与用量分析同语义 analytics:read；无权限整 Tab 不渲染。 */
const canViewUsage = computed(() => authStore.hasPermission('analytics:read'))
/** 记忆 Tab（2026-11-13 用户详情记忆管理）：读 memory:read，写操作由面板按 memory:write 控制显隐。 */
const canViewMemory = computed(() => authStore.hasPermission('memory:read'))
/** 模型偏好 Tab（2026-12-15 用户级 Agent 默认模型）：读 user:read，写操作由组件按 user:write 禁用。 */
const canViewModels = computed(() => authStore.hasPermission('user:read'))
const recycling = ref(false)

async function recycleContainer() {
  if (!props.user) return
  try {
    await ElMessageBox.confirm(
      `将重建用户「${props.user.displayName || props.user.username}」的容器（停 → 删 → 重新创建），会中断容器内正在执行的 shell / 终端 / 任务。确定继续？`,
      '重建容器',
      { confirmButtonText: '重建', cancelButtonText: '取消', type: 'warning' },
    )
  } catch {
    return
  }
  recycling.value = true
  try {
    const data = await apiPost(`/users/${props.user.id}/container/recycle`, {}, { skipErrorToast: true })
    const status = data?.status as string | undefined
    if (status === 'rebuilt') ElMessage.success('容器已重建')
    else if (status === 'removed') ElMessage.success('残留容器已删除（后端重启后不在册），下次使用时自动按最新配置重建')
    else if (status === 'none') ElMessage.info('该用户当前没有在册容器，下次使用时按最新配置创建')
    else if (status === 'skipped-busy') ElMessage.warning('容器内有正在运行的任务，已跳过；可在「系统设置 → 容器管理」勾选强制重建')
    else ElMessage.error(`重建失败：${data?.error || '未知错误'}`)
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.message || e?.message || '重建失败')
  } finally {
    recycling.value = false
  }
}

const drawerTitle = computed(() =>
  props.user ? `用户详情 - ${props.user.displayName || props.user.username}` : '用户详情'
)

const sessions = ref<any[]>([])
const sessionsPage = ref(1)
const sessionsTotal = ref(0)

const tasks = ref<any[]>([])
const tasksPage = ref(1)
const tasksTotal = ref(0)

const commands = ref<any[]>([])
const skills = ref<any[]>([])
const gitCredentials = ref<any[]>([])
const envVariables = ref<any[]>([])
const mcpServers = ref<any[]>([])

function phaseTagType(phase: string, pendingQuestionCount?: number): 'primary' | 'success' | 'danger' | 'warning' | 'info' {
  if (phase === 'RUNNING' && (pendingQuestionCount ?? 0) > 0) return 'warning'
  switch (phase) {
    case 'RUNNING': return 'primary'
    case 'RESUMING': return 'primary'
    case 'WAITING_APPROVAL': return 'warning'
    case 'COMPLETED': return 'success'
    case 'FAILED': return 'danger'
    case 'CANCELLED': return 'warning'
    default: return 'info'
  }
}

/** 用户状态三态：1=启用 0=禁用 null=未设置（与后端 validateUserStatus 注释、列表页一致）。 */
function statusTagType(status?: number | null): 'success' | 'danger' | 'info' {
  if (status === 1) return 'success'
  if (status === 0) return 'danger'
  return 'info'
}

function statusLabel(status?: number | null): string {
  if (status === 1) return '启用'
  if (status === 0) return '禁用'
  return '未设置'
}

function execStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    COMPLETED: '成功', FAILED: '失败', SKIPPED: '跳过', QUEUED: '排队中'
  }
  return labels[status] || status
}

function handleOpen() {
  // 深链可指定 initialTab；目标 Tab 无权限（如 usage 未授 analytics:read / memory 未授 memory:read）时回落会话
  activeTab.value = props.initialTab === 'usage' && canViewUsage.value ? 'usage'
    : props.initialTab === 'memory' && canViewMemory.value ? 'memory'
      : props.initialTab === 'models' && canViewModels.value ? 'models'
        : 'sessions'
  sessionsPage.value = 1
  tasksPage.value = 1
  // 抽屉复用同一组件实例：先清空上一位用户的数据，避免加载期间透出旧明细
  sessions.value = []
  tasks.value = []
  commands.value = []
  skills.value = []
  gitCredentials.value = []
  envVariables.value = []
  mcpServers.value = []
  sessionsTotal.value = 0
  tasksTotal.value = 0
  void loadTab('sessions')
  void loadTab('tasks')
  void loadTab('commands')
  void loadTab('skills')
  void loadTab('git')
  void loadTab('env')
  void loadTab('mcp')
}

/**
 * 七个 tab 的取数表（OD-25 表驱动）：结构统一为
 * 「置 loadingTabs → 取数 → 赋值」；loading 的置位/复位与拦截器错误的吞掉
 * 统一在 loadTab 里，各条目只写差异部分（URL / 参数 / 赋值目标）。
 */
const tabLoaders: Record<string, () => Promise<void>> = {
  sessions: async () => {
    const data = await apiGet('/admin/sessions', {
      params: { userId: props.user!.id, page: sessionsPage.value, size: TAB_PAGE_SIZE }
    })
    sessions.value = data?.records || []
    sessionsTotal.value = data?.total || 0
  },
  tasks: async () => {
    const data = await apiGet('/scheduled-tasks/all', {
      params: { userId: props.user!.id, pageNum: tasksPage.value, pageSize: TAB_PAGE_SIZE }
    })
    tasks.value = data?.records || []
    tasksTotal.value = data?.total || 0
  },
  commands: async () => {
    commands.value = (await apiGet('/admin/user-commands', { params: { userId: props.user!.id } })) || []
  },
  skills: async () => {
    skills.value = (await apiGet('/admin/user-skills', { params: { userId: props.user!.id } })) || []
  },
  git: async () => {
    gitCredentials.value = (await apiGet(`/admin/users/${props.user!.id}/git-credentials`)) || []
  },
  env: async () => {
    // 用户层 + 全部工作区层（只读）：合并展示，workspacePath 为空即用户全局
    const [userResp, workspaceResp] = await Promise.all([
      apiGet(`/admin/users/${props.user!.id}/env-variables`),
      apiGet(`/admin/users/${props.user!.id}/workspace-env-variables`)
    ])
    envVariables.value = [...(userResp || []), ...(workspaceResp || [])]
  },
  mcp: async () => {
    mcpServers.value = (await apiGet(`/admin/users/${props.user!.id}/mcp-servers`)) || []
  },
}

async function loadTab(name: string) {
  if (!props.user) return
  const loader = tabLoaders[name]
  if (!loader) return
  loadingTabs[name] = true
  try {
    await loader()
  } catch { /* 拦截器已提示失败 */ } finally {
    loadingTabs[name] = false
  }
}

async function handleDeleteGitCredential(row: any) {
  if (!props.user) return
  try {
    await ElMessageBox.confirm(
      `确定删除用户「${props.user.displayName || props.user.username}」的 ${row.domain} 凭证吗？`,
      '删除 Git 凭证',
      { confirmButtonText: '确认删除', cancelButtonText: '取消', type: 'warning' }
    )
  } catch {
    return
  }
  try {
    await api.delete(`/admin/users/${props.user.id}/git-credentials/${row.id}`)
    ElMessage.success('已删除')
    void loadTab('git')
  } catch { /* 拦截器已提示失败 */ }
}

function goSession(row: any) {
  router.push(`/sessions/${row.id}`)
}
</script>

<style scoped>
.user-summary {
  margin-bottom: 16px;
}

.drawer-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: -4px 0 14px;
}

.action-hint {
  font-size: 12px;
  color: var(--mao-muted);
}

.role-tag {
  margin-right: 4px;
}

.env-readonly-tip {
  margin-bottom: 12px;
}

.git-token-hint {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
}

.text-muted {
  color: var(--mao-muted);
}

.tab-footer {
  margin-top: 12px;
  display: flex;
  justify-content: flex-end;
}
</style>
