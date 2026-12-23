<template>
  <div class="mcp-servers-page">
    <header class="page-header">
      <div class="header-copy">
        <h1 class="page-title">MCP 服务器</h1>
        <p class="page-desc">
          在此新增和管理你自己的 MCP 服务器，并选择会话中启用的服务器。
          新增的服务器自动注入你的会话；关闭后，你的会话将不再注入该服务器暴露的工具。
        </p>
      </div>
    </header>

    <!-- 骨架加载态 -->
    <div v-if="loading" class="skeleton-list" aria-busy="true">
      <div class="skeleton-card skeleton-card-mode">
        <div class="skeleton-line skeleton-line-sm" />
        <div class="skeleton-mode-options">
          <div class="skeleton-option" />
          <div class="skeleton-option" />
        </div>
      </div>
      <div class="skeleton-section-title" />
      <div v-for="n in 2" :key="n" class="skeleton-card">
        <div class="skeleton-left">
          <div class="skeleton-line skeleton-line-title" />
          <div class="skeleton-line skeleton-line-sub" />
        </div>
        <div class="skeleton-switch" />
      </div>
    </div>

    <template v-else>
      <!-- ── 工具加载模式：卡片选择器 ── -->
      <section class="capture-panel" aria-label="工具加载模式">
        <div class="panel-header">
          <div class="panel-title-row">
            <span class="panel-title">工具加载模式</span>
            <span class="mode-pill" :class="loadMode === 'FULL' ? 'mode-full' : 'mode-ws'">
              {{ loadMode === 'FULL' ? '全量注入' : '工作集' }}
            </span>
          </div>
          <p class="panel-desc">
            工作集模式只在系统提示中列出服务器与工具名，模型按需查询参数后调用，减少每轮请求携带的 schema；
            全量注入模式把每个工具的完整参数直接放进每次模型请求。切换对新会话生效。
          </p>
        </div>
        <div class="mode-cards" role="radiogroup" aria-label="工具加载模式">
          <button
            type="button"
            role="radio"
            class="mode-card"
            :class="{ active: loadMode === 'WORKING_SET' }"
            :aria-checked="loadMode === 'WORKING_SET'"
            :disabled="loadModeSaving"
            @click="handleLoadModeChange('WORKING_SET')"
          >
            <span class="mode-card-title">工作集（推荐）</span>
            <span class="mode-card-desc">按需加载 schema，请求更精简</span>
          </button>
          <button
            type="button"
            role="radio"
            class="mode-card"
            :class="{ active: loadMode === 'FULL' }"
            :aria-checked="loadMode === 'FULL'"
            :disabled="loadModeSaving"
            @click="handleLoadModeChange('FULL')"
          >
            <span class="mode-card-title">全量注入</span>
            <span class="mode-card-desc">每次携带完整工具 schema</span>
          </button>
        </div>
      </section>

      <!-- ── 我的服务器 ── -->
      <section class="server-section">
        <div class="section-header">
          <div class="section-heading">
            <h2 class="section-title">我的服务器</h2>
            <span class="section-count">{{ myServers.length }}</span>
          </div>
          <button type="button" class="create-btn" @click="openCreate">
            <el-icon :size="13"><Plus /></el-icon>
            <span>新增服务器</span>
          </button>
        </div>
        <p class="section-hint">私有服务器仅你自己可见，自动注入你的全部会话；环境变量加密存储，不与管理员共享。</p>

        <div v-if="myServers.length === 0" class="empty-state">
          <div class="empty-icon-wrap" aria-hidden="true">
            <el-icon :size="20"><Connection /></el-icon>
          </div>
          <p class="empty-title">暂无自定义 MCP 服务器</p>
          <p class="empty-desc">接入你自己的 MCP 服务，工具将自动注入所有会话</p>
          <button type="button" class="empty-action-btn is-primary" @click="openCreate">
            <el-icon :size="13"><Plus /></el-icon>
            <span>新增服务器</span>
          </button>
        </div>

        <div v-else class="server-list">
          <article
            v-for="server in myServers"
            :key="server.id"
            class="server-card"
            :class="{ 'is-deleting': deletingId === server.id, 'is-disabled-admin': server.status === 'DISABLED' }"
          >
            <div class="server-card-left">
              <div class="server-name-row">
                <span class="server-name">{{ server.name }}</span>
                <span class="type-badge" :class="server.serverType === 'STDIO' ? 'type-stdio' : 'type-http'">
                  {{ server.serverType }}
                </span>
                <span v-if="server.status === 'DISABLED'" class="type-badge type-disabled">已被管理员停用</span>
              </div>
              <p v-if="server.description" class="server-desc">{{ server.description }}</p>
            </div>
            <div class="server-card-right">
              <template v-if="deletingId === server.id">
                <button type="button" class="row-action-btn is-danger-solid" @click="confirmDelete(server)">确认删除</button>
                <button type="button" class="row-action-btn" @click="deletingId = null">取消</button>
              </template>
              <template v-else>
                <button type="button" class="row-action-btn" @click="openEdit(server)">
                  <el-icon :size="12"><Edit /></el-icon>
                  <span>编辑</span>
                </button>
                <button
                  type="button"
                  class="row-action-btn"
                  :class="{ 'is-loading': testingId === server.id }"
                  :disabled="testingId === server.id"
                  @click="handleTest(server)"
                >
                  <el-icon :size="12"><Connection /></el-icon>
                  <span>{{ testingId === server.id ? '测试中…' : '测试' }}</span>
                </button>
                <button type="button" class="row-action-btn is-danger" @click="deletingId = server.id">
                  <el-icon :size="12"><Delete /></el-icon>
                  <span>删除</span>
                </button>
              </template>
              <el-switch
                :model-value="server.userEnabled"
                :disabled="server.status === 'DISABLED' || savingId === server.id"
                :aria-label="server.userEnabled ? '停用服务器' : '启用服务器'"
                @change="(val: string | number | boolean) => handleToggle(server, !!val)"
              />
            </div>
          </article>
        </div>
      </section>

      <!-- ── 全局服务器 ── -->
      <section v-if="globalServers.length > 0" class="server-section">
        <div class="section-header">
          <div class="section-heading">
            <h2 class="section-title">全局服务器</h2>
            <span class="section-count">{{ globalServers.length }}</span>
          </div>
        </div>
        <p class="section-hint">由管理员统一维护的 MCP 服务器，此处仅控制启用开关。</p>
        <div class="server-list">
          <article
            v-for="server in globalServers"
            :key="server.id"
            class="server-card"
          >
            <div class="server-card-left">
              <div class="server-name-row">
                <span class="server-name">{{ server.name }}</span>
                <span class="type-badge" :class="server.serverType === 'STDIO' ? 'type-stdio' : 'type-http'">
                  {{ server.serverType }}
                </span>
              </div>
              <p v-if="server.description" class="server-desc">{{ server.description }}</p>
            </div>
            <div class="server-card-right">
              <el-switch
                :model-value="server.userEnabled"
                :loading="savingId === server.id"
                :aria-label="server.userEnabled ? '停用服务器' : '启用服务器'"
                @change="(val: string | number | boolean) => handleToggle(server, !!val)"
              />
            </div>
          </article>
        </div>
      </section>

      <p class="page-footer-hint">停用仅影响你本人的会话；管理员全局停用的服务器不会出现在此列表。</p>
    </template>

    <!-- 新增 / 编辑弹窗 -->
    <el-dialog
      v-model="formVisible"
      :title="isEdit ? `编辑服务器：${form.name}` : '新增 MCP 服务器'"
      width="min(640px, calc(100vw - 32px))"
      class="mcp-server-dialog management-dialog"
      :close-on-click-modal="false"
      @closed="onFormDialogClosed"
    >
      <el-form ref="formRef" :model="form" :rules="formRules" label-width="90px">
        <el-form-item label="名称" prop="name">
          <el-input
            v-model="form.name"
            placeholder="唯一标识，作为工具名前缀，如 myfiles（小写字母/数字/下划线/连字符）"
          />
        </el-form-item>
        <el-form-item label="描述" prop="description">
          <el-input v-model="form.description" type="textarea" :rows="2" placeholder="服务器用途说明" />
        </el-form-item>
        <el-form-item label="类型" prop="serverType">
          <el-radio-group v-model="form.serverType">
            <el-radio value="STDIO">STDIO（本地子进程）</el-radio>
            <el-radio value="HTTP">HTTP/SSE（远程 URL）</el-radio>
          </el-radio-group>
        </el-form-item>

        <template v-if="form.serverType === 'STDIO'">
          <el-form-item label="启动命令" prop="command">
            <el-input v-model="form.command" placeholder="如 npx、uvx、node" />
          </el-form-item>
          <el-form-item label="启动参数" prop="args">
            <div class="args-editor">
              <div v-for="(_arg, index) in form.args" :key="index" class="arg-row">
                <el-input v-model="form.args[index]" :placeholder="`参数 ${index + 1}`" />
                <button
                  type="button"
                  class="inline-remove-btn"
                  :disabled="form.args.length <= 1"
                  @click="form.args.splice(index, 1)"
                >移除</button>
              </div>
              <button type="button" class="inline-add-btn" @click="form.args.push('')">+ 添加参数</button>
            </div>
          </el-form-item>
        </template>
        <el-form-item v-else label="服务器 URL" prop="url">
          <el-input v-model="form.url" placeholder="https://mcp.example.com/sse 或 streamable http 地址" />
        </el-form-item>

        <el-form-item label="环境变量">
          <div class="env-editor">
            <div v-for="(item, index) in form.envList" :key="index" class="env-row">
              <el-input v-model="item.key" placeholder="变量名" class="env-key" />
              <el-input v-model="item.value" type="password" show-password placeholder="变量值" class="env-value" />
              <button type="button" class="inline-remove-btn" @click="form.envList.splice(index, 1)">移除</button>
            </div>
            <button type="button" class="inline-add-btn" @click="form.envList.push({ key: '', value: '' })">+ 添加环境变量</button>
            <p class="form-hint">环境变量加密存储；编辑时不显示已保存的值，留空则保留原值。</p>
          </div>
        </el-form-item>
      </el-form>
      <template #footer>
        <div class="dialog-footer-bar">
          <span class="dialog-shortcut-hint">⌘ / Ctrl + Enter 快速保存</span>
          <div class="dialog-footer-actions">
            <button type="button" class="dialog-btn dialog-btn-cancel" @click="formVisible = false">取消</button>
            <button
              type="button"
              class="dialog-btn dialog-btn-confirm"
              :disabled="submitting"
              @click="handleSubmit"
            >{{ submitting ? '保存中…' : '保存' }}</button>
          </div>
        </div>
      </template>
    </el-dialog>

    <!-- 测试连接结果弹窗 -->
    <el-dialog
      v-model="testVisible"
      :title="`测试连接：${currentServer?.name || ''}`"
      width="min(640px, calc(100vw - 32px))"
      class="management-dialog"
    >
      <div v-loading="testing" class="test-content">
        <template v-if="!testing">
          <div v-if="testError" class="test-error-banner">
            <el-icon :size="15" class="test-error-icon"><CircleClose /></el-icon>
            <span>{{ testError }}</span>
          </div>
          <template v-else>
            <div class="test-success-banner">
              <el-icon :size="15" class="test-success-icon"><CircleCheck /></el-icon>
              <span>连接成功，该服务器暴露 <strong>{{ testTools.length }}</strong> 个工具</span>
            </div>
            <el-table v-if="testTools.length > 0" :data="testTools" stripe size="small" style="margin-top: 12px" max-height="360">
              <el-table-column prop="toolName" label="工具名" width="220" />
              <el-table-column prop="description" label="描述" min-width="240" show-overflow-tooltip />
            </el-table>
          </template>
        </template>
      </div>
      <template #footer>
        <div class="dialog-footer-actions">
          <button type="button" class="dialog-btn dialog-btn-cancel" @click="testVisible = false">关闭</button>
        </div>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { nextTick, onMounted, reactive, ref } from 'vue'
