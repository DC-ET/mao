<template>
  <el-card v-if="todos.length > 0 || children.length > 0" class="execution-meta-card">
    <template #header>
      <div class="meta-header">
        <span class="card-header">执行台账</span>
        <span v-if="loading" class="meta-loading">刷新中…</span>
      </div>
    </template>

    <section v-if="todos.length > 0" class="meta-section" aria-label="任务清单">
      <div class="section-title">
        <span>任务清单</span>
        <span class="todo-progress">{{ completedCount }}/{{ todos.length }} 已完成</span>
      </div>
      <el-progress :percentage="todoPercentage" :show-text="false" :stroke-width="6" />
      <ul class="todo-list">
        <li v-for="todo in todos" :key="todo.id" :class="`todo-${todo.status}`">
          <span class="todo-mark" aria-hidden="true">
            <el-icon v-if="todo.status === 'completed'"><Select /></el-icon>
            <el-icon v-else-if="todo.status === 'in_progress'"><Loading /></el-icon>
            <span v-else class="todo-dot" />
          </span>
          <span class="todo-content">{{ todo.content }}</span>
          <span class="todo-status">{{ todoStatusLabel(todo.status) }}</span>
        </li>
      </ul>
    </section>

    <section v-if="children.length > 0" class="meta-section" aria-label="子会话">
      <div class="section-title">
        <span>子会话</span>
        <span class="child-count">{{ children.length }} 个</span>
      </div>
      <div class="child-list">
        <router-link
          v-for="child in children"
          :key="`${child.kind}-${child.id}`"
          class="child-row"
          :to="`/sessions/${child.id}`"
        >
          <el-tag :type="child.kind === 'subagent' ? 'primary' : 'warning'" size="small">
            {{ child.kind === 'subagent' ? '子代理' : '边路任务' }}
          </el-tag>
          <span class="child-title" :title="child.title ?? undefined">{{ child.title || `会话 #${child.id}` }}</span>
          <span v-if="child.agentType" class="child-detail">{{ child.agentType }}</span>
          <el-tag :type="phaseTagType(child.phase)" size="small">{{ phaseLabel(child.phase) }}</el-tag>
          <el-icon class="child-arrow"><ArrowRight /></el-icon>
        </router-link>
      </div>
    </section>
  </el-card>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowRight, Loading, Select } from '@element-plus/icons-vue'
import { api } from '../../../api'
import { phaseLabel } from '../../../utils/labels'

interface TodoItem {
  id: number
  content: string
  status: 'pending' | 'in_progress' | 'completed'
}

interface ChildSession {
  id: number
  title?: string | null
  phase?: string
  kind: 'side-task' | 'subagent'
  agentType?: string | null
}

const props = withDefaults(defineProps<{
  sessionId?: number | string
  active?: boolean
}>(), {
  active: false,
})

const todos = ref<TodoItem[]>([])
const children = ref<ChildSession[]>([])
const loading = ref(false)
let timer: ReturnType<typeof setInterval> | null = null
let disposed = false

const completedCount = computed(() => todos.value.filter(todo => todo.status === 'completed').length)
const todoPercentage = computed(() => todos.value.length === 0
  ? 0
  : Math.round(completedCount.value / todos.value.length * 100))

function todoStatusLabel(status: TodoItem['status']): string {
  if (status === 'completed') return '已完成'
  if (status === 'in_progress') return '进行中'
  return '待处理'
}

function phaseTagType(phase?: string): 'primary' | 'success' | 'danger' | 'warning' | 'info' {
  switch (phase) {
    case 'RUNNING': return 'primary'
    case 'COMPLETED': return 'success'
    case 'FAILED': return 'danger'
    case 'CANCELLED': return 'warning'
    default: return 'info'
  }
}

async function load(): Promise<void> {
  const id = props.sessionId
  if (id == null || id === '' || loading.value || disposed) return
  loading.value = true
  try {
    const [todoRes, sideRes, subagentRes] = await Promise.allSettled([
      api.get(`/admin/sessions/${id}/todos`, { skipErrorToast: true }),
      api.get(`/admin/sessions/${id}/side-tasks`, { params: { recursive: 1 }, skipErrorToast: true }),
      api.get(`/admin/sessions/${id}/subagents`, { skipErrorToast: true }),
    ])
    if (disposed || String(props.sessionId) !== String(id)) return
    if (todoRes.status === 'fulfilled') {
      const data = (todoRes.value as { data?: unknown }).data
      todos.value = Array.isArray(data) ? data as TodoItem[] : []
    }
    const nextChildren: ChildSession[] = []
    if (sideRes.status === 'fulfilled') {
      const data = (sideRes.value as { data?: unknown }).data
      if (Array.isArray(data)) {
        nextChildren.push(...data.map(item => ({
          id: Number(item.id),
          title: item.title,
          phase: item.phase,
          kind: 'side-task' as const,
        })))
      }
    }
    if (subagentRes.status === 'fulfilled') {
      const data = (subagentRes.value as { data?: unknown }).data
      if (Array.isArray(data)) {
        nextChildren.push(...data.map(item => ({
          id: Number(item.id),
          title: item.title,
          phase: item.phase,
          agentType: item.agentType,
          kind: 'subagent' as const,
        })))
      }
    }
    children.value = nextChildren
  } finally {
    loading.value = false
  }
}

function restartTimer(): void {
  if (timer != null) clearInterval(timer)
  timer = null
  if (props.active && props.sessionId != null) {
    timer = setInterval(() => { void load() }, 5000)
  }
}

watch(() => props.sessionId, () => {
  todos.value = []
  children.value = []
  void load()
  restartTimer()
})
watch(() => props.active, active => {
  restartTimer()
  if (!active) void load()
})
onMounted(() => {
  void load()
  restartTimer()
})
onBeforeUnmount(() => {
  disposed = true
  if (timer != null) clearInterval(timer)
})
</script>

<style scoped>
.execution-meta-card {
  margin-bottom: 16px;
}

.meta-header,
.section-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.meta-loading,
.child-count,
.todo-progress {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.meta-section + .meta-section {
  margin-top: 20px;
  padding-top: 16px;
  border-top: 1px solid var(--el-border-color-lighter);
}

.section-title {
  margin-bottom: 10px;
  font-weight: 600;
}

.todo-list {
  margin: 10px 0 0;
  padding: 0;
  list-style: none;
}

.todo-list li {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 6px 0;
  color: var(--el-text-color-regular);
  font-size: 13px;
  line-height: 1.5;
}

.todo-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 20px;
  flex: 0 0 16px;
  color: var(--el-color-success);
}

.todo-dot {
  width: 8px;
  height: 8px;
  border: 1px solid var(--el-text-color-placeholder);
  border-radius: 50%;
}

.todo-in_progress .todo-mark {
  color: var(--el-color-primary);
}

.todo-completed .todo-content {
  color: var(--el-text-color-secondary);
  text-decoration: line-through;
}

.todo-content {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}

.todo-status {
  flex: 0 0 auto;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.child-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.child-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
  color: var(--el-text-color-regular);
  text-decoration: none;
}

.child-row:hover {
  border-color: var(--el-color-primary-light-5);
  background: var(--el-color-primary-light-9);
}

.child-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.child-detail {
  flex: 0 0 auto;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.child-arrow {
  flex: 0 0 auto;
  color: var(--el-text-color-secondary);
}
</style>
