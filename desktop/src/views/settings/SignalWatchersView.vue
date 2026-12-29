<template>
  <div class="signal-page">
    <header class="page-header">
      <div class="header-copy">
        <h1 class="page-title">信号哨兵</h1>
        <p class="page-desc">
          按固定间隔探测外部接口或脚本，判定值变化时自动触发 Agent 会话。每次变化都会产生一次运行并计入用量，间隔不宜设得过小；连续失败自动暂停可在各哨兵表单中单独配置。
        </p>
      </div>
      <div class="header-actions">
        <button type="button" class="create-btn" @click="openCreateDialog">
          <el-icon :size="14"><Plus /></el-icon>
          <span>新建哨兵</span>
        </button>
      </div>
    </header>

    <div v-if="loading" class="empty-state">加载中...</div>
    <div v-else-if="loadError" class="empty-state load-error">
      <p class="load-error-text">加载哨兵失败，请重试</p>
      <button type="button" class="retry-btn" @click="fetchWatchers">重试</button>
    </div>
    <div v-else-if="watchers.length === 0" class="empty-state">暂无哨兵，点击右上角新建</div>
    <section v-else class="watcher-library" aria-label="信号哨兵列表">
      <div class="library-header">
        <div class="status-tabs" role="tablist" aria-label="按哨兵状态筛选">
          <button
            v-for="tab in statusTabs"
            :key="tab.value"
            type="button"
            role="tab"
            class="status-tab"
            :class="[`is-${tab.value}`, { active: activeTab === tab.value }]"
            :aria-selected="activeTab === tab.value"
            @click="activeTab = tab.value"
          >
            <span class="tab-dot" aria-hidden="true" />
            <span>{{ tab.label }}</span>
            <span class="tab-count">{{ tab.count }}</span>
          </button>
        </div>
        <span class="library-summary">共 {{ watchers.length }} 个哨兵</span>
      </div>

      <div v-if="currentWatchers.length === 0" class="empty-state is-compact">{{ emptyHint }}</div>
      <div v-else class="item-list">
        <div v-for="watcher in currentWatchers" :key="watcher.id" class="item-card">
          <div class="item-row">
            <div class="item-title">
              {{ watcher.name }}
              <span class="badge" :class="statusClass(watcher.status)">{{ statusLabel(watcher.status) }}</span>
              <span class="badge badge-muted">{{ probeTypeLabel(watcher.probeType) }}</span>
              <span class="badge badge-muted">{{ compareModeLabel(watcher.compareMode) }}</span>
              <span class="badge badge-muted">{{ triggerModeLabel(watcher.triggerMode) }}</span>
              <span v-if="watcher.triggerMode !== 'NEW_SESSION' && watcher.busyMode === 'INTERRUPT'" class="badge badge-muted">
                {{ busyModeLabel(watcher.busyMode) }}
              </span>
            </div>
            <div class="item-actions">
              <el-tooltip content="立即测试探针" :show-after="300">
                <button class="action-btn" aria-label="立即测试探针" :disabled="testingId === watcher.id" @click="runTest(watcher)">
                  <el-icon :size="14"><Aim /></el-icon>
                </button>
              </el-tooltip>
              <el-tooltip content="复制（预填新建，敏感请求头与请求体自动继承）" :show-after="300">
                <button class="action-btn" aria-label="复制哨兵" @click="openCopyDialog(watcher)"><el-icon :size="14"><CopyDocument /></el-icon></button>
              </el-tooltip>
              <el-tooltip content="轮询记录" :show-after="300">
                <button class="action-btn" aria-label="查看轮询记录" @click="openChecks(watcher)"><el-icon :size="14"><Tickets /></el-icon></button>
              </el-tooltip>
              <el-tooltip content="编辑" :show-after="300">
                <button class="action-btn" aria-label="编辑哨兵" @click="openEditDialog(watcher)"><el-icon :size="14"><Edit /></el-icon></button>
              </el-tooltip>
              <el-tooltip :content="watcher.status === 'ACTIVE' ? '暂停' : '启用'" :show-after="300">
                <button class="action-btn" :aria-label="watcher.status === 'ACTIVE' ? '暂停哨兵' : '启用哨兵'" @click="toggleStatus(watcher)">
                  <el-icon :size="14"><VideoPlay v-if="watcher.status !== 'ACTIVE'" /><VideoPause v-else /></el-icon>
                </button>
              </el-tooltip>
              <el-tooltip content="删除" :show-after="300">
                <button class="action-btn action-btn-danger" aria-label="删除" @click="confirmDelete(watcher)">
                  <el-icon :size="14"><Delete /></el-icon>
                </button>
              </el-tooltip>
            </div>
          </div>
          <div class="item-meta">
            <span class="mono url-text">{{ targetText(watcher) }}</span>
            <div class="item-meta-inline">
              <span>间隔 {{ watcher.intervalMinutes }} 分钟</span>
              <span v-if="watcher.probeType === 'SCRIPT'">超时 {{ watcher.scriptTimeoutSeconds ?? 60 }} 秒</span>
              <span v-if="watcher.compareMode === 'JSON_FIELD'">路径 {{ watcher.jsonPath }}</span>
              <span v-if="watcher.triggerMode === 'SPECIFIED_SESSION' && watcher.specifiedSessionId != null">
                执行会话 <a class="session-link" @click="openSession(watcher.specifiedSessionId)">#{{ watcher.specifiedSessionId }}</a>
              </span>
            </div>
            <div class="item-meta-inline">
              <span>上次轮询：{{ watcher.lastCheckedAt ? formatTime(watcher.lastCheckedAt) : '从未' }}</span>
              <span>上次变化：{{ watcher.lastChangedAt ? formatTime(watcher.lastChangedAt) : '从未' }}</span>
              <span v-if="watcher.consecutiveFailures > 0" class="fail-text">连续失败 {{ watcher.consecutiveFailures }} 次</span>
              <span>{{ autoPauseText(watcher.autoPauseThreshold) }}</span>
            </div>
            <div
              v-if="watcher.lastChangeOldSnippet != null || watcher.lastChangeNewSnippet != null"
              class="last-change-preview"
              @click="openChecks(watcher)"
            >
              <span class="last-change-tag">最近变化</span>
              <span class="last-change-summary" :title="lastChangeSummary(watcher)">{{ lastChangeSummary(watcher) }}</span>
              <button type="button" class="last-change-link" @click.stop="openChecks(watcher)">查看对比</button>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- ── 新建 / 编辑 ──────────────────────────────────────────── -->
    <el-dialog
      :model-value="dialogVisible"
      :title="editing ? '编辑哨兵' : copyingFromId != null ? '复制哨兵' : '新建哨兵'"
      width="min(620px, calc(100vw - 32px))"
      class="signal-dialog"
      :close-on-click-modal="false"
      :before-close="handleDialogBeforeClose"
      @update:model-value="(val: boolean) => { if (!val) dialogVisible = false }"
    >
      <el-alert
        v-if="copyingFromId != null"
        type="info"
        :closable="false"
        show-icon
        title="复制态：敏感请求头与请求体保存时自动从源哨兵继承（留空即沿用），删除全部请求头行表示不要请求头。"
        style="margin-bottom: 12px"
      />
      <el-form label-width="92px" label-position="right">
        <el-form-item label="名称" required>
          <el-input v-model="form.name" maxlength="128" show-word-limit placeholder="例如：美元汇率变化" />
        </el-form-item>
        <el-form-item label="目标 Agent" required>
          <el-select v-model="form.agentId" placeholder="选择 Agent" filterable style="width: 100%">
            <el-option v-for="agent in agents" :key="agent.id" :label="agent.name" :value="agent.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="探针类型" required>
          <el-radio-group v-model="form.probeType" @change="handleProbeTypeChange">
            <el-radio v-for="(label, value) in PROBE_TYPE_LABELS" :key="value" :value="value">{{ label }}</el-radio>
          </el-radio-group>
          <span class="field-hint field-hint-below">
            {{ form.probeType === 'SCRIPT' ? '定期执行项目工作区里的 Shell 脚本，stdout 作为判定值，非零退出计一次失败。' : '定期请求一个 HTTP 接口，响应体作为判定值。' }}
          </span>
        </el-form-item>
        <template v-if="form.probeType === 'HTTP'">
          <el-form-item label="探测地址" required>
            <el-input v-model="form.url" placeholder="http:// 或 https://，不支持 localhost 与内网地址" />
          </el-form-item>
          <el-form-item label="方法">
            <el-radio-group v-model="form.method">
              <el-radio value="GET">GET</el-radio>
              <el-radio value="POST">POST</el-radio>
            </el-radio-group>
          </el-form-item>
          <el-form-item label="请求体" v-if="form.method === 'POST'">
          <el-input
            v-model="form.body"
            type="textarea"
            :rows="3"
            :placeholder="bodyPlaceholder"
          />
          </el-form-item>
          <el-form-item label="请求头">
          <!--
            el-form 渲染的是原生 <form>：内部 <button> 不写 type 默认就是 submit，
            点击会触发表单提交导致整页重载（打包态 file:// + hash 路由下 hash 丢失，
            表现为窗口自行关闭、页面重置）。增删请求头行的按钮必须显式 type="button"。
          -->
          <div class="header-editor">
            <div v-for="(pair, index) in form.headers" :key="index" class="header-row">
              <el-input v-model="pair.key" placeholder="Header 名" />
              <el-input
                :ref="(el: unknown) => setHeaderValueRef(index, el)"
                v-model="pair.value"
                :placeholder="editing && pair.masked ? '留空不修改' : 'Header 值'"
              >
                <!--
                  插入凭据控件（2026-11-06 方案 §5.2）：放在值输入框 suffix 内，
                  不动 .header-row 三列 grid，窄屏不挤删除按钮。tooltip 必须含
                  「插入的凭据会在每次探针时自动发往上面配置的 URL」——服务端会自动
                  把有效 token 外发到用户配的 URL，这是知情权文案（方案 §6.2/§8.8）。
                -->
                <template #suffix>
                  <el-tooltip content="插入 {{MAO_TOKEN}}：Mao 短效登录凭据。插入的凭据会在每次探针时自动发往上面配置的 URL，请确认目标服务可信" :show-after="300">
                    <button type="button" class="insert-cred-btn" @click="insertCredential(index, '{{MAO_TOKEN}}')">MAO</button>
                  </el-tooltip>
                  <el-tooltip content="插入 {{ECP_TOKEN}}：ECP 登录态凭据。插入的凭据会在每次探针时自动发往上面配置的 URL，请确认目标服务可信" :show-after="300">
                    <button type="button" class="insert-cred-btn" @click="insertCredential(index, '{{ECP_TOKEN}}')">ECP</button>
                  </el-tooltip>
                </template>
              </el-input>
              <button type="button" class="action-btn action-btn-danger" aria-label="删除请求头" title="删除请求头" @click="removeHeaderRow(index)">
                <el-icon :size="14"><Delete /></el-icon>
              </button>
            </div>
            <button type="button" class="add-header-btn" @click="addHeaderRow">
              <el-icon :size="12"><Plus /></el-icon> 添加请求头
            </button>
            <!--
              占位符说明放在输入框外：值输入框宽度有限（行内还有 MAO/ECP 插入按钮），
              placeholder 会被截断看不全；v-pre 让 {{MAO_TOKEN}} 不被当成模板插值。
            -->
            <p class="header-hint" v-pre>值，支持 {{MAO_TOKEN}}/{{ECP_TOKEN}} 凭据占位符，也可点右侧 MAO / ECP 直接插入。</p>
          </div>
          </el-form-item>
        </template>
        <template v-else>
          <el-form-item label="脚本路径" required>
            <div class="script-path-row">
              <el-input
                v-model="form.scriptPath"
                class="script-path-input"
                placeholder="my-project/sentinels/check.sh"
                @blur="form.scriptPath = form.scriptPath.trim()"
              />
              <button type="button" class="dialog-btn dialog-btn-cancel script-pick-btn" @click="pickerVisible = true">
                选择脚本
              </button>
            </div>
            <span class="field-hint">项目工作区内相对路径；脚本以 bash 执行（不要求可执行位），stdout 为判定值。</span>
          </el-form-item>
          <el-form-item label="执行超时">
            <el-input-number v-model="scriptTimeoutModel" :min="5" :max="300" :step="5" />
            <span class="field-hint">秒，5~300；超时按失败计并触发退避。留空默认 60。</span>
          </el-form-item>
        </template>
        <el-form-item label="轮询间隔" required>
          <el-input-number v-model="form.intervalMinutes" :min="1" :max="1440" :step="1" />
          <span class="field-hint">分钟，1~1440。失败后按倍数退避重试。</span>
        </el-form-item>
        <el-form-item label="判定模式" required>
          <el-radio-group v-model="form.compareMode">
            <el-radio value="HASH">内容哈希</el-radio>
            <el-radio value="JSON_FIELD">JSON 字段</el-radio>
            <el-radio v-if="form.probeType === 'HTTP'" value="STATUS_CODE">HTTP 状态码</el-radio>
          </el-radio-group>
        </el-form-item>
        <el-form-item v-if="form.compareMode === 'JSON_FIELD'" label="提取路径" required>
          <el-input v-model="form.jsonPath" placeholder="例如 data.list.0.price 或 $.data.price" />
        </el-form-item>
        <el-form-item label="触发方式" required>
          <el-radio-group v-model="form.triggerMode" @change="onTriggerModeChange">
            <el-radio value="NEW_SESSION">每次新建会话</el-radio>
            <el-radio value="REUSE_SESSION">复用会话</el-radio>
            <el-radio value="SPECIFIED_SESSION">指定会话</el-radio>
          </el-radio-group>
          <span class="field-hint">
            「复用会话」首次触发自动创建本哨兵自己的会话，之后每次变化都接着聊；
            切到「每次新建」再切回即可重置。会话被删或更换 Agent 后会自动重建。
            「指定会话」在所选会话中执行，会话被删或归档后触发会失败并计入连续失败。
          </span>
        </el-form-item>
        <el-form-item v-if="form.triggerMode !== 'NEW_SESSION'" label="会话忙时">
          <el-radio-group v-model="form.busyMode">
            <el-radio value="QUEUE">排队</el-radio>
            <el-radio value="INTERRUPT">插队纠偏</el-radio>
          </el-radio-group>
          <span class="field-hint">
            目标会话正在执行任务时：排队等待当前任务结束；插队纠偏会打断当前主执行，
            让本次触发立即作为下一轮运行（原队列顺序不变，被打断的原任务不自动续跑）。
            开启「失败自动暂停」后，连续失败触发的排查会话也沿用此设置。
          </span>
        </el-form-item>
        <el-form-item v-if="form.triggerMode === 'SPECIFIED_SESSION'" label="执行会话" required>
          <!--
            会话下拉数据源 /v1/sessions/search（与 Webhook 触发器「绑定会话」同接口）：
            日期范围默认最近 7 天，可改选任意历史区间，跨度上限取系统设置「会话搜索」（含首尾）；清空日期后不发请求并清空候选。
            keyword 必填（空关键词后端直接报错）；agentId 过滤保证候选会话属于当前所选 Agent。
            LOCAL/归档会话漏选由服务端保存校验拦截。
          -->
          <el-date-picker
            v-model="sessionSearchDateRange"
            type="daterange"
            value-format="YYYY-MM-DD"
            range-separator="至"
            start-placeholder="开始日期"
            end-placeholder="结束日期"
            clearable
            style="width: 100%; margin-bottom: 8px"
            @change="onSessionSearchDateChange"
          />
          <el-select
            v-model="specifiedSessionModel"
            :placeholder="sessionSearchPlaceholder"
            clearable
            filterable
            remote
            :disabled="sessionSearchDateRange == null || form.agentId == null"
            :remote-method="searchSessionOptions"
            :loading="sessionSearching"
            style="width: 100%"
          >
            <el-option v-for="s in sessionOptions" :key="s.id" :label="s.title" :value="Number(s.id)" />
          </el-select>
          <span class="field-hint">仅列出所选 Agent 在日期区间内的主会话，按用户消息搜索；触发运行在该会话内进行，飞书/钉钉通道会话的回复会推回聊天。</span>
        </el-form-item>
        <el-form-item label="失败自动暂停">
          <div class="auto-pause-control">
            <el-switch
              v-model="autoPauseEnabled"
              aria-label="连续失败自动暂停开关"
              @change="onAutoPauseToggle"
            />
            <el-input-number
              v-if="autoPauseEnabled"
              v-model="autoPauseThresholdInput"
              :min="SIGNAL_AUTO_PAUSE_THRESHOLD_MIN"
              :max="SIGNAL_AUTO_PAUSE_THRESHOLD_MAX"
              :step="1"
              :precision="0"
              controls-position="right"
              style="width: 140px"
              aria-label="连续失败自动暂停阈值"
            />
            <span v-if="autoPauseEnabled" class="field-hint auto-pause-hint">次连续失败后自动停用</span>
          </div>
          <span class="field-hint">
            关闭时无论连续失败多少次都继续轮询（失败退避会自动拉长间隔）；开启后达到阈值即自动停用，
            停用时沿用本哨兵的会话目标发起一次排查会话，并按消息通知开关推送到已配置渠道。
          </span>
        </el-form-item>
        <el-form-item label="提示词模板" required>
          <el-input
            v-model="form.promptTemplate"
            type="textarea"
            :rows="4"
            maxlength="2000"
            show-word-limit
            placeholder="变化时发给 Agent 的内容，可用 {name} {url} {diff} 占位"
          />
          <span class="field-hint">每次变化 = 一次 Agent 运行，会计入用量。</span>
        </el-form-item>
      </el-form>
      <template #footer>
        <button type="button" class="dialog-btn dialog-btn-cancel" @click="closeDialog">取消</button>
        <button type="button" class="dialog-btn dialog-btn-confirm" :disabled="submitting || !canSubmit" @click="submitForm">
          {{ submitting ? '保存中...' : '保存' }}
        </button>
      </template>
    </el-dialog>

    <!-- ── 轮询记录 ─────────────────────────────────────────────── -->
    <SignalCheckDrawer
      v-model="checksVisible"
      :watcher="checksWatcher"
      :checks="checks"
      :loading="checksLoading"
      :page="checksPage"
      @page-change="(page: number) => { checksPage = page; void fetchChecks() }"
      @refresh="fetchChecks"
      @open-session="openSession"
    />

    <!-- ── 立即测试结果 ─────────────────────────────────────────── -->
    <el-dialog v-model="testVisible" title="探针测试结果" width="min(520px, calc(100vw - 32px))" class="signal-dialog">
      <div v-if="testResult" class="test-body">
        <p class="test-line">
          {{ testResult.httpStatus != null ? `HTTP 状态：` : `退出码：` }}<b>{{ testResult.httpStatus ?? (testResult.exitCode ?? '未取得') }}</b>
          <span class="field-hint">耗时 {{ testResult.durationMs }}ms</span>
        </p>
        <p v-if="testResult.error" class="test-error">{{ testResult.error }}</p>
        <template v-else>
          <p class="test-line">
            判定可用：<b>{{ testResult.parseOk ? '是' : '否' }}</b>
          </p>
          <p v-if="testResult.parseOk" class="test-line mono">判定哈希：{{ testResult.valueHash }}</p>
          <div class="test-sample-label">{{ testResult.httpStatus != null ? '响应体样本（前 200 字）' : '脚本输出样本（前 500 字）' }}</div>
          <pre class="test-sample">{{ testResult.sample }}</pre>
        </template>
      </div>
      <template #footer>
        <button class="dialog-btn dialog-btn-confirm" @click="testVisible = false">知道了</button>
      </template>
    </el-dialog>

    <!-- ── 脚本路径选择器（V189）────────────────────────────── -->
    <ScriptPathPickerDialog :visible="pickerVisible" @update:visible="pickerVisible = $event" @select="applyScriptPath" />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { Plus, Delete, Edit, Aim, Tickets, VideoPause, VideoPlay, CopyDocument } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox, type InputInstance } from 'element-plus'
