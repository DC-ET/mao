<template>
  <div class="weixin-bot-panel">
    <p class="panel-desc">
      扫码绑定微信Bot后，您可以通过微信与AI Agent进行对话，无需打开桌面客户端。
    </p>

    <!-- 骨架加载态 -->
    <div v-if="loading" class="skeleton-list" aria-busy="true">
      <div class="skeleton-card">
        <div class="skeleton-line skeleton-line-lg" />
        <div class="skeleton-line skeleton-line-md" />
        <div class="skeleton-pill" />
      </div>
    </div>

    <!-- 已绑定态 -->
    <div v-else-if="bindingStatus.bound" class="binding-list">
      <!-- 绑定信息卡 -->
      <article class="binding-card" :class="{ 'is-unbinding': confirmingUnbind }">
        <div class="binding-header">
          <div class="binding-title-row">
            <span class="binding-name">已绑定微信Bot</span>
            <span class="meta-badge bound-badge">已绑定</span>
          </div>
          <div class="row-actions">
            <template v-if="confirmingUnbind">
              <button type="button" class="row-action-btn is-danger-solid" @click="confirmUnbind">
                <span>确认解绑</span>
              </button>
              <button type="button" class="row-action-btn" @click="confirmingUnbind = false">
                <span>取消</span>
              </button>
            </template>
            <template v-else>
              <button type="button" class="row-action-btn is-danger" @click="confirmingUnbind = true">
                <el-icon :size="12"><Delete /></el-icon>
                <span>解绑</span>
              </button>
            </template>
          </div>
        </div>
        <div class="binding-meta">
          <span class="meta-time">
            <el-icon :size="11" class="meta-icon"><Clock /></el-icon>
            <span>绑定于 {{ formatTime(bindingStatus.boundAt) }}</span>
          </span>
          <span v-if="bindingStatus.accountId" class="meta-account">
            账号：{{ bindingStatus.accountId }}
          </span>
        </div>
      </article>

      <!-- 语音回复设置卡 -->
      <article class="binding-card voice-card">
        <div class="voice-row">
          <div class="voice-info">
            <div class="voice-title">语音回复</div>
            <div class="voice-desc">Agent 完成任务后，将回复内容合成为语音发送到微信（先发文本，再附带语音）。</div>
          </div>
          <el-switch
            :model-value="voiceReply"
            :loading="voiceSaving"
            @change="handleVoiceReplyChange"
          />
        </div>
      </article>
    </div>

    <!-- 未绑定空态 -->
    <div v-else class="empty-state">
      <div class="empty-icon-wrap" aria-hidden="true">
        <el-icon :size="20"><ChatDotRound /></el-icon>
      </div>
      <p class="empty-title">尚未绑定微信Bot</p>
      <p class="empty-desc">扫码绑定后即可通过微信与 Agent 对话，无需打开客户端</p>
      <button type="button" class="empty-action-btn is-primary" @click="handleBind">
        <el-icon :size="13"><Plus /></el-icon>
        <span>绑定微信Bot</span>
      </button>
    </div>

    <!-- 绑定二维码弹窗 -->
    <el-dialog
      v-model="dialogVisible"
      title="绑定微信Bot"
      width="480px"
      class="weixin-bot-dialog management-dialog"
      append-to-body
      @closed="resetQrcode"
    >
      <div class="qrcode-container">
        <!-- 二维码加载骨架 -->
        <div v-if="qrcodeLoading" class="qrcode-skeleton">
          <div class="qrcode-skeleton-box" />
          <div class="skeleton-line skeleton-line-hint" />
        </div>
        <div v-else-if="qrcodeError" class="qrcode-error">
          <p class="qrcode-error-text">{{ qrcodeError }}</p>
          <button type="button" class="retry-btn" @click="fetchQrcode">重试</button>
        </div>
        <div v-else class="qrcode-content">
          <img :src="qrcodeData.qrDataUrl" alt="微信扫码二维码" class="qrcode-image" />
          <p class="qrcode-tip">{{ qrcodeData.message }}</p>
          <div v-if="scanStatus" class="scan-status" :class="scanStatus">
            <p v-if="scanStatus === 'wait'">等待扫码…</p>
            <p v-else-if="scanStatus === 'scaned'">已扫码，请在微信中确认登录</p>
            <p v-else-if="scanStatus === 'confirmed'">绑定成功！</p>
            <p v-else-if="scanStatus === 'expired'">二维码已过期，请重新获取</p>
          </div>
        </div>
      </div>
      <template #footer>
        <div class="dialog-footer-bar">
          <span class="dialog-shortcut-hint" />
          <div class="dialog-footer-actions">
            <button type="button" class="dialog-btn dialog-btn-cancel" @click="dialogVisible = false">取消</button>
            <button
              v-if="scanStatus === 'expired'"
              type="button"
              class="dialog-btn dialog-btn-confirm"
              @click="fetchQrcode"
            >
              重新获取
            </button>
          </div>
        </div>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue'
