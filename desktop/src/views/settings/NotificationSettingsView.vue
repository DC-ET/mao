<template>
  <div class="notification-settings-page">
    <header class="page-header">
      <div class="header-copy">
        <h1 class="page-title">消息通知</h1>
        <p class="page-desc">开启消息通知并配好渠道后，按下方场景开关推送；关闭总开关后全部不推送。</p>
      </div>
      <div class="header-actions">
        <el-switch
          v-model="form.enabled"
          :disabled="loading || saving"
          inline-prompt
          active-text="开"
          inactive-text="关"
          aria-label="任务完成通知"
        />
      </div>
    </header>

    <!-- 骨架加载态 -->
    <div v-if="loading" class="skeleton-list" aria-busy="true">
      <div class="skeleton-card">
        <div class="skeleton-line skeleton-line-sm" />
        <div class="skeleton-pill-row">
          <div class="skeleton-pill" />
          <div class="skeleton-pill" />
          <div class="skeleton-pill" />
        </div>
      </div>
      <div class="skeleton-card">
        <div class="skeleton-line skeleton-line-sm" />
        <div class="skeleton-line skeleton-line-lg" />
      </div>
    </div>

    <template v-else>
      <!-- 推送方式卡片 -->
      <div v-if="form.enabled" class="setting-card">
        <div class="setting-card-header">
          <span class="setting-card-title">推送方式</span>
        </div>
        <!-- pill tab 渠道选择器 -->
        <div class="channel-tabs" role="radiogroup" aria-label="推送渠道">
          <button
            v-for="opt in channelOptions"
            :key="opt.value"
            role="radio"
            :aria-checked="form.channel === opt.value"
            type="button"
            class="channel-tab"
            :class="{ 'is-active': form.channel === opt.value }"
            @click="selectChannel(opt.value as NotificationChannel)"
          >
            {{ opt.label }}
          </button>
        </div>

        <!-- Webhook 地址 -->
        <div v-if="form.channel && form.channel !== 'EMAIL'" class="webhook-row">
          <label class="field-label" for="notification-webhook">Webhook 地址</label>
          <el-input
            id="notification-webhook"
            v-model="form.webhookUrl"
            :type="showWebhook ? 'text' : 'password'"
            :placeholder="webhookPlaceholder"
            autocomplete="off"
            @input="webhookError = ''"
          >
            <template #suffix>
              <el-tooltip :content="showWebhook ? '隐藏地址' : '显示地址'" :show-after="300">
                <button
                  class="input-icon-btn"
                  type="button"
                  :aria-label="showWebhook ? '隐藏地址' : '显示地址'"
                  :title="showWebhook ? '隐藏地址' : '显示地址'"
                  @click="showWebhook = !showWebhook"
                >
                  <el-icon><Hide v-if="showWebhook" /><View v-else /></el-icon>
                </button>
              </el-tooltip>
            </template>
          </el-input>
          <p v-if="webhookError" class="field-error">{{ webhookError }}</p>
          <p v-else-if="preference.webhookConfigured && !form.webhookUrl" class="configured-hint">
            <el-icon><CircleCheck /></el-icon>
            已配置 {{ preference.maskedWebhook }}
          </p>
        </div>

        <!-- 邮件渠道 -->
        <div v-else-if="form.channel === 'EMAIL'" class="webhook-row">
          <label class="field-label">收件邮箱</label>
          <p v-if="currentUserEmail" class="configured-hint">
            <el-icon><Message /></el-icon>
            将发送到：{{ currentUserEmail }}
          </p>
          <p v-else class="field-error">
            尚未填写邮箱，请先到
            <router-link to="/settings/profile" class="email-guide-link">个人资料</router-link>
            填写后再选择邮件通知。
          </p>
          <p class="field-desc email-channel-desc">
            通知邮件发送到个人资料中的邮箱；修改邮箱后自动生效，不会继续发往旧地址。
          </p>
        </div>

        <!-- 在线也推送 -->
        <div v-if="form.channel" class="online-push-row">
          <div class="online-push-info">
            <span class="online-push-label">客户端在线时也推送</span>
            <p class="field-desc">默认仅在桌面端离线时发送 Webhook 通知；开启后无论是否在线都会推送。</p>
          </div>
          <el-switch
            v-model="form.notifyWhenOnline"
            :disabled="saving"
            inline-prompt
            active-text="开"
            inactive-text="关"
            aria-label="客户端在线时也推送"
          />
        </div>
      </div>

      <!-- 操作按钮 -->
      <div class="page-actions">
        <button
          v-if="form.enabled"
          type="button"
          class="secondary-btn"
          :disabled="!canTest || testing || saving"
          @click="handleTest"
        >
          <el-icon><Connection /></el-icon>
          {{ testing ? '发送中…' : '发送测试通知' }}
        </button>
        <button
          type="button"
          class="primary-btn"
          :disabled="!canSave || saving || testing"
          @click="handleSave"
        >
          <el-icon><Check /></el-icon>
          {{ saving ? '保存中…' : '保存' }}
        </button>
      </div>
    </template>

    <!-- 推送场景卡片 -->
    <div class="setting-card event-card">
      <div class="setting-card-header">
        <div>
          <span class="setting-card-title">推送场景</span>
          <p class="field-desc" style="margin-top: 4px;">
            每个场景独立开关。通道总开关关闭时仍可改开关，重新打开后按保存值生效。未配好渠道时不会发送。
          </p>
        </div>
      </div>

      <!-- 骨架 -->
      <div v-if="eventLoading" class="event-skeleton">
        <div v-for="n in 5" :key="n" class="event-skeleton-row">
          <div class="skeleton-line skeleton-line-ev" />
          <div class="skeleton-switch" />
        </div>
      </div>

      <div v-else class="event-list">
        <div
          v-for="key in NOTIFICATION_EVENT_KEYS"
          :key="key"
          class="event-kind-row"
        >
          <span class="event-kind-label">{{ NOTIFICATION_EVENT_LABELS[key] }}</span>
          <el-switch
            :model-value="eventForm[key]"
            :loading="eventSavingKey === key"
            :disabled="eventLoading || eventSavingKey !== null"
            inline-prompt
            active-text="开"
            inactive-text="关"
            :aria-label="NOTIFICATION_EVENT_LABELS[key]"
            @change="(value: string | number | boolean) => handleEventToggle(key, value === true)"
          />
        </div>

        <!-- 等待审批时闪烁任务栏 -->
        <div v-if="isElectronClient()" class="event-kind-row">
          <div class="event-kind-info">
            <span class="event-kind-label">等待审批时闪烁任务栏</span>
            <span class="event-kind-hint">会话等待审批时任务栏图标持续闪烁，切回窗口即停</span>
          </div>
          <el-switch
            v-model="approvalFlash"
            inline-prompt
            active-text="开"
            inactive-text="关"
            aria-label="等待审批时闪烁任务栏"
            @change="setApprovalFlashEnabled(approvalFlash)"
          />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { Check, CircleCheck, Connection, Hide, Message, View } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import {
  getTaskNotificationPreference,
  saveTaskNotificationPreference,
  testTaskNotification,
  getNotificationEventPreference,
  saveNotificationEventPreference,
  type NotificationChannel,
  type TaskNotificationPreference,
  type NotificationEventPreference
} from '../../api'
import { isElectronClient } from '../../utils/platform'
import { isApprovalFlashEnabled, setApprovalFlashEnabled } from '../../utils/approvalFlashPreference'
import { NOTIFICATION_EVENT_KEYS, NOTIFICATION_EVENT_LABELS } from '../../utils/notificationEventLabels'
import { useAuthStore } from '../../stores/auth'