import { useRouter } from 'vue-router'
import { navigateToSession } from '../../utils/navigateToSession'
import {
  api,
  listSignalWatchers,
  createSignalWatcher,
  updateSignalWatcher,
  deleteSignalWatcher,
  setSignalWatcherStatus,
  listSignalWatcherChecks,
  testSignalWatcher,
  searchSessions,
  type SignalWatcherView,
  type SignalWatcherCheckPage,
  type SignalWatcherTestResult,
  type SignalCompareMode,
  type SignalTriggerMode,
  type SignalBusyMode,
  type SignalWatcherStatus
} from '../../api'
import { computeSignalDiff, SIGNAL_AUTO_PAUSE_THRESHOLD_MAX, SIGNAL_AUTO_PAUSE_THRESHOLD_MIN } from '@mao/contracts'
import {
  BUSY_MODE_LABELS,
  DEFAULT_AUTO_PAUSE_THRESHOLD,
  PROBE_TYPE_LABELS,
  TRIGGER_MODE_LABELS,
  buildWatcherPayload,
  copyFormFromView,
  headerPairsFromView,
  type HeaderPair
} from './signal-watcher-form'
import type { SignalProbeType } from '../../api'
import ScriptPathPickerDialog from './ScriptPathPickerDialog.vue'
import SignalCheckDrawer from './SignalCheckDrawer.vue'
import { DEFAULT_SESSION_SEARCH_MAX_DAYS, defaultSessionSearchRange, isValidSessionSearchRange } from '../../utils/sessionSearchRange'
import { getSessionSearchLimits } from '../../utils/sessionSearchLimits'
import {
  signalWatcherBucket,
  signalWatcherToggleFeedback,
  type SignalWatcherBucket
} from '../../utils/signalWatcherList'