import { ElMessage } from 'element-plus'
import type { FormInstance, FormRules } from 'element-plus'
import { Plus, Edit, Delete, Connection, CircleClose, CircleCheck } from '@element-plus/icons-vue'
import {
  getMcpServerPreferences,
  saveMcpServerPreference,
  getMyMcpServers,
  createMyMcpServer,
  updateMyMcpServer,
  deleteMyMcpServer,
  testMyMcpServer,
  getMcpLoadMode,
  saveMcpLoadMode,
  type McpServerPreferenceItem,
  type McpServerConfig,
  type McpToolItem,
  type McpLoadMode
} from '../../api'

const loading = ref(true)
const savingId = ref<number | null>(null)
const deletingId = ref<number | null>(null)
const loadMode = ref<McpLoadMode>('WORKING_SET')
const savedLoadMode = ref<McpLoadMode>('WORKING_SET')
const loadModeSaving = ref(false)
type MyMcpServer = McpServerConfig & { userEnabled: boolean }
const myServers = ref<MyMcpServer[]>([])
const globalServers = ref<McpServerPreferenceItem[]>([])

interface EnvItem { key: string; value: string }

const formVisible = ref(false)
const isEdit = ref(false)
const submitting = ref(false)
const formRef = ref<FormInstance>()
const editingId = ref<number | null>(null)