const authStore = useAuthStore()

const channelOptions = [
  { label: '钉钉', value: 'DINGTALK' },
  { label: '飞书', value: 'FEISHU' },
  { label: '邮件', value: 'EMAIL' }
]

const loading = ref(true)
const saving = ref(false)
const testing = ref(false)
const showWebhook = ref(false)
const webhookError = ref('')
const savedChannel = ref<NotificationChannel | null>(null)
const savedConfigured = ref(false)
const savedMaskedWebhook = ref<string | null>(null)
const preference = reactive<TaskNotificationPreference>({
  enabled: false,
  channel: null,
  webhookConfigured: false,
  maskedWebhook: null,
  notifyWhenOnline: false
})
const form = reactive<{
  enabled: boolean
  channel: NotificationChannel | null
  webhookUrl: string
  notifyWhenOnline: boolean
}>({
  enabled: false,
  channel: null,
  webhookUrl: '',
  notifyWhenOnline: false
})

const webhookPlaceholder = computed(() => {
  if (preference.webhookConfigured && form.channel === savedChannel.value) return '留空则保留已配置地址'
  return form.channel === 'DINGTALK'
    ? 'https://oapi.dingtalk.com/robot/send?access_token=...'
    : 'https://open.feishu.cn/open-apis/bot/v2/hook/...'
})