const router = useRouter()

interface AgentOption {
  id: number
  name: string
  enabled?: number | boolean
}

const watchers = ref<SignalWatcherView[]>([])
const agents = ref<AgentOption[]>([])
const loading = ref(false)
const loadError = ref(false)
const testingId = ref<number | null>(null)
const activeTab = ref<SignalWatcherBucket>('active')
const activeWatchers = computed(() => watchers.value.filter((w) => signalWatcherBucket(w.status) === 'active'))
const pausedWatchers = computed(() => watchers.value.filter((w) => signalWatcherBucket(w.status) === 'paused'))
const disabledWatchers = computed(() => watchers.value.filter((w) => signalWatcherBucket(w.status) === 'disabled'))
const statusTabs = computed<Array<{ value: SignalWatcherBucket; label: string; count: number }>>(() => [
  { value: 'active', label: '运行中', count: activeWatchers.value.length },
  { value: 'paused', label: '已暂停', count: pausedWatchers.value.length },
  { value: 'disabled', label: '已停用', count: disabledWatchers.value.length }
])
const currentWatchers = computed(() => {
  if (activeTab.value === 'paused') return pausedWatchers.value
  if (activeTab.value === 'disabled') return disabledWatchers.value
  return activeWatchers.value
})
const emptyHint = computed(() => {
  if (activeTab.value === 'paused') return '没有已暂停的哨兵'
  if (activeTab.value === 'disabled') return '没有已停用的哨兵'
  return '没有运行中的哨兵'
})