const form = reactive({
  name: '',
  description: '',
  serverType: 'STDIO',
  command: '',
  args: [] as string[],
  url: '',
  envList: [] as EnvItem[]
})

const formRules: FormRules = {
  name: [
    { required: true, message: '请输入名称', trigger: 'blur' },
    { pattern: /^[a-z0-9_-]+$/, message: '仅支持小写字母、数字、下划线和连字符', trigger: 'blur' },
    {
      validator: (_rule, value, callback) => {
        if (value && value.includes('__')) callback(new Error('名称不能包含连续下划线（__）'))
        else callback()
      },
      trigger: 'blur'
    }
  ],
  serverType: [{ required: true, message: '请选择类型', trigger: 'change' }],
  command: [{
    validator: (_rule, value, callback) => {
      if (form.serverType === 'STDIO' && !value) callback(new Error('STDIO 类型必须填写启动命令'))
      else callback()
    }, trigger: 'blur'
  }],
  url: [{
    validator: (_rule, value, callback) => {
      if (form.serverType === 'HTTP' && !value) callback(new Error('HTTP 类型必须填写服务器 URL'))
      else callback()
    }, trigger: 'blur'
  }]
}

const currentServer = ref<McpServerConfig | null>(null)
const testVisible = ref(false)
const testing = ref(false)
const testError = ref('')
const testTools = ref<McpToolItem[]>([])
const testingId = ref<number | null>(null)

