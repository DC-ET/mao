<template>
  <div class="dingtalk-bot-panel">
    <p class="panel-desc">
      完成钉钉账号授权后，即可在钉钉里私聊机器人，或在群里 @ 机器人。绑定把当前 Mao 用户和钉钉 userid 连起来，绑定一次对所有机器人通用。钉钉身份不会创建新的 Mao 账号。
    </p>

    <!-- 已绑定：绑定卡片 -->
    <article v-if="authorized" class="binding-card" :class="{ 'is-unbinding': confirmingUnbind }">
      <div class="binding-header">
        <div class="binding-title-row">
          <span class="binding-name">已绑定钉钉账号</span>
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
            <button type="button" class="row-action-btn" :disabled="loading" @click="startAuthorization">
              <el-icon :size="12"><RefreshLeft /></el-icon>
              <span>重新绑定</span>
            </button>
            <button type="button" class="row-action-btn is-danger" @click="confirmingUnbind = true">
              <el-icon :size="12"><Delete /></el-icon>
              <span>解绑</span>
            </button>
          </template>
        </div>
      </div>
      <div class="binding-meta">
        <span class="meta-account">钉钉 userid：{{ userid || '—' }}</span>
        <span v-if="boundAt" class="meta-time">
          <el-icon :size="11" class="meta-icon"><Clock /></el-icon>
          <span>绑定于 {{ boundAt }}</span>
        </span>
      </div>
    </article>

    <!-- 未绑定：空态引导 -->
    <div v-else class="empty-state">
      <div class="empty-icon-wrap" aria-hidden="true">
        <el-icon :size="20"><Link /></el-icon>
      </div>
      <p class="empty-title">尚未绑定钉钉账号</p>
      <p class="empty-desc">在钉钉授权页确认后即可完成绑定，支持私聊机器人或群内 @ 机器人</p>
      <button type="button" class="empty-action-btn is-primary" :disabled="loading" @click="startAuthorization">
        <el-icon :size="13"><Link /></el-icon>
        <span>{{ loading ? '正在准备授权…' : '绑定钉钉账号' }}</span>
      </button>
    </div>

    <!-- 授权等待弹窗 -->
    <el-dialog v-model="dialogVisible" title="绑定钉钉账号" width="460px" class="dingtalk-bot-dialog management-dialog" append-to-body @closed="clearPollTimer">
      <div class="dialog-content">
        <p class="dialog-title">请在打开的钉钉页面中完成授权</p>
        <p class="dialog-desc">授权完成后本页会自动检测绑定结果。</p>
        <button type="button" class="open-link-btn" :disabled="!authUrl" @click="handleOpenAuthPage">
          重新打开授权页面
        </button>
        <p v-if="statusText" class="status-text">{{ statusText }}</p>
      </div>
      <template #footer>
        <div class="dialog-footer-bar">
          <span class="dialog-shortcut-hint" />
          <div class="dialog-footer-actions">
            <button type="button" class="dialog-btn dialog-btn-cancel" @click="dialogVisible = false">取消</button>
          </div>
        </div>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue'
import { Link, Delete, RefreshLeft, Clock } from '@element-plus/icons-vue'
import { useRoute } from 'vue-router'
import { ElMessage } from 'element-plus'
import { api } from '../../api'
import { openExternalUrl } from '../../utils/capacitor'

interface BindingStatus { bound: boolean; userid?: string | null; boundAt?: string | null }

const route = useRoute()
const loading = ref(false)
const authorized = ref(false)
const confirmingUnbind = ref(false)
const userid = ref('')
const boundAt = ref('')
const dialogVisible = ref(false)
const statusText = ref('')
const authUrl = ref('')
let pollTimer: number | null = null
let pollStartedAt = 0

async function loadStatus() {
  try {
    const { data } = await api.get<BindingStatus>('/dingtalk/binding/status')
    authorized.value = data?.bound === true
    userid.value = data?.userid ?? ''
    boundAt.value = data?.boundAt ?? ''
  } catch { /* 拦截器提示 */ }
}

async function startAuthorization() {
  loading.value = true
  statusText.value = ''
  try {
    const { data } = await api.post<{ authUrl: string }>('/dingtalk/binding')
    authUrl.value = data?.authUrl || ''
    if (!authUrl.value) {
      ElMessage.error('管理员尚未配置钉钉登录，暂时无法绑定')
      return
    }
    dialogVisible.value = true
    const opened = await openAuthPage()
    if (!opened) {
      statusText.value = '授权页面被浏览器拦截，请允许弹窗后重试'
      ElMessage.error('授权页面被浏览器拦截，请允许弹窗后重试')
      return
    }
    startPolling()
  } catch (error: unknown) {
    ElMessage.error(error instanceof Error ? error.message : '获取钉钉授权链接失败')
  } finally {
    loading.value = false
  }
}

async function openAuthPage(): Promise<boolean> {
  if (!authUrl.value) return false
  return openExternalUrl(authUrl.value)
}

async function handleOpenAuthPage() {
  const opened = await openAuthPage()
  if (!opened) {
    statusText.value = '授权页面被浏览器拦截，请允许弹窗后重试'
    ElMessage.error('授权页面被浏览器拦截，请允许弹窗后重试')
  }
}