import { Plus, Delete, Clock, ChatDotRound } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import QRCode from 'qrcode'
import { api } from '../../api'
import { getWeixinPreference, saveWeixinPreference } from '../../api'

interface BindingStatus {
  bound: boolean
  accountId?: string
  boundAt?: string
}

interface QrcodeData {
  sessionKey: string
  qrDataUrl: string
  message: string
}

interface QrcodeStatusData {
  status: string
  botToken?: string
  baseUrl?: string
  ilinkUserId?: string
}

const loading = ref(false)
const bindingStatus = ref<BindingStatus>({ bound: false })
const voiceReply = ref(false)
const voiceSaving = ref(false)
const confirmingUnbind = ref(false)
const dialogVisible = ref(false)
const qrcodeLoading = ref(false)
const qrcodeError = ref('')
const qrcodeData = ref<QrcodeData>({ sessionKey: '', qrDataUrl: '', message: '' })
const scanStatus = ref('')
let statusPollingTimer: number | null = null
let pollingActive = false
let confirmFailures = 0

function formatTime(value?: string) {
  if (!value) return '-'
  return value.replace('T', ' ').slice(0, 16)
}

async function fetchBindingStatus() {
  loading.value = true
  try {
    const { data } = await api.get('/weixin/binding/status')
    bindingStatus.value = data || { bound: false }
    if (bindingStatus.value.bound) {
      await loadVoicePreference()
    }
  } catch {
    // 拦截器已统一 toast
  } finally {
    loading.value = false
  }
}

async function loadVoicePreference() {
  try {
    const pref = await getWeixinPreference()
    voiceReply.value = pref.voiceReply
  } catch (error) {
    console.error('加载微信语音偏好失败:', error)
  }
}

async function handleVoiceReplyChange(value: boolean | string | number) {
  const next = Boolean(value)
  voiceSaving.value = true
  try {
    const pref = await saveWeixinPreference({ voiceReply: next })
    voiceReply.value = pref.voiceReply
    ElMessage.success(next ? '已开启语音回复' : '已关闭语音回复')
  } catch (error: any) {
    voiceReply.value = !next
    ElMessage.error(error.message || '保存失败')
  } finally {
    voiceSaving.value = false
  }
}

async function fetchQrcode() {
  qrcodeLoading.value = true
  qrcodeError.value = ''
  scanStatus.value = ''
  try {
    const { data } = await api.get('/weixin/qrcode')
    const qrImageUrl = data.qrDataUrl
    const dataUrl = await QRCode.toDataURL(qrImageUrl, {
      width: 256,
      margin: 2,
      errorCorrectionLevel: 'M'
    })
    qrcodeData.value = { ...data, qrDataUrl: dataUrl }
    startStatusPolling()
  } catch (error: any) {
    qrcodeError.value = error.message || '获取二维码失败'
  } finally {
    qrcodeLoading.value = false
  }
}

function startStatusPolling() {
  stopStatusPolling()
  pollingActive = true
  confirmFailures = 0
  consecutiveErrors = 0
  pollStartedAt = Date.now()
  pollStatus()
}

const POLL_TOTAL_TIMEOUT_MS = 5 * 60 * 1000
const POLL_MAX_CONSECUTIVE_ERRORS = 5
let pollStartedAt = 0
let consecutiveErrors = 0