const currentUserEmail = computed(() => (authStore.user?.email ?? '').trim())

const hasUsableWebhook = computed(() => {
  if (form.channel === 'EMAIL') return currentUserEmail.value.length > 0
  return form.webhookUrl.trim().length > 0
    || (preference.webhookConfigured && form.channel === savedChannel.value)
})

const canTest = computed(() => Boolean(form.channel && hasUsableWebhook.value))
const canSave = computed(() => !form.enabled || Boolean(form.channel && hasUsableWebhook.value))

// ─── 推送场景 ───
const eventLoading = ref(true)
const eventSavingKey = ref<keyof NotificationEventPreference | null>(null)
const approvalFlash = ref(isApprovalFlashEnabled())
const eventSaved = reactive<NotificationEventPreference>({
  taskCompletedEnabled: true,
  taskFailedEnabled: true,
  questionPendingEnabled: true,
  approvalPendingEnabled: true,
  budgetWarnEnabled: true,
  openApiCallFailedEnabled: false,
  scheduledTaskPausedEnabled: true,
  triggerDisabledEnabled: true,
  watcherDisabledEnabled: true,
  tokenDisabledEnabled: true,
  weixinReplyWindowClosedEnabled: true
})
const eventForm = reactive<NotificationEventPreference>({ ...eventSaved })

async function loadEventPreference() {
  eventLoading.value = true
  try {
    const data = await getNotificationEventPreference()
    Object.assign(eventSaved, data)
    Object.assign(eventForm, data)
  } catch {
    // 错误 toast 由 API 拦截器统一处理；保留默认值
  } finally {
    eventLoading.value = false
  }
}

async function handleEventToggle(key: keyof NotificationEventPreference, next: boolean) {
  if (eventForm[key] === next) return
  const previous = eventForm[key]
  eventForm[key] = next
  eventSavingKey.value = key
  try {
    const saved = await saveNotificationEventPreference({ [key]: next })
    Object.assign(eventSaved, saved)
    Object.assign(eventForm, saved)
  } catch {
    eventForm[key] = previous
    ElMessage.error('场景开关保存失败，已恢复上次保存的值')
  } finally {
    eventSavingKey.value = null
  }
}