onMounted(load)

async function load() {
  loading.value = true
  try {
    const [prefs, mine] = await Promise.all([getMcpServerPreferences(), getMyMcpServers()])
    try {
      loadMode.value = await getMcpLoadMode()
    } catch {
      loadMode.value = 'WORKING_SET'
    }
    savedLoadMode.value = loadMode.value
    globalServers.value = (prefs || []).filter((s) => s.scope === 'GLOBAL')
    const prefMap = new Map<number, McpServerPreferenceItem>()
    ;(prefs || []).forEach((s) => prefMap.set(s.id, s))
    myServers.value = (mine || []).map((cfg) => {
      const pref = prefMap.get(cfg.id)
      return { ...cfg, userEnabled: pref ? pref.userEnabled : cfg.status === 'ENABLED' }
    })
  } catch {
    // interceptor handles toast
  } finally {
    loading.value = false
  }
}

async function handleLoadModeChange(next: McpLoadMode) {
  if (loadModeSaving.value || loadMode.value === next) return
  const previous = savedLoadMode.value
  loadMode.value = next
  loadModeSaving.value = true
  try {
    await saveMcpLoadMode(next)
    savedLoadMode.value = next
    ElMessage.success(next === 'FULL' ? '已切换为全量注入（新会话生效）' : '已切换为工作集模式（新会话生效）')
  } catch {
    loadMode.value = previous
  } finally {
    loadModeSaving.value = false
  }
}

async function handleToggle(server: { id: number; name: string; userEnabled: boolean }, enabled: boolean) {
  const previous = server.userEnabled
  server.userEnabled = enabled
  savingId.value = server.id
  try {
    await saveMcpServerPreference(server.id, enabled)
    ElMessage.success(enabled ? `已启用 ${server.name}` : `已停用 ${server.name}`)
  } catch {
    server.userEnabled = previous
  } finally {
    savingId.value = null
  }
}

function envToMap(envList: EnvItem[]) {
  const map: Record<string, string> = {}
  for (const item of envList) {
    const key = (item.key || '').trim()
    if (key) map[key] = item.value || ''
  }
  return map
}

function parseArgs(argsJson: string | null | undefined): string[] {
  if (!argsJson) return []
  try {
    const arr = JSON.parse(argsJson)
    return Array.isArray(arr) ? arr : []
  } catch {
    return []
  }
}

function openCreate() {
  isEdit.value = false
  editingId.value = null
  Object.assign(form, {
    name: '', description: '', serverType: 'STDIO',
    command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
    url: '', envList: []
  })
  clearFormValidate()
  formVisible.value = true
}