const dialogVisible = ref(false)
const dialogBaseline = ref('')
const editing = ref(false)
const editingId = ref<number | null>(null)
/** 复制态下的源哨兵 id（保存时随 payload 下发 copyFrom，敏感值由后端继承）。 */
const copyingFromId = ref<number | null>(null)
/** 编辑态下该哨兵当前已保存的请求头（用于「删光行 = 显式清空」的判定）。 */
const originalHeaders = ref<Record<string, string> | null>(null)
const submitting = ref(false)

const form = reactive({
  name: '',
  agentId: null as number | null,
  url: '',
  method: 'GET',
  body: '',
  bodyLength: 0,
  headers: [] as HeaderPair[],
  intervalMinutes: 30,
  compareMode: 'HASH' as SignalCompareMode,
  jsonPath: '',
  promptTemplate: '',
  probeType: 'HTTP' as SignalProbeType,
  scriptPath: '',
  scriptTimeoutSeconds: null as number | null,
  triggerMode: 'NEW_SESSION' as SignalTriggerMode,
  busyMode: 'QUEUE' as SignalBusyMode,
  specifiedSessionId: null as number | null,
  autoPauseThreshold: null as number | null
})

/** 指定会话下拉选项（/v1/sessions/search，必填历史区间内搜索用户消息 + agentId 过滤）。 */
interface SessionOption { id: number; title: string }
const sessionOptions = ref<SessionOption[]>([])
/** 会话搜索日期范围仅用于远程检索，不随哨兵保存；默认最近 7 天，可改选任意历史短区间。 */
const sessionSearchDateRange = ref<[string, string] | null>(defaultSessionSearchRange())
/** 日期跨度上限（系统设置「会话搜索」）：取不到时为缺省值，不影响搜索 */
const sessionSearchMaxDays = ref(DEFAULT_SESSION_SEARCH_MAX_DAYS)
void getSessionSearchLimits().then((limits) => { sessionSearchMaxDays.value = limits.maxDays })
const sessionSearchPlaceholder = computed(() => {
  if (form.agentId == null) return '请先选择 Agent，再搜索用户消息'
  if (sessionSearchDateRange.value == null) return `请选择日期范围（最多 ${sessionSearchMaxDays.value} 个自然日）`
  return '输入关键词搜索用户消息'
})
const sessionSearching = ref(false)
let sessionSearchAbort: AbortController | null = null

function validSessionSearchDateRange(range = sessionSearchDateRange.value): [string, string] | null {
  return isValidSessionSearchRange(range, sessionSearchMaxDays.value) ? range : null
}

function clearSessionSearchOptions(): void {
  sessionSearchAbort?.abort()
  sessionSearchAbort = null
  sessionOptions.value = []
  sessionSearching.value = false
}

function onSessionSearchDateChange(): void {
  if (sessionSearchDateRange.value != null && validSessionSearchDateRange() == null) {
    ElMessage.warning(`日期范围最多 ${sessionSearchMaxDays.value} 个自然日（含首尾）`)
    sessionSearchDateRange.value = null
  }
  clearSessionSearchOptions()
  // 日期范围变化后旧候选失效，避免提交与当前搜索区间不一致的会话。
  form.specifiedSessionId = null
  specifiedSessionOwnerAgentId = null
}

/**
 * 会话远程搜索（Webhook 触发器「绑定会话」同款交互）。/v1/sessions/search 要求必填日期范围，
 * 默认最近 7 天，可改选任意历史区间，跨度上限取系统设置「会话搜索」（含首尾）；未选日期、未选 Agent 或空关键词都不发请求并清空选项。
 */
async function searchSessionOptions(keyword: string): Promise<void> {
  const kw = keyword.trim()
  const range = validSessionSearchDateRange()
  if (kw === '' || form.agentId == null || range == null) {
    clearSessionSearchOptions()
    return
  }
  sessionSearchAbort?.abort()
  const controller = new AbortController()
  sessionSearchAbort = controller
  sessionSearching.value = true
  try {
    const result = await searchSessions(kw, {
      agentId: form.agentId,
      dateFrom: range[0],
      dateTo: range[1],
      sessionType: 'NORMAL',
      signal: controller.signal,
    })
    if (sessionSearchAbort !== controller) return
    sessionOptions.value = (result.items ?? []).map((item) => ({ id: Number(item.sessionId), title: item.title ?? `#${item.sessionId}` }))
  } catch {
    if (sessionSearchAbort === controller && !controller.signal.aborted) sessionOptions.value = []
  } finally {
    if (sessionSearchAbort === controller) {
      sessionSearchAbort = null
      sessionSearching.value = false
    }
  }
}