async function pollStatus() {
  if (!pollingActive) return

  try {
    const { data } = await api.get<QrcodeStatusData>('/weixin/qrcode/status', {
      params: { sessionKey: qrcodeData.value.sessionKey },
      timeout: 12000,
      skipErrorToast: true
    })
    consecutiveErrors = 0
    if (data.status !== 'confirmed') scanStatus.value = data.status

    if (data.status === 'confirmed') {
      if (!data.botToken || !data.baseUrl || !data.ilinkUserId) {
        stopStatusPolling()
        scanStatus.value = 'expired'
        ElMessage.error('绑定信息不完整，请重新扫码')
        return
      }

      try {
        await api.post('/weixin/binding/confirm', null, {
          params: {
            sessionKey: qrcodeData.value.sessionKey,
            botToken: data.botToken,
            baseUrl: data.baseUrl,
            ilinkUserId: data.ilinkUserId
          }
        })
      } catch (confirmError) {
        console.error('确认绑定失败:', confirmError)
        confirmFailures++
        if (confirmFailures <= 2) {
          ElMessage.error('绑定确认失败，正在重试…')
        }
        if (pollingActive && Date.now() - pollStartedAt <= POLL_TOTAL_TIMEOUT_MS) {
          statusPollingTimer = window.setTimeout(pollStatus, 3000)
        } else if (pollingActive) {
          stopStatusPolling()
          scanStatus.value = 'expired'
        }
        return
      }

      scanStatus.value = data.status
      stopStatusPolling()
      ElMessage.success('微信Bot绑定成功！')
      dialogVisible.value = false
      await fetchBindingStatus()
    } else if (data.status === 'expired') {
      stopStatusPolling()
    } else {
      if (Date.now() - pollStartedAt > POLL_TOTAL_TIMEOUT_MS) {
        stopStatusPolling()
        scanStatus.value = 'expired'
        return
      }
      if (pollingActive) {
        statusPollingTimer = window.setTimeout(pollStatus, 2000)
      }
    }
  } catch (error) {
    console.error('查询扫码状态失败:', error)
    consecutiveErrors++
    if (!pollingActive) return
    if (consecutiveErrors >= POLL_MAX_CONSECUTIVE_ERRORS || Date.now() - pollStartedAt > POLL_TOTAL_TIMEOUT_MS) {
      stopStatusPolling()
      scanStatus.value = 'expired'
      return
    }
    statusPollingTimer = window.setTimeout(pollStatus, 3000)
  }
}

function stopStatusPolling() {
  pollingActive = false
  if (statusPollingTimer) {
    clearTimeout(statusPollingTimer)
    statusPollingTimer = null
  }
}

function resetQrcode() {
  stopStatusPolling()
  qrcodeData.value = { sessionKey: '', qrDataUrl: '', message: '' }
  scanStatus.value = ''
  qrcodeError.value = ''
}

function handleBind() {
  dialogVisible.value = true
  fetchQrcode()
}

async function confirmUnbind() {
  try {
    await api.delete('/weixin/binding')
    ElMessage.success('已成功解绑微信Bot')
    confirmingUnbind.value = false
    await fetchBindingStatus()
  } catch (error: any) {
    ElMessage.error(error.message || '解绑失败')
  }
}

onMounted(() => {
  fetchBindingStatus()
})

onUnmounted(() => {
  stopStatusPolling()
})
</script>

<style scoped>
.weixin-bot-panel {
  max-width: 640px;
}

.panel-desc {
  font-size: 13px;
  color: var(--aw-ink-muted);
  margin: 0 0 20px;
  line-height: 1.6;
}

/* ── 骨架加载态 ── */
.skeleton-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.skeleton-card {
  padding: 15px 16px 13px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface);
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.skeleton-line,
.skeleton-pill {
  border-radius: 4px;
  background: var(--panel-hover);
  animation: weixin-skeleton-pulse 1.5s ease-in-out infinite;
}

.skeleton-line-lg { height: 14px; width: 40%; }
.skeleton-line-md { height: 14px; width: 60%; }
.skeleton-line-hint { height: 12px; width: 55%; margin: 0 auto; }
.skeleton-pill { height: 16px; width: 110px; border-radius: var(--aw-radius-pill); }

@keyframes weixin-skeleton-pulse {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  .skeleton-line, .skeleton-pill { animation: none; }
}

/* ── 空态 ── */
.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 44px 20px;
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
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface);
  color: var(--aw-ink);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard),
    color var(--aw-motion-fast) var(--aw-ease-standard);
}

.empty-action-btn.is-primary {
  border-color: transparent;
  background: var(--aw-primary);
  color: var(--aw-on-primary);
}

.empty-action-btn.is-primary:hover {
  background: var(--aw-primary-focus);
}

/* ── 绑定卡片列表 ── */
.binding-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.binding-card {
  position: relative;
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  padding: 13px 16px 11px 19px;
  transition: border-color var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard);
}

.binding-card::before {
  content: '';
  position: absolute;
  left: 0;
  top: 12px;
  bottom: 12px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--panel-green, #22c55e);
  opacity: 0.6;
  transition: opacity var(--aw-motion-fast) var(--aw-ease-standard);
}