function openEdit(server: MyMcpServer) {
  isEdit.value = true
  editingId.value = server.id
  Object.assign(form, {
    name: server.name, description: server.description || '',
    serverType: server.serverType, command: server.command || '',
    args: parseArgs(server.argsJson), url: server.url || '', envList: []
  })
  clearFormValidate()
  formVisible.value = true
}

function clearFormValidate() {
  nextTick(() => formRef.value?.clearValidate())
}

function onFormDialogClosed() {
  formRef.value?.clearValidate()
}

async function handleSubmit() {
  const valid = await formRef.value?.validate().catch(() => false)
  if (!valid) return

  const payload = {
    name: form.name.trim(),
    description: form.description,
    serverType: form.serverType,
    command: form.serverType === 'STDIO' ? form.command : undefined,
    args: form.serverType === 'STDIO' ? form.args.map((a) => a.trim()).filter(Boolean) : undefined,
    url: form.serverType === 'HTTP' ? form.url.trim() : undefined,
    env: Object.keys(envToMap(form.envList)).length > 0 ? envToMap(form.envList) : undefined
  }

  submitting.value = true
  try {
    if (isEdit.value && editingId.value != null) {
      await updateMyMcpServer(editingId.value, payload)
      ElMessage.success('服务器更新成功')
    } else {
      await createMyMcpServer(payload)
      ElMessage.success('服务器创建成功，已自动注入你的会话')
    }
    formVisible.value = false
    await load()
  } catch {
    // interceptor handles toast
  } finally {
    submitting.value = false
  }
}

async function confirmDelete(server: MyMcpServer) {
  try {
    await deleteMyMcpServer(server.id)
    ElMessage.success(`已删除 ${server.name}`)
    deletingId.value = null
    await load()
  } catch {
    // interceptor handles toast
  }
}

async function handleTest(server: MyMcpServer) {
  currentServer.value = {
    id: server.id, userId: 0, name: server.name, description: server.description,
    serverType: server.serverType, command: server.command,
    argsJson: server.argsJson, url: server.url, status: server.status
  }
  testVisible.value = true
  testError.value = ''
  testTools.value = []
  testing.value = true
  testingId.value = server.id
  try {
    testTools.value = (await testMyMcpServer(server.id)) || []
  } catch (e: any) {
    testError.value = e?.message || '连接失败'
  } finally {
    testingId.value = null
    testing.value = false
  }
}
</script>

<style scoped>
.mcp-servers-page {
  max-width: 820px;
  display: flex;
  flex-direction: column;
  gap: 24px;
  padding-bottom: 32px;
}

/* ── 页头 ── */
.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
}

.header-copy { flex: 1; min-width: 0; }

.page-title {
  font-size: 20px;
  font-weight: 600;
  color: var(--aw-ink);
  margin: 0 0 6px;
  line-height: 1.3;
}

.page-desc {
  font-size: 13px;
  color: var(--aw-ink-muted);
  margin: 0;
  line-height: 1.6;
  max-width: 580px;
}

/* ── 骨架 ── */
.skeleton-list { display: flex; flex-direction: column; gap: 12px; }

.skeleton-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 15px 16px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface);
  gap: 16px;
}

.skeleton-card-mode { flex-direction: column; align-items: flex-start; gap: 12px; }

.skeleton-left { display: flex; flex-direction: column; gap: 8px; flex: 1; }

.skeleton-line,
.skeleton-switch,
.skeleton-option {
  border-radius: 4px;
  background: var(--panel-hover);
  animation: mcp-skeleton-pulse 1.5s ease-in-out infinite;
}

.skeleton-line-sm { height: 12px; width: 100px; }
.skeleton-line-title { height: 14px; width: 55%; }
.skeleton-line-sub { height: 12px; width: 70%; }
.skeleton-switch { width: 36px; height: 20px; border-radius: 10px; flex-shrink: 0; }
.skeleton-mode-options { display: flex; gap: 12px; width: 100%; }
.skeleton-option { height: 56px; flex: 1; border-radius: var(--aw-radius-sm); }

@keyframes mcp-skeleton-pulse {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  .skeleton-line, .skeleton-switch, .skeleton-option { animation: none; }
}

/* ── 工具加载模式卡片 ── */
.capture-panel {
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  box-shadow: var(--aw-shadow-card);
  padding: 16px;
}