const specifiedSessionModel = computed<number | null>({
  get: () => form.specifiedSessionId,
  set: (value) => {
    form.specifiedSessionId = value == null ? null : Number(value)
    // 记录选择时的 Agent：换 Agent 才清空，编辑/复制回显（owner 与 agentId 一致）不受影响
    specifiedSessionOwnerAgentId = value == null ? null : form.agentId
  }
})

/** 当前已选执行会话归属的 Agent（watch 是 pre-flush 异步触发，同步赋值序列必须靠它判归属）。 */
let specifiedSessionOwnerAgentId: number | null = null

/** 换 Agent 必须重选执行会话：候选会话按 agentId 过滤，旧选择不再属于新 Agent（服务端也会拦截）。 */
watch(() => form.agentId, () => {
  if (form.specifiedSessionId != null && specifiedSessionOwnerAgentId === form.agentId) return
  form.specifiedSessionId = null
  specifiedSessionOwnerAgentId = null
  clearSessionSearchOptions()
})

/** 脚本超时输入框模型：el-input-number 不吃 null，用 60 兜底显示；清空回 null（服务端默认）。 */
const scriptTimeoutModel = computed<number>({
  get: () => form.scriptTimeoutSeconds ?? 60,
  set: (value) => { form.scriptTimeoutSeconds = value == null ? null : value }
})

const pickerVisible = ref(false)

function applyScriptPath(scriptPath: string): void {
  form.scriptPath = scriptPath
}

/** 切换探针类型：SCRIPT 不支持 STATUS_CODE（exit code 是成败语义，不是判定输入）。间隔两侧都是 1~1440。 */
function handleProbeTypeChange(value: SignalProbeType): void {
  if (value === 'SCRIPT' && form.compareMode === 'STATUS_CODE') form.compareMode = 'HASH'
}

const checksVisible = ref(false)
const checksLoading = ref(false)
const checksWatcherId = ref<number | null>(null)
const checks = ref<SignalWatcherCheckPage>({ rows: [], total: 0 })
const checksPage = ref(1)
/** 抽屉打开的那条哨兵：给 checks 行的文案提供 compareMode / jsonPath 口径。 */
const checksWatcher = ref<SignalWatcherView | null>(null)

const testVisible = ref(false)
const testResult = ref<SignalWatcherTestResult | null>(null)

const COMPARE_MODE_LABELS: Record<SignalCompareMode, string> = {
  HASH: '内容哈希',
  JSON_FIELD: 'JSON 字段',
  STATUS_CODE: '状态码'
}

function statusLabel(status: SignalWatcherStatus): string {
  if (status === 'ACTIVE') return '运行中'
  if (status === 'PAUSED') return '已暂停'
  return '已停用'
}

function statusClass(status: SignalWatcherStatus): string {
  if (status === 'ACTIVE') return 'badge-ok'
  if (status === 'PAUSED') return 'badge-warn'
  return 'badge-danger'
}

function compareModeLabel(mode: SignalCompareMode): string {
  return COMPARE_MODE_LABELS[mode] ?? mode
}

function triggerModeLabel(mode: SignalTriggerMode): string {
  return TRIGGER_MODE_LABELS[mode] ?? mode
}

function busyModeLabel(mode: SignalBusyMode): string {
  return BUSY_MODE_LABELS[mode] ?? mode
}

/** 触发方式切到「每次新建会话」时把忙时行为归回排队（隐藏项不残留插队配置）。 */
function onTriggerModeChange(): void {
  if (form.triggerMode === 'NEW_SESSION') form.busyMode = 'QUEUE'
}

function probeTypeLabel(type: SignalProbeType): string {
  return PROBE_TYPE_LABELS[type] ?? type
}

/** 列表卡判定对象：SCRIPT=脚本路径，HTTP=方法+URL。 */
function targetText(watcher: SignalWatcherView): string {
  return watcher.probeType === 'SCRIPT'
    ? `脚本 ${watcher.scriptPath ?? ''}`
    : `${watcher.method} ${watcher.url}`
}

function formatTime(value: string | null): string {
  if (!value) return '-'
  return value.replace('T', ' ').slice(0, 16)
}

/** 列表卡「最近变化」紧凑摘要：短值直接显示 旧→新，长文本提取差异首条变动。 */
function lastChangeSummary(watcher: SignalWatcherView): string {
  const diff = computeSignalDiff(watcher.lastChangeOldSnippet, watcher.lastChangeNewSnippet)
  if (watcher.compareMode === 'JSON_FIELD' && watcher.jsonPath) {
    return `${watcher.jsonPath}: ${diff.summaryText}`
  }
  return diff.summaryText
}

async function fetchWatchers(): Promise<void> {
  loading.value = true
  loadError.value = false
  try {
    watchers.value = await listSignalWatchers()
  } catch {
    watchers.value = []
    loadError.value = true
  } finally {
    loading.value = false
  }
}

async function fetchAgents(): Promise<void> {
  try {
    const { data } = await api.get('/agents', { params: { scope: 'client' } })
    agents.value = ((data || []) as AgentOption[]).filter((agent) => agent.enabled !== false && agent.enabled !== 0)
  } catch {
    agents.value = []
  }
}

function resetForm(): void {
  form.name = ''
  form.agentId = null
  form.url = ''
  form.method = 'GET'
  form.body = ''
  form.bodyLength = 0
  form.headers = []
  form.intervalMinutes = 30
  form.compareMode = 'HASH'
  form.jsonPath = ''
  form.promptTemplate = ''
  form.probeType = 'HTTP'
  form.scriptPath = ''
  form.scriptTimeoutSeconds = null
  form.triggerMode = 'NEW_SESSION'
  form.busyMode = 'QUEUE'
  form.specifiedSessionId = null
  form.autoPauseThreshold = null
  specifiedSessionOwnerAgentId = null
  sessionSearchDateRange.value = defaultSessionSearchRange()
  clearSessionSearchOptions()
}

function openCreateDialog(): void {
  resetForm()
  editing.value = false
  editingId.value = null
  copyingFromId.value = null
  originalHeaders.value = null
  dialogVisible.value = true
  if (agents.value.length === 0) void fetchAgents()
}

/**
 * 复制（D9）：不调任何写 API，直接打开预填的新建对话框。
 * 敏感请求头是掩码行、请求体留空——两者都由后端从源行解密继承，前端不碰明文。
 */