function startPolling() {
  clearPollTimer()
  pollStartedAt = Date.now()
  const baselineUserid = userid.value
  const baselineBoundAt = boundAt.value
  pollTimer = window.setInterval(async () => {
    if (Date.now() - pollStartedAt > 10 * 60 * 1000) {
      clearPollTimer()
      statusText.value = '授权超时，请重新发起绑定。'
      return
    }
    try {
      const { data } = await api.get<BindingStatus>('/dingtalk/binding/status')
      const nextUserid = data?.userid ?? ''
      const nextBoundAt = data?.boundAt ?? ''
      if (data?.bound === true && (nextUserid !== baselineUserid || nextBoundAt !== baselineBoundAt)) {
        clearPollTimer()
        authorized.value = true
        userid.value = nextUserid
        boundAt.value = nextBoundAt
        dialogVisible.value = false
        ElMessage.success('钉钉账号绑定成功')
      } else {
        statusText.value = '仍在等待钉钉授权完成…'
      }
    } catch { /* 下一轮再试 */ }
  }, 2000)
}

async function confirmUnbind() {
  loading.value = true
  try {
    await api.delete('/dingtalk/binding')
    authorized.value = false
    userid.value = ''
    boundAt.value = ''
    confirmingUnbind.value = false
    ElMessage.success('已解绑')
  } catch { /* 拦截器提示 */ } finally {
    loading.value = false
  }
}

function clearPollTimer() {
  if (pollTimer != null) {
    window.clearInterval(pollTimer)
    pollTimer = null
  }
}

onMounted(async () => {
  await loadStatus()
  const bound = route.query.bound
  const bindError = route.query.bindError
  if (bound === '1') ElMessage.success('钉钉账号绑定成功')
  if (typeof bindError === 'string' && bindError !== '') ElMessage.error(bindError === 'expired' ? '绑定链接已失效，请重新发起' : bindError)
})
onUnmounted(clearPollTimer)
</script>

<style scoped>
.dingtalk-bot-panel { max-width: 640px; }

.panel-desc {
  font-size: 13px;
  color: var(--aw-ink-muted);
  line-height: 1.6;
  margin: 0 0 20px;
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
  margin: 0 auto 12px;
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
  transition: background var(--aw-motion-fast) var(--aw-ease-standard);
}

.empty-action-btn.is-primary {
  border-color: transparent;
  background: var(--aw-primary);
  color: var(--aw-on-primary);
}

.empty-action-btn.is-primary:hover { background: var(--aw-primary-focus); }
.empty-action-btn:disabled { opacity: 0.55; cursor: not-allowed; }

/* ── 绑定卡片 ── */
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
  background: var(--panel-amber, #f59e0b);
  opacity: 0.6;
}

.binding-card:hover { border-color: var(--aw-hairline); box-shadow: var(--aw-shadow-card); }
.binding-card:hover::before { opacity: 1; }

.binding-card.is-unbinding {
  border-color: color-mix(in srgb, var(--panel-red) 40%, var(--aw-divider-soft));
}

.binding-card.is-unbinding::before { background: var(--panel-red); }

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

.row-action-btn:hover { background: var(--panel-hover-strong); color: var(--aw-ink); }
.row-action-btn:disabled { opacity: 0.55; cursor: not-allowed; }

.row-action-btn.is-danger:hover {
  background: var(--panel-red-soft);
  color: var(--panel-red);
}

.row-action-btn.is-danger-solid {
  background: var(--panel-red);
  color: #fff;
  font-weight: 500;
}

.row-action-btn.is-danger-solid:hover { filter: brightness(0.94); }

.binding-meta {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 9px;
  padding-top: 8px;
  border-top: 1px solid var(--aw-divider-soft);
  flex-wrap: wrap;
}

.meta-account {
  font-size: 11.5px;
  color: var(--aw-ink-muted);
  word-break: break-all;
  font-family: var(--aw-font-mono, monospace);
}

.meta-time {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--panel-muted-light, var(--aw-ink-muted));
  font-variant-numeric: tabular-nums;
}

.meta-icon { opacity: 0.75; }

/* ── 弹窗内容 ── */
.dialog-content {
  padding: 8px 4px;
  text-align: center;
}

.dialog-title {
  color: var(--aw-ink);
  font-size: 15px;
  font-weight: 600;
  margin: 0 0 8px;
}

.dialog-desc {
  color: var(--aw-ink-muted);
  font-size: 13px;
  line-height: 1.6;
  margin: 0 0 18px;
}

.open-link-btn {
  display: inline-flex;
  align-items: center;
  height: 30px;
  padding: 0 13px;
  border: 1px solid var(--aw-primary);
  border-radius: var(--aw-radius-sm);
  background: transparent;
  color: var(--aw-primary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}

.open-link-btn:disabled { opacity: 0.55; cursor: not-allowed; }

.status-text {
  font-size: 12px;
  color: var(--aw-ink-muted);
  line-height: 1.5;
  margin: 14px 0 0;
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

.dialog-btn-cancel:hover { color: var(--aw-ink); }
</style>

<style>
.dingtalk-bot-dialog .el-dialog__title {
  font-size: 15px;
  font-weight: 600;
}
</style>