.panel-header { margin-bottom: 14px; }

.panel-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.panel-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--aw-ink);
}

.mode-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: var(--aw-radius-pill);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.6;
}

.mode-ws { background: var(--panel-green-soft); color: var(--panel-green); }
.mode-full { background: var(--panel-amber-soft); color: var(--panel-amber); }

.panel-desc {
  font-size: 12px;
  color: var(--aw-ink-muted);
  margin: 0;
  line-height: 1.6;
}

.mode-cards {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}

.mode-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  padding: 12px 14px;
  border: 1.5px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface-pearl);
  cursor: pointer;
  text-align: left;
  transition: border-color var(--aw-motion-fast) var(--aw-ease-standard),
    background var(--aw-motion-fast) var(--aw-ease-standard);
}

.mode-card:hover:not(:disabled):not(.active) {
  border-color: var(--aw-hairline);
  background: var(--aw-surface-hover);
}

.mode-card.active {
  border-color: var(--aw-primary);
  background: var(--aw-accent-bg);
}

.mode-card:disabled { opacity: 0.6; cursor: not-allowed; }

.mode-card-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--aw-ink);
}

.mode-card-desc {
  font-size: 11.5px;
  color: var(--aw-ink-muted);
}

/* ── 服务器区块 ── */
.server-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.section-heading {
  display: flex;
  align-items: center;
  gap: 8px;
}

.section-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--aw-ink);
}

.section-count {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-hover);
  color: var(--aw-ink-muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  line-height: 1.5;
}

.section-hint {
  margin: 0;
  font-size: 12px;
  color: var(--aw-ink-muted);
  line-height: 1.6;
}

.create-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 12px;
  border: none;
  border-radius: var(--aw-radius-sm);
  background: var(--aw-primary);
  color: var(--aw-on-primary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  box-shadow: 0 1px 2px rgba(var(--aw-accent-rgb), 0.22);
  transition: background var(--aw-motion-fast) var(--aw-ease-standard);
}

.create-btn:hover { background: var(--aw-primary-focus); }

/* ── 空态 ── */
.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 40px 20px;
  border: 1px dashed var(--aw-hairline);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface-pearl);
}

.empty-icon-wrap {
  width: 40px;
  height: 40px;
  border-radius: 11px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--panel-hover);
  color: var(--aw-ink-muted);
  margin-bottom: 12px;
}

.empty-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--aw-ink);
  line-height: 1.55;
}

.empty-desc {
  margin: 5px 0 0;
  font-size: 12px;
  color: var(--aw-ink-muted);
  max-width: 380px;
  line-height: 1.55;
}

.empty-action-btn {
  margin-top: 14px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 13px;
  border: 1px solid transparent;
  border-radius: var(--aw-radius-sm);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard);
}

.empty-action-btn.is-primary {
  background: var(--aw-primary);
  color: var(--aw-on-primary);
}

.empty-action-btn.is-primary:hover {
  background: var(--aw-primary-focus);
}

/* ── 服务器卡片 ── */
.server-list { display: flex; flex-direction: column; gap: 10px; }

.server-card {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 13px 16px 13px 19px;
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  transition: border-color var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard);
}

.server-card::before {
  content: '';
  position: absolute;
  left: 0;
  top: 12px;
  bottom: 12px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--panel-primary);
  opacity: 0.5;
  transition: opacity var(--aw-motion-fast) var(--aw-ease-standard);
}

.server-card:hover { border-color: var(--aw-hairline); box-shadow: var(--aw-shadow-card); }
.server-card:hover::before { opacity: 0.95; }

.server-card.is-deleting {
  border-color: color-mix(in srgb, var(--panel-red) 40%, var(--aw-divider-soft));
}

.server-card.is-disabled-admin { opacity: 0.72; }

.server-card-left { min-width: 0; flex: 1; }

.server-name-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 4px;
  flex-wrap: wrap;
}

.server-name {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--aw-ink);
  word-break: break-word;
}

.type-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: var(--aw-radius-pill);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.65;
  flex-shrink: 0;
}

.type-stdio { background: var(--panel-amber-soft); color: var(--panel-amber); }
.type-http { background: var(--panel-primary-soft); color: var(--panel-primary); }
.type-disabled { background: var(--panel-red-soft); color: var(--panel-red); }