function openCopyDialog(watcher: SignalWatcherView): void {
  sessionSearchDateRange.value = defaultSessionSearchRange()
  clearSessionSearchOptions()
  const copied = copyFormFromView(watcher)
  Object.assign(form, copied)
  // Object.assign 不经过 computed setter，owner 手动对齐：预填会话挂在源哨兵的 Agent 上
  specifiedSessionOwnerAgentId = copied.specifiedSessionId != null ? watcher.agentId : null
  sessionOptions.value = copied.specifiedSessionId != null
    ? [{ id: copied.specifiedSessionId, title: `#${copied.specifiedSessionId}` }]
    : []
  form.bodyLength = watcher.bodyLength
  editing.value = false
  editingId.value = null
  copyingFromId.value = watcher.id
  // 复制态按「编辑态」回显请求头（掩码行留空 = 沿用），但 originalHeaders 置空：
  // 删光头行在复制态 = 不要请求头，不能触发「显式清空」下发 null。
  originalHeaders.value = null
  dialogVisible.value = true
  if (agents.value.length === 0) void fetchAgents()
}

function openEditDialog(watcher: SignalWatcherView): void {
  resetForm()
  editing.value = true
  editingId.value = watcher.id
  copyingFromId.value = null
  originalHeaders.value = watcher.headers
  form.name = watcher.name
  form.agentId = watcher.agentId
  form.url = watcher.url
  form.method = watcher.method
  form.bodyLength = watcher.bodyLength
  form.intervalMinutes = watcher.intervalMinutes
  form.compareMode = watcher.compareMode
  form.jsonPath = watcher.jsonPath ?? ''
  form.promptTemplate = watcher.promptTemplate
  form.probeType = watcher.probeType ?? 'HTTP'
  form.scriptPath = watcher.scriptPath ?? ''
  form.scriptTimeoutSeconds = watcher.scriptTimeoutSeconds ?? null
  form.triggerMode = watcher.triggerMode ?? 'NEW_SESSION'
  form.busyMode = watcher.busyMode ?? 'QUEUE'
  form.specifiedSessionId = watcher.specifiedSessionId ?? null
  form.autoPauseThreshold = watcher.autoPauseThreshold ?? null
  specifiedSessionOwnerAgentId = form.agentId
  sessionOptions.value = watcher.specifiedSessionId != null
    ? [{ id: watcher.specifiedSessionId, title: `#${watcher.specifiedSessionId}` }]
    : []
  form.headers = headerPairsFromView(watcher.headers)
  dialogVisible.value = true
  if (agents.value.length === 0) void fetchAgents()
}

function dialogSnapshot(): string {
  return JSON.stringify({ form, autoPauseEnabled: autoPauseEnabled.value })
}

const isDialogDirty = computed(() => dialogVisible.value && dialogSnapshot() !== dialogBaseline.value)

async function confirmDiscard(done: () => void): Promise<void> {
  if (submitting.value) return
  if (!isDialogDirty.value) {
    done()
    return
  }
  try {
    await ElMessageBox.confirm('表单有未保存的修改，确定放弃吗？', '放弃修改', {
      type: 'warning',
      confirmButtonText: '放弃修改',
      cancelButtonText: '继续编辑'
    })
  } catch {
    return
  }
  done()
}

function handleDialogBeforeClose(done: () => void): void {
  void confirmDiscard(done)
}

function closeDialog(): void {
  void confirmDiscard(() => { dialogVisible.value = false })
}

function addHeaderRow(): void {
  form.headers.push({ key: '', value: '', masked: false })
}

function removeHeaderRow(index: number): void {
  form.headers.splice(index, 1)
}

/** 请求头值输入框实例（按行下标存，供「插入凭据」读光标位置）。 */
const headerValueInputs = ref<(InputInstance | null)[]>([])

function setHeaderValueRef(index: number, el: unknown): void {
  headerValueInputs.value[index] = el as InputInstance | null
}

/**
 * 在值输入框光标处插入凭据占位符（2026-11-06 方案 §5.2）；拿不到光标（未聚焦等）
 * 时退化为追加到值末尾。落库的是占位符本身，明文 token 每次探针由后端现取。
 */
function insertCredential(index: number, placeholder: string): void {
  const pair = form.headers[index]
  if (!pair) return
  const instance = headerValueInputs.value[index]
  const native = instance?.input ?? instance?.textarea ?? null
  if (native && typeof native.selectionStart === 'number') {
    const start = native.selectionStart
    const end = native.selectionEnd ?? start
    pair.value = pair.value.slice(0, start) + placeholder + pair.value.slice(end)
    void nextTick(() => {
      native.focus()
      native.setSelectionRange(start + placeholder.length, start + placeholder.length)
    })
  } else {
    pair.value = pair.value + placeholder
  }
}

const bodyPlaceholder = computed(() => {
  if (form.method !== 'POST') return ''
  if (editing.value) return `留空不修改（当前已保存 ${form.bodyLength} 字符）`
  // 复制态：body 无明文可预填，留空即沿用源哨兵的请求体
  if (copyingFromId.value != null) return '留空沿用源哨兵的请求体，也可填写新的请求体'
  return 'POST 方法必填，上限 64KB'
})

/**
 * 自动暂停开关为独立本地态（V243）：不能从 form.autoPauseThreshold != null 派生——
 * 否则清空数字输入（threshold 临时为 null）会立刻把开关派生为关、v-if 移除输入框（评审 P2-2）。
 * 仅在对话框打开（新建/编辑/复制回填）后按阈值同步一次；开关切换由 onAutoPauseToggle 处理默认值与清空。
 */
const autoPauseEnabled = ref(false)
function syncAutoPauseEnabled(): void {
  autoPauseEnabled.value = form.autoPauseThreshold != null
}
function onAutoPauseToggle(on: boolean | string | number): void {
  const enabled = Boolean(on)
  autoPauseEnabled.value = enabled
  form.autoPauseThreshold = enabled
    ? (form.autoPauseThreshold ?? DEFAULT_AUTO_PAUSE_THRESHOLD)
    : null
}
// 三个打开入口（create/edit/copy）都在同步回填后把 dialogVisible 置 true；watch 在同一轮 flush
// 读到最终阈值并初始化开关。程序化改 ref 不触发 el-switch 的 change，故不会用默认值覆盖回填。
watch(dialogVisible, (visible) => {
  if (!visible) return
  syncAutoPauseEnabled()
  void nextTick(() => {
    dialogBaseline.value = dialogSnapshot()
  })
})
const autoPauseThresholdInput = computed<number | null>({
  get: () => form.autoPauseThreshold,
  set: (v) => {
    // 清空时 el-input-number 给 null/undefined：归一为 null，但不关闭开关（enabled 是独立本地态）。
    form.autoPauseThreshold = v ?? null
  }
})

/** 列表卡展示：关闭显示「不自动暂停」，开启显示阈值。 */
function autoPauseText(threshold: number | null): string {
  return threshold != null ? `连败 ${threshold} 次自动暂停` : '不自动暂停'
}

