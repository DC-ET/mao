<template>
  <div class="notification-settings-page">
    <header class="page-header">
      <div>
        <h1 class="page-title">消息通知</h1>
        <p class="page-desc">开启消息通知并配好渠道后，按下方场景开关推送；关闭总开关后全部不推送。</p>
      </div>
      <el-switch
        v-model="form.enabled"
        :disabled="loading || saving"
        inline-prompt
        active-text="开"
        inactive-text="关"
        aria-label="任务完成通知"
      />
    </header>

    <div v-if="loading" class="loading-state">加载中...</div>

    <template v-else>
      <section v-if="form.enabled" class="settings-section">
        <label class="field-label">推送方式</label>
        <el-segmented
          v-model="form.channel"
          :options="channelOptions"
          class="channel-control"
          @change="handleChannelChange"
        />
      </section>

      <section v-if="form.enabled && form.channel && form.channel !== 'EMAIL'" class="settings-section webhook-section">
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
              <button class="input-icon-btn" type="button" @click="showWebhook = !showWebhook">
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
      </section>

      <section v-else-if="form.enabled && form.channel === 'EMAIL'" class="settings-section webhook-section">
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
      </section>

      <section v-if="form.enabled && form.channel" class="settings-section online-push-section">
        <div class="online-push-row">
          <div>
            <span class="online-push-label">客户端在线时也推送</span>
            <p class="field-desc online-push-desc">默认仅在桌面端离线时发送 Webhook 通知；开启后无论是否在线都会推送。</p>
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
      </section>

      <footer class="page-actions">
        <button
          v-if="form.enabled"
          class="secondary-btn"
          type="button"
          :disabled="!canTest || testing || saving"
          @click="handleTest"
        >
          <el-icon><Connection /></el-icon>
          {{ testing ? '发送中...' : '发送测试通知' }}
        </button>
        <button class="primary-btn" type="button" :disabled="!canSave || saving || testing" @click="handleSave">
          <el-icon><Check /></el-icon>
          {{ saving ? '保存中...' : '保存' }}
        </button>
      </footer>
    </template>

    <section class="settings-section event-section">
      <div class="section-head">
        <div>
          <label class="field-label">推送场景</label>
          <p class="field-desc">
            每个场景独立开关。通道总开关关闭时仍可改开关，重新打开后按保存值生效。未配好渠道时不会发送。
          </p>
        </div>
      </div>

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

      <!-- 等待审批任务栏闪烁（批次 29 提案 5）：本机偏好 aw-approval-flash，缺省开；与场景开关相互独立 -->
      <div class="event-kind-row" v-if="isElectronClient()">
        <span class="event-kind-label">等待审批时闪烁任务栏</span>
        <span class="event-kind-hint">会话等待审批时任务栏图标持续闪烁，切回窗口即停</span>
        <el-switch
          v-model="approvalFlash"
          inline-prompt
          active-text="开"
          inactive-text="关"
          aria-label="等待审批时闪烁任务栏"
          @change="setApprovalFlashEnabled(approvalFlash)"
        />
      </div>
    </section>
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
/** 已保存配置的快照：切走渠道后再切回时恢复「已配置」展示状态 */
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

/** 当前用户资料邮箱：邮件渠道的收件地址（后端保存时从用户表取，页面只做门禁与展示）。 */
const currentUserEmail = computed(() => (authStore.user?.email ?? '').trim())

const hasUsableWebhook = computed(() => {
  // EMAIL 分支旁路：可用性 = 资料邮箱非空，不要求 webhook 输入
  if (form.channel === 'EMAIL') return currentUserEmail.value.length > 0
  return form.webhookUrl.trim().length > 0
    || (preference.webhookConfigured && form.channel === savedChannel.value)
})

const canTest = computed(() => Boolean(form.channel && hasUsableWebhook.value))
const canSave = computed(() => !form.enabled || Boolean(form.channel && hasUsableWebhook.value))