function validateWebhook(): boolean {
  webhookError.value = ''
  if (form.channel === 'EMAIL') return true
  const value = form.webhookUrl.trim()
  if (!value) return hasUsableWebhook.value
  const valid = form.channel === 'DINGTALK'
    ? /^https:\/\/oapi\.dingtalk\.com\/robot\/send\?[^#]*access_token=[^&#]+(?:&[^#]*)?$/.test(value)
    : /^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[^/?#]+$/.test(value)
  if (!valid) webhookError.value = '地址与所选推送方式不匹配'
  return valid
}

function selectChannel(next: NotificationChannel) {
  form.webhookUrl = ''
  showWebhook.value = false
  webhookError.value = ''
  form.channel = next
  if (next !== savedChannel.value) {
    preference.webhookConfigured = false
    preference.maskedWebhook = null
  } else {
    preference.webhookConfigured = savedConfigured.value
    preference.maskedWebhook = savedMaskedWebhook.value
  }
}

async function loadPreference() {
  loading.value = true
  try {
    const data = await getTaskNotificationPreference()
    Object.assign(preference, data)
    form.enabled = data.enabled
    form.channel = data.channel
    form.webhookUrl = ''
    form.notifyWhenOnline = data.notifyWhenOnline
    savedChannel.value = data.channel
    savedConfigured.value = data.webhookConfigured
    savedMaskedWebhook.value = data.maskedWebhook
  } finally {
    loading.value = false
  }
}

async function handleTest() {
  if (!form.channel || !validateWebhook()) return
  testing.value = true
  try {
    await testTaskNotification({
      channel: form.channel,
      webhookUrl: form.webhookUrl.trim() || undefined
    })
    ElMessage.success('测试通知发送成功')
  } catch {
    // Error toast is handled by the shared API interceptor.
  } finally {
    testing.value = false
  }
}

async function handleSave() {
  if (form.enabled && !validateWebhook()) return
  saving.value = true
  try {
    const data = await saveTaskNotificationPreference({
      enabled: form.enabled,
      channel: form.channel,
      webhookUrl: form.webhookUrl.trim() || undefined,
      notifyWhenOnline: form.notifyWhenOnline
    })
    Object.assign(preference, data)
    savedChannel.value = data.channel
    savedConfigured.value = data.webhookConfigured
    savedMaskedWebhook.value = data.maskedWebhook
    form.channel = data.channel
    form.webhookUrl = ''
    form.notifyWhenOnline = data.notifyWhenOnline
    showWebhook.value = false
    ElMessage.success('通知设置已保存')
  } catch {
    // Error toast is handled by the shared API interceptor.
  } finally {
    saving.value = false
  }
}

onMounted(() => {
  loadPreference()
  loadEventPreference()
})
</script>

<style scoped>
.notification-settings-page {
  width: min(680px, 100%);
  display: flex;
  flex-direction: column;
  gap: 16px;
}

/* ── 页头 ── */
.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  margin-bottom: 4px;
}

.header-copy { flex: 1; min-width: 0; }
.header-actions { flex-shrink: 0; padding-top: 2px; }

.page-title {
  margin: 0 0 6px;
  font-size: 20px;
  font-weight: 600;
  color: var(--aw-ink);
  line-height: 1.3;
}

.page-desc {
  margin: 0;
  font-size: 13px;
  color: var(--aw-ink-muted);
  line-height: 1.6;
}

/* ── 骨架加载态 ── */
.skeleton-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.skeleton-card {
  padding: 16px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.skeleton-line,
.skeleton-pill,
.skeleton-switch {
  background: var(--panel-hover);
  animation: notif-skeleton-pulse 1.5s ease-in-out infinite;
  border-radius: 4px;
}

.skeleton-line-sm { height: 12px; width: 100px; }
.skeleton-line-lg { height: 32px; width: 100%; border-radius: 6px; }
.skeleton-line-ev { height: 13px; width: 140px; }

.skeleton-pill-row {
  display: flex;
  gap: 6px;
}

.skeleton-pill {
  height: 30px;
  width: 72px;
  border-radius: var(--aw-radius-pill);
}

.skeleton-switch {
  width: 44px;
  height: 22px;
  border-radius: var(--aw-radius-pill);
  flex-shrink: 0;
}

@keyframes notif-skeleton-pulse {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  .skeleton-line, .skeleton-pill, .skeleton-switch { animation: none; }
}

/* ── 设置卡片 ── */
.setting-card {
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  padding: 16px;
}

.setting-card-header {
  margin-bottom: 14px;
}

.setting-card-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--aw-ink);
}

/* ── 渠道选择 pill ── */
.channel-tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  background: var(--panel-hover);
  border-radius: var(--aw-radius-pill);
  margin-bottom: 16px;
}

.channel-tab {
  display: inline-flex;
  align-items: center;
  height: 26px;
  padding: 0 14px;
  border: none;
  border-radius: var(--aw-radius-pill);
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard),
    color var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard);
}