const canSubmit = computed(() => {
  if (form.name.trim() === '' || form.agentId == null) return false
  if (form.probeType === 'SCRIPT') {
    if (form.scriptPath.trim() === '') return false
  } else {
    if (form.url.trim() === '') return false
    // 复制态请求体留空 = 沿用源体，不算未填
    if (form.method === 'POST' && !editing.value && copyingFromId.value == null && form.body.trim() === '') return false
  }
  if (form.compareMode === 'JSON_FIELD' && form.jsonPath.trim() === '') return false
  if (form.promptTemplate.trim() === '') return false
  // 指定会话模式必须已选择执行会话（服务端 normalizeInput 也会拦，这里给表单即时反馈）
  if (form.triggerMode === 'SPECIFIED_SESSION' && form.specifiedSessionId == null) return false
  // 开关开着但数字被清空：需填回阈值或关掉开关，避免提交 null（=关）却显示开启的不一致
  if (autoPauseEnabled.value && form.autoPauseThreshold == null) return false
  // 自动停用阈值开启时必须为 1~100 整数（服务端同口径校验兜底）
  if (form.autoPauseThreshold != null
    && (!Number.isInteger(form.autoPauseThreshold)
    || form.autoPauseThreshold < SIGNAL_AUTO_PAUSE_THRESHOLD_MIN
    || form.autoPauseThreshold > SIGNAL_AUTO_PAUSE_THRESHOLD_MAX)) {
    return false
  }
  return true
})

async function submitForm(): Promise<void> {
  if (!canSubmit.value || submitting.value) return
  submitting.value = true
  try {
    // 编辑态：未修改的敏感字段（请求体 / 提取路径）不下发，服务端按「留空不修改」保留原值；
    // 新建态照常下发（undefined 由服务端 normalizeInput 的必填校验拦住）；
    // 复制态：随 payload 带 copyFrom，敏感请求头与请求体由后端从源行解密继承。
    const payload = buildWatcherPayload(
      form,
      editing.value,
      originalHeaders.value ?? undefined,
      copyingFromId.value ?? undefined
    )
    const creating = !editing.value
    if (editing && editingId.value != null) {
      await updateSignalWatcher(editingId.value, payload)
      ElMessage.success('哨兵已更新')
    } else {
      await createSignalWatcher(payload)
      ElMessage.success(copyingFromId.value != null ? '哨兵已复制' : '哨兵已创建')
    }
    dialogVisible.value = false
    await fetchWatchers()
    // 新建 / 复制默认启用，切到「运行中」才能看到刚保存的哨兵
    if (creating) activeTab.value = 'active'
  } catch {
    // handled by interceptor
  } finally {
    submitting.value = false
  }
}

async function toggleStatus(watcher: SignalWatcherView): Promise<void> {
  const next = watcher.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE'
  const fromTab = activeTab.value
  try {
    await setSignalWatcherStatus(watcher.id, next)
    await fetchWatchers()
    const feedback = signalWatcherToggleFeedback(fromTab, next)
    if (feedback.tab) activeTab.value = feedback.tab
    if (feedback.message) ElMessage.info(feedback.message)
  } catch {
    // handled by interceptor
  }
}

async function confirmDelete(watcher: SignalWatcherView): Promise<void> {
  try {
    await ElMessageBox.confirm(
      `删除「${watcher.name}」将同时清除其轮询记录，已产生的会话不会被删除。`,
      '确认删除',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' }
    )
  } catch {
    return
  }
  try {
    await deleteSignalWatcher(watcher.id)
    ElMessage.success('哨兵已删除')
    await fetchWatchers()
  } catch {
    // handled by interceptor
  }
}

async function openChecks(watcher: SignalWatcherView): Promise<void> {
  checksWatcherId.value = watcher.id
  checksWatcher.value = watcher
  checksPage.value = 1
  checksVisible.value = true
  await fetchChecks()
}

async function fetchChecks(): Promise<void> {
  if (checksWatcherId.value == null) return
  checksLoading.value = true
  try {
    checks.value = await listSignalWatcherChecks(checksWatcherId.value, { page: checksPage.value, size: 20 })
  } catch {
    checks.value = { rows: [], total: 0 }
  } finally {
    checksLoading.value = false
  }
}

function openSession(sessionId: number): void {
  checksVisible.value = false
  void navigateToSession(router, sessionId)
}

async function runTest(watcher: SignalWatcherView): Promise<void> {
  testingId.value = watcher.id
  try {
    testResult.value = await testSignalWatcher(watcher.id)
    testVisible.value = true
  } catch {
    // handled by interceptor
  } finally {
    testingId.value = null
  }
}

onMounted(() => {
  void fetchWatchers()
})
</script>

<style scoped>
.signal-page {
  max-width: 820px;
  padding-bottom: 32px;
}

.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  margin-bottom: 20px;
}

.header-copy {
  min-width: 0;
  flex: 1;
}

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

.header-actions {
  flex-shrink: 0;
  padding-top: 2px;
}

.create-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 14px;
  border: none;
  border-radius: var(--aw-radius-sm);
  background: var(--aw-primary);
  color: var(--aw-on-primary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  flex-shrink: 0;
  box-shadow: 0 1px 2px rgba(var(--aw-accent-rgb), 0.22);
  transition: background var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard),
    transform 0.1s;
}

.create-btn:hover {
  background: var(--aw-primary-focus);
  box-shadow: 0 2px 6px rgba(var(--aw-accent-rgb), 0.28);
}

.empty-state {
  text-align: center;
  padding: 40px 20px;
  border: 1px dashed var(--aw-hairline);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface-pearl);
  color: var(--aw-ink-muted);
  font-size: 13px;
}

.load-error-text {
  margin: 0 0 12px;
}

.retry-btn {
  height: 30px;
  padding: 0 14px;
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface);
  color: var(--aw-ink);
  font-size: 12.5px;
  cursor: pointer;
}

.retry-btn:hover {
  border-color: var(--aw-primary);
  color: var(--aw-primary);
}

.empty-state.is-compact {
  padding: 36px 20px;
}

.library-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}

.status-tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  height: 34px;
  border-radius: var(--aw-radius-sm);
  background: var(--panel-bg);
  border: 1px solid var(--aw-divider-soft);
}

.status-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 11px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 12.5px;
  cursor: pointer;
  transition: color var(--aw-motion-fast) var(--aw-ease-standard),
    background var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard);
}

.status-tab:active {
  transform: none;
}

.status-tab:hover:not(.active) {
  color: var(--aw-ink);
}

.status-tab.active {
  background: var(--aw-surface);
  color: var(--aw-ink);
  font-weight: 500;
  box-shadow: var(--aw-shadow-card);
}

:global([data-theme="dark"]) .status-tab.active {
  background: var(--aw-surface-hover);
}

.tab-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--panel-muted-light);
}

.status-tab.is-active .tab-dot {
  background: var(--panel-green);
}

.status-tab.is-paused .tab-dot {
  background: var(--panel-amber);
}

.status-tab.is-disabled .tab-dot {
  background: var(--panel-red);
}