.binding-card:hover {
  border-color: var(--aw-hairline);
  box-shadow: var(--aw-shadow-card);
}

.binding-card:hover::before {
  opacity: 1;
}

.binding-card.is-unbinding {
  border-color: color-mix(in srgb, var(--panel-red) 40%, var(--aw-divider-soft));
}

.binding-card.is-unbinding::before {
  background: var(--panel-red);
}

/* 语音卡的竖条用 primary 蓝 */
.voice-card::before {
  background: var(--panel-primary, var(--aw-primary));
}

.binding-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.binding-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.binding-name {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--aw-ink);
}

.meta-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: var(--aw-radius-pill);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.65;
  flex-shrink: 0;
}

.bound-badge {
  background: var(--panel-green-soft, rgba(34, 197, 94, 0.12));
  color: var(--panel-green, #16a34a);
}

/* ── 行操作按钮 ── */
.row-actions {
  display: flex;
  align-items: center;
  gap: 4px;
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

.row-action-btn:hover {
  background: var(--panel-hover-strong);
  color: var(--aw-ink);
}

.row-action-btn.is-danger:hover {
  background: var(--panel-red-soft);
  color: var(--panel-red);
}

.row-action-btn.is-danger-solid {
  background: var(--panel-red);
  color: #fff;
  font-weight: 500;
}

.row-action-btn.is-danger-solid:hover {
  filter: brightness(0.94);
}

/* ── 卡片元信息 ── */
.binding-meta {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 9px;
  padding-top: 8px;
  border-top: 1px solid var(--aw-divider-soft);
  flex-wrap: wrap;
}

.meta-time,
.meta-account {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--panel-muted-light, var(--aw-ink-muted));
  font-variant-numeric: tabular-nums;
}

.meta-icon {
  opacity: 0.75;
}

/* ── 语音回复卡片 ── */
.voice-card {
  /* 继承 binding-card，无额外样式 */
}

.voice-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.voice-info {
  flex: 1;
  min-width: 0;
}

.voice-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--aw-ink);
  margin-bottom: 4px;
}

.voice-desc {
  font-size: 12px;
  color: var(--aw-ink-muted);
  line-height: 1.55;
}

/* ── 二维码弹窗内容 ── */
.qrcode-container {
  text-align: center;
  padding: 16px 20px 8px;
}

.qrcode-skeleton {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
  padding: 8px 0 16px;
}

.qrcode-skeleton-box {
  width: 200px;
  height: 200px;
  border-radius: 8px;
  background: var(--panel-hover);
  animation: weixin-skeleton-pulse 1.5s ease-in-out infinite;
}

.qrcode-error {
  padding: 20px 0;
}

.qrcode-error-text {
  margin: 0 0 12px;
  font-size: 13px;
  color: var(--panel-red, var(--aw-danger));
}

.retry-btn {
  display: inline-flex;
  align-items: center;
  height: var(--aw-btn-height);
  padding: var(--aw-btn-padding);
  border: 1px solid var(--aw-primary);
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-primary);
  font-size: var(--aw-text-fine);
  font-weight: 500;
  cursor: pointer;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard);
}

.retry-btn:hover {
  background: var(--aw-accent-bg);
}

.qrcode-content {
  display: flex;
  flex-direction: column;
  align-items: center;
}

.qrcode-image {
  max-width: 220px;
  max-height: 220px;
  border-radius: 6px;
  margin-bottom: 14px;
}

.qrcode-tip {
  font-size: 13px;
  color: var(--aw-ink-muted);
  margin: 0 0 10px;
}

.scan-status {
  font-size: 13px;
  font-weight: 500;
  color: var(--aw-ink);
}

.scan-status p {
  margin: 0;
}

.scan-status.confirmed {
  color: var(--panel-green, #16a34a);
}

.scan-status.expired {
  color: var(--panel-red, var(--aw-danger));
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

.dialog-footer-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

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

.dialog-btn-cancel:hover {
  color: var(--aw-ink);
  border-color: var(--aw-divider-soft);
}

.dialog-btn-confirm {
  background: var(--aw-primary);
  color: var(--aw-on-primary);
}

.dialog-btn-confirm:hover {
  background: var(--aw-primary-focus);
}
</style>

<style>
.weixin-bot-dialog .el-dialog__title {
  font-size: 15px;
  font-weight: 600;
}

.weixin-bot-dialog .el-dialog__body {
  padding-top: 12px;
}
</style>