.server-desc {
  font-size: 12px;
  color: var(--aw-ink-muted);
  margin: 0;
  line-height: 1.5;
  word-break: break-word;
}

.server-card-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.row-action-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: none;
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 12px;
  cursor: pointer;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard),
    color var(--aw-motion-fast) var(--aw-ease-standard);
}

.row-action-btn:hover:not(:disabled) { background: var(--panel-hover-strong); color: var(--aw-ink); }
.row-action-btn:disabled { opacity: 0.5; cursor: not-allowed; }

.row-action-btn.is-danger:hover:not(:disabled) {
  background: var(--panel-red-soft);
  color: var(--panel-red);
}

.row-action-btn.is-danger-solid {
  background: var(--panel-red);
  color: #fff;
  font-weight: 500;
}

.row-action-btn.is-danger-solid:hover { filter: brightness(0.94); background: var(--panel-red); color: #fff; }

/* ── 表单内联按钮 ── */
.inline-remove-btn {
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--panel-red);
  font-size: 12px;
  cursor: pointer;
  flex-shrink: 0;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard);
}

.inline-remove-btn:hover:not(:disabled) { background: var(--panel-red-soft); }
.inline-remove-btn:disabled { opacity: 0.4; cursor: not-allowed; }

.inline-add-btn {
  height: 28px;
  padding: 0 10px;
  border: 1px dashed var(--aw-hairline);
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 12px;
  cursor: pointer;
  align-self: flex-start;
  transition: color var(--aw-motion-fast) var(--aw-ease-standard),
    border-color var(--aw-motion-fast) var(--aw-ease-standard);
}

.inline-add-btn:hover { color: var(--panel-primary); border-color: var(--panel-primary-line); }

.args-editor, .env-editor {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.arg-row, .env-row { display: flex; align-items: center; gap: 8px; width: 100%; }
.arg-row .el-input { flex: 1; }
.env-key { width: 190px; }
.env-value { flex: 1; }

.form-hint {
  margin: 0;
  font-size: 12px;
  color: var(--aw-ink-muted);
  line-height: 1.5;
}

/* ── 弹窗 footer ── */
.dialog-footer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.dialog-shortcut-hint {
  font-size: 11.5px;
  color: var(--panel-muted-light);
}

.dialog-footer-actions { display: flex; align-items: center; gap: 8px; }

.dialog-btn {
  height: 30px;
  padding: 0 14px;
  border: none;
  border-radius: var(--aw-radius-sm);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}

.dialog-btn-cancel {
  background: transparent;
  color: var(--aw-ink-muted);
  border: 1px solid var(--aw-hairline);
}

.dialog-btn-cancel:hover { color: var(--aw-ink); border-color: var(--aw-divider-soft); }

.dialog-btn-confirm { background: var(--aw-primary); color: var(--aw-on-primary); }
.dialog-btn-confirm:hover:not(:disabled) { background: var(--aw-primary-focus); }
.dialog-btn-confirm:disabled { opacity: 0.5; cursor: not-allowed; }

/* ── 测试结果 banner ── */
.test-content { min-height: 60px; }

.test-error-banner, .test-success-banner {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 10px 13px;
  border-radius: var(--aw-radius-sm);
  font-size: 13px;
  line-height: 1.6;
}

.test-error-banner {
  background: var(--panel-red-soft);
  color: var(--panel-red);
  border: 1px solid color-mix(in srgb, var(--panel-red) 25%, var(--aw-hairline));
}

.test-error-icon { flex-shrink: 0; color: var(--panel-red); margin-top: 2px; }

.test-success-banner {
  background: var(--panel-green-soft);
  color: var(--panel-green);
  border: 1px solid color-mix(in srgb, var(--panel-green) 25%, var(--aw-hairline));
}

.test-success-icon { flex-shrink: 0; color: var(--panel-green); margin-top: 2px; }

.page-footer-hint {
  margin: 0;
  font-size: 12px;
  color: var(--panel-muted-light);
  line-height: 1.6;
}
</style>

<style>
.mcp-server-dialog .el-dialog__title {
  font-size: 15px;
  font-weight: 600;
}

.mcp-server-dialog .el-dialog__body {
  padding-top: 12px;
}

.mcp-server-dialog .el-form-item {
  margin-bottom: 14px;
}

.mcp-server-dialog .el-form-item__label {
  font-size: 12px;
  line-height: 1.4;
  color: var(--aw-ink-muted);
}
</style>