.tab-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 17px;
  padding: 0 5px;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-hover);
  color: var(--aw-ink-muted-64);
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  line-height: 1;
}

.status-tab.active .tab-count {
  background: var(--panel-primary-soft);
  color: var(--panel-primary);
}

.library-summary {
  font-size: 12px;
  color: var(--panel-muted-light);
  font-variant-numeric: tabular-nums;
}

.item-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.item-card {
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  padding: 13px 16px;
  transition: border-color var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard);
}

.item-card:hover {
  border-color: var(--aw-hairline);
  box-shadow: var(--aw-shadow-card);
}

@media (max-width: 640px) {
  .page-header {
    flex-direction: column;
    align-items: stretch;
    gap: 12px;
  }

  .header-actions {
    padding-top: 0;
  }

  .create-btn {
    width: 100%;
  }

  .library-header {
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
  }

  .status-tabs {
    width: 100%;
  }

  .status-tab {
    flex: 1;
    justify-content: center;
    padding: 0 6px;
  }

  .library-summary {
    display: none;
  }
}

.item-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.item-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--aw-ink);
  flex-wrap: wrap;
}

.item-actions {
  display: flex;
  gap: 2px;
  flex-shrink: 0;
}

.item-meta {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-top: 6px;
  font-size: 12px;
  color: var(--aw-ink-muted);
}

.item-meta-inline {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 14px;
}

.last-change-preview {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 2px;
  padding: 6px 9px;
  border-radius: 6px;
  border: 1px solid var(--aw-divider-soft);
  border-left: 3px solid var(--panel-amber);
  background: var(--aw-surface-hover);
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
}

.last-change-preview:hover {
  border-color: var(--aw-hairline);
  border-left-color: var(--panel-amber);
}

.last-change-tag {
  flex-shrink: 0;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--panel-amber-soft);
  color: var(--panel-amber);
  font-size: 10.5px;
  font-weight: 600;
}

.last-change-summary {
  flex: 1;
  min-width: 0;
  font-family: var(--aw-font-mono);
  font-size: 11.5px;
  color: var(--aw-ink-muted-64);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.last-change-link {
  flex-shrink: 0;
  border: none;
  background: transparent;
  color: var(--aw-primary);
  font-size: 11.5px;
  font-weight: 500;
  padding: 1px 4px;
  border-radius: 4px;
  cursor: pointer;
}

.last-change-link:hover {
  text-decoration: underline;
}

.item-meta .mono,
.item-title .mono {
  font-family: var(--aw-font-mono, monospace);
}

.url-text {
  word-break: break-all;
}

.fail-text {
  color: #d97706;
}

.action-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: var(--aw-btn-height);
  height: var(--aw-btn-height);
  border: none;
  background: transparent;
  border-radius: var(--aw-radius-xs);
  cursor: pointer;
  color: var(--aw-ink-muted);
}

.action-btn:hover {
  color: var(--aw-ink);
  background: var(--aw-surface-hover);
}

.action-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.action-btn-danger:hover {
  color: var(--aw-danger);
}

.badge {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
}

.badge-ok {
  background: rgba(34, 197, 94, 0.12);
  color: #16a34a;
}

.badge-warn {
  background: rgba(245, 158, 11, 0.14);
  color: #d97706;
}

.badge-danger {
  background: rgba(239, 68, 68, 0.12);
  color: #dc2626;
}

.badge-muted {
  background: var(--aw-surface-hover);
  color: var(--aw-ink-muted);
}

.header-editor {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
}

.header-row {
  display: grid;
  grid-template-columns: 1fr 1.4fr 32px;
  gap: 6px;
  align-items: center;
}

.add-header-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  align-self: flex-start;
  height: 26px;
  padding: 0 8px;
  border: 1px dashed var(--aw-hairline);
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 12px;
  cursor: pointer;
}

.add-header-btn:hover {
  color: var(--aw-ink);
  border-color: var(--aw-ink-muted);
}

/* 插入凭据控件：内嵌在值输入框 suffix 里的小文字按钮，尽量少占值输入框宽度 */
.insert-cred-btn {
  border: none;
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 11px;
  line-height: 1;
  padding: 2px 3px;
  border-radius: var(--aw-radius-xs);
  cursor: pointer;
}

.insert-cred-btn:hover {
  color: var(--aw-primary);
  background: var(--aw-surface-hover);
}

/* 脚本路径行：输入框 + 选择按钮同排（V189） */
.script-path-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
}

.script-path-input {
  flex: 1;
  min-width: 0;
}

/* 跟在输入框右侧：高度、圆角与 el-input 默认尺寸对齐，不用对话框 24px 按钮 */
.dialog-btn.script-pick-btn {
  flex-shrink: 0;
  height: var(--el-component-size, 32px);
  padding: 0 15px;
  border-radius: var(--el-border-radius-base);
  font-size: var(--el-font-size-base);
}

.header-hint {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--aw-ink-muted);
}

.field-hint {
  font-size: 12px;
  color: var(--aw-ink-muted);
  margin-left: 8px;
}

/* 探针类型说明：表单项内容是横排 flex，独占一行落到单选下方 */
.field-hint-below {
  flex: 1 0 100%;
  min-width: 0;
  margin-left: 0;
  margin-top: 2px;
  line-height: 1.5;
}

/* 失败自动暂停：开关 + 阈值输入横排 */
.auto-pause-control {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
}

.auto-pause-hint {
  margin-left: 0;
}

.dialog-btn {
  height: var(--aw-btn-height);
  padding: var(--aw-btn-padding);
  border: none;
  border-radius: var(--aw-radius-xs);
  font-size: var(--aw-text-fine);
  font-weight: 500;
  cursor: pointer;
}

.dialog-btn-cancel {
  background: transparent;
  color: var(--aw-ink-muted);
  border: 1px solid var(--aw-hairline);
}

.dialog-btn-confirm {
  background: var(--aw-primary);
  color: #fff;
  margin-left: 8px;
}

.dialog-btn-confirm:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.session-link {
  color: var(--aw-primary);
  cursor: pointer;
}

.session-link:hover {
  text-decoration: underline;
}

.test-body {
  font-size: 13px;
}

.test-line {
  margin: 0 0 8px;
  color: var(--aw-ink);
}

.test-error {
  margin: 0 0 8px;
  color: #dc2626;
  font-size: 12px;
  word-break: break-all;
}

.test-sample-label {
  font-size: 12px;
  color: var(--aw-ink-muted);
  margin-bottom: 4px;
}

.test-sample {
  max-height: 220px;
  overflow: auto;
  margin: 0;
  padding: 8px;
  border-radius: var(--aw-radius-xs);
  background: var(--aw-surface-hover);
  font-size: 12px;
  font-family: var(--aw-font-mono, monospace);
  white-space: pre-wrap;
  word-break: break-all;
}
</style>

<style>
.signal-dialog .el-dialog__title {
  font-size: 15px;
  font-weight: 600;
}
</style>