.channel-tab:hover:not(.is-active) {
  color: var(--aw-ink);
  background: var(--panel-hover-strong);
}

.channel-tab.is-active {
  background: var(--aw-surface);
  color: var(--aw-ink);
  font-weight: 600;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
}

/* 与渠道绑定页同一套 pill：暗色下选中底必须比轨道更亮，否则看不出当前项 */
[data-theme="dark"] .channel-tabs {
  background: var(--panel-bg);
  box-shadow: inset 0 0 0 1px var(--aw-divider-soft);
}

[data-theme="dark"] .channel-tab.is-active {
  background: var(--aw-surface-hover);
  box-shadow: var(--aw-shadow-card);
}

/* ── Webhook 输入 ── */
.webhook-row {
  margin-bottom: 14px;
}

.webhook-row:last-child { margin-bottom: 0; }

.field-label {
  display: block;
  margin-bottom: 8px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--aw-ink-muted);
}

.webhook-row :deep(.el-input) {
  max-width: 540px;
}

.input-icon-btn {
  width: var(--aw-btn-height);
  height: var(--aw-btn-height);
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  background: transparent;
  color: var(--aw-ink-muted);
  cursor: pointer;
}

.input-icon-btn:hover { color: var(--aw-ink); }

.configured-hint,
.field-error {
  display: flex;
  align-items: center;
  gap: 5px;
  margin: 8px 0 0;
  font-size: 12px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.configured-hint { color: var(--aw-success); }
.field-error { color: var(--aw-danger); }

.email-guide-link { color: var(--aw-primary); text-decoration: none; }
.email-guide-link:hover { text-decoration: underline; }
.email-channel-desc { margin-top: 10px; }

.field-desc {
  margin: 0;
  font-size: 12px;
  color: var(--aw-ink-muted);
  line-height: 1.6;
}

/* ── 在线也推送 ── */
.online-push-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
  padding-top: 14px;
  border-top: 1px solid var(--aw-divider-soft);
  margin-top: 14px;
}

.online-push-info { flex: 1; min-width: 0; }

.online-push-label {
  display: block;
  font-size: 13px;
  font-weight: 500;
  color: var(--aw-ink);
  margin-bottom: 4px;
}

/* ── 操作按钮 ── */
.page-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
}

.primary-btn,
.secondary-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 14px;
  border-radius: var(--aw-radius-sm);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard),
    opacity var(--aw-motion-fast) var(--aw-ease-standard);
}

.primary-btn {
  border: none;
  background: var(--aw-primary);
  color: var(--aw-on-primary);
  box-shadow: 0 1px 2px rgba(var(--aw-accent-rgb), 0.22);
}

.primary-btn:hover:not(:disabled) { background: var(--aw-primary-focus); }

.secondary-btn {
  border: 1px solid var(--aw-hairline);
  background: var(--aw-surface);
  color: var(--aw-ink);
}

.secondary-btn:hover:not(:disabled) { background: var(--aw-surface-hover); }

.primary-btn:disabled,
.secondary-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* ── 推送场景卡片 ── */
.event-card {
  margin-top: 4px;
}

/* 场景骨架 */
.event-skeleton {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.event-skeleton-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 0;
  border-bottom: 1px solid var(--aw-divider-soft);
}

.event-list {
  display: flex;
  flex-direction: column;
}

.event-kind-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 0;
  border-bottom: 1px solid var(--aw-divider-soft);
}

.event-kind-row:last-child { border-bottom: none; }

.event-kind-info { flex: 1; min-width: 0; }

.event-kind-label {
  font-size: 13px;
  color: var(--aw-ink);
  display: block;
}

.event-kind-hint {
  font-size: 11.5px;
  color: var(--aw-ink-muted);
  line-height: 1.5;
  margin-top: 2px;
  display: block;
}

@media (max-width: 640px) {
  .page-actions { flex-wrap: wrap; }
  .primary-btn, .secondary-btn { flex: 1 1 160px; }
}
</style>