// ─── 推送场景开关（每个开关变更即 PUT；失败回滚） ───
const eventLoading = ref(true)
const eventSavingKey = ref<keyof NotificationEventPreference | null>(null)
// 等待审批任务栏闪烁（批次 29 提案 5）：本机偏好即时生效，不走场景开关保存链路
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
  // EMAIL 分支旁路：地址来自个人资料邮箱，无本地输入可校验
  if (form.channel === 'EMAIL') return true
  const value = form.webhookUrl.trim()
  if (!value) return hasUsableWebhook.value
  const valid = form.channel === 'DINGTALK'
    ? /^https:\/\/oapi\.dingtalk\.com\/robot\/send\?[^#]*access_token=[^&#]+(?:&[^#]*)?$/.test(value)
    : /^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[^/?#]+$/.test(value)
  if (!valid) webhookError.value = '地址与所选推送方式不匹配'
  return valid
}

function handleChannelChange(value: string | number | boolean) {
  const next = value as NotificationChannel
  form.webhookUrl = ''
  showWebhook.value = false
  webhookError.value = ''
  if (next !== savedChannel.value) {
    preference.webhookConfigured = false
    preference.maskedWebhook = null
  } else {
    // 切回已保存渠道：恢复快照，让「已配置地址」状态与占位提示回归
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
}

.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
  padding-bottom: 24px;
  border-bottom: 1px solid var(--aw-divider-soft);
}

.page-title {
  margin: 0 0 8px;
  color: var(--aw-ink);
  font-size: 20px;
  font-weight: 600;
  letter-spacing: var(--aw-tracking);
}

.page-desc {
  margin: 0;
  color: var(--aw-ink-muted-48);
  font-size: 13px;
  line-height: 1.5;
}

.loading-state {
  padding: 48px 0;
  color: var(--aw-ink-muted-48);
  font-size: 13px;
}

.settings-section {
  padding: 24px 0;
  border-bottom: 1px solid var(--aw-divider-soft);
}

.field-label {
  display: block;
  margin-bottom: 10px;
  color: var(--aw-ink);
  font-size: 13px;
  font-weight: 500;
}

.channel-control {
  width: 280px;
  max-width: 100%;
}

.webhook-section :deep(.el-input) {
  max-width: 620px;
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
  color: var(--aw-ink-muted-48);
  cursor: pointer;
}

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

.configured-hint {
  color: var(--aw-success);
}

.field-error {
  color: var(--aw-danger);
}

.page-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  padding-top: 24px;
}

.section-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.field-desc {
  margin: 0;
  color: var(--aw-ink-muted-48);
  font-size: 12px;
  line-height: 1.6;
}

.event-kind-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 0;
  border-bottom: 1px solid var(--aw-divider-soft);
}

.event-kind-label {
  font-size: 13px;
  color: var(--aw-ink);
}

.event-kind-hint {
  max-width: 280px;
  font-size: 12px;
  line-height: 1.5;
  text-align: right;
  color: var(--aw-ink-muted-48);
}

.email-guide-link {
  color: var(--aw-primary);
  text-decoration: none;
}

.email-guide-link:hover {
  text-decoration: underline;
}

.email-channel-desc {
  margin-top: 10px;
}

.online-push-section {
  padding: 16px 0;
}

.online-push-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 24px;
}

.online-push-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--aw-ink);
}

.online-push-desc {
  margin-top: 4px;
}

.primary-btn,
.secondary-btn {
  height: var(--aw-btn-height);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 34px;
  padding: var(--aw-btn-padding);
  border-radius: var(--aw-radius-xs);
  font-size: var(--aw-text-fine);
  font-weight: 500;
  cursor: pointer;
}

.primary-btn {
  border: 1px solid var(--aw-primary);
  background: var(--aw-primary);
  color: var(--aw-on-primary);
}

.secondary-btn {
  border: 1px solid var(--aw-hairline);
  background: var(--aw-canvas);
  color: var(--aw-ink);
}

.primary-btn:disabled,
.secondary-btn:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

@media (max-width: 640px) {
  .page-header {
    gap: 16px;
  }

  .page-actions {
    flex-wrap: wrap;
  }

  .primary-btn,
  .secondary-btn {
    flex: 1 1 180px;
  }
}
</style>
