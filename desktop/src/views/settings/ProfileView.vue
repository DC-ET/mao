<template>
  <div class="profile-page">
    <div class="page-header">
      <h1 class="page-title">个人信息</h1>
      <p class="page-desc">管理你的头像与个人资料，头像会展示在顶栏。</p>
    </div>

    <!-- 外观偏好：与个人资料同页，作为「这台设备上只看我自己的展示偏好」的收口 -->
    <div class="profile-card theme-card">
      <div class="theme-row">
        <div>
          <div class="theme-label">主题色</div>
          <div class="theme-hint">跟随系统会随操作系统的浅色 / 深色设置自动切换。</div>
        </div>
        <el-radio-group v-model="themeMode" class="theme-radio-group" @change="handleThemeChange">
          <el-radio-button value="light">浅色</el-radio-button>
          <el-radio-button value="dark">深色</el-radio-button>
          <el-radio-button value="auto">跟随系统</el-radio-button>
        </el-radio-group>
      </div>
      <div class="theme-row">
        <div>
          <div class="theme-label">强调色</div>
          <div class="theme-hint">应用于按钮、链接与选中态，亮暗主题各自适配。</div>
        </div>
        <div class="accent-swatches">
          <button
            v-for="p in ACCENT_PRESETS"
            :key="p.id"
            type="button"
            class="accent-swatch"
            :class="{ active: accent === p.id }"
            :style="{ background: p.swatch }"
            :aria-label="`强调色：${p.label}`"
            :aria-pressed="accent === p.id"
            @click="setAccent(p.id)"
          ></button>
        </div>
      </div>
      <div class="theme-row">
        <div>
          <div class="theme-label">界面字号</div>
          <div class="theme-hint">三档影响界面与正文字号，立即生效。</div>
        </div>
        <el-radio-group v-model="fontScaleMode" class="theme-radio-group" @change="handleFontScaleChange">
          <el-radio-button v-for="opt in FONT_SCALE_OPTIONS" :key="opt.id" :value="opt.id">{{ opt.label }}</el-radio-button>
        </el-radio-group>
      </div>
    </div>

    <div class="profile-card">
      <!-- 头像区 -->
      <div class="avatar-section">
        <el-avatar :size="96" :src="previewUrl || userAvatarUrl || ''" class="profile-avatar">
          <el-icon v-if="!previewUrl && !userAvatarUrl" :size="44"><User /></el-icon>
        </el-avatar>
        <div class="avatar-actions">
          <el-upload
            accept=".jpg,.jpeg,.png,.webp"
            :show-file-list="false"
            :auto-upload="false"
            :on-change="handleFileChange"
          >
            <el-button size="small">更换头像</el-button>
          </el-upload>
          <el-button
            v-if="authStore.user?.avatarUrl && !previewUrl"
            size="small"
            type="danger"
            plain
            @click="markRemoveAvatar"
          >
            移除头像
          </el-button>
        </div>
        <div class="avatar-hint">支持 jpg / png / webp，单文件不超过 5MB</div>
      </div>

      <!-- 资料区 -->
      <el-form :model="form" label-position="top" class="profile-form">
        <el-form-item label="用户名">
          <el-input :model-value="authStore.user?.username || ''" disabled />
        </el-form-item>
        <el-form-item label="登录方式">
          <el-tag :type="authSourceTagType" size="small">{{ authSourceLabel }}</el-tag>
        </el-form-item>
        <el-form-item label="显示名称">
          <el-input
            v-model="form.displayName"
            :disabled="!isLocalUser"
            maxlength="128"
            show-word-limit
            placeholder="请输入显示名称"
          />
        </el-form-item>
        <el-form-item label="邮箱" :error="emailError">
          <el-input v-model="form.email" :disabled="!isLocalUser" :maxlength="128" placeholder="请输入邮箱" @blur="validateEmail" />
          <div class="field-hint">用于接收任务通知邮件。</div>
        </el-form-item>
        <div v-if="!isLocalUser" class="profile-tip">
          LDAP / 飞书账号的显示名称与邮箱由系统维护，仅可修改头像。
        </div>
      </el-form>

      <div class="profile-actions">
        <el-button type="primary" :loading="saving" @click="save">保存</el-button>
        <!-- 自助改密：仅本地密码账号可见（第三方登录账号在对应平台改密） -->
        <el-button v-if="isLocalUser" @click="passwordDialogVisible = true">修改密码</el-button>
      </div>
    </div>

    <ChangePasswordDialog :visible="passwordDialogVisible" @update:visible="passwordDialogVisible = $event" />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import type { UploadFile } from 'element-plus'
import { ElMessage } from 'element-plus'
import { User } from '@element-plus/icons-vue'
import { api } from '../../api'
import { useAuthStore } from '../../stores/auth'
import { resolveAvatarUrl } from '../../utils/avatar'
import { uploadImages } from '../../utils/imageUpload'
import { useTheme, type ThemeMode } from '../../utils/theme'
import { useAppearance, type FontScaleId } from '../../utils/appearance'
import ChangePasswordDialog from './ChangePasswordDialog.vue'

const passwordDialogVisible = ref(false)

const MAX_SIZE = 5 * 1024 * 1024

const authStore = useAuthStore()
const userAvatarUrl = computed(() => resolveAvatarUrl(authStore.user?.avatarUrl))
const { theme, setTheme } = useTheme()
const { accent, setAccent, fontScale, setFontScale, ACCENT_PRESETS, FONT_SCALE_OPTIONS } = useAppearance()

/** 主题模式：与 theme.ts 的单例 ref 同源，写入 localStorage 后立即生效。
 * 顶栏图标也会改同一单例，这里跟着回写，避免人在本页时单选组停在旧档。 */
const themeMode = ref<ThemeMode>(theme.value)

watch(theme, (mode) => {
  themeMode.value = mode
})

function handleThemeChange(value: ThemeMode) {
  setTheme(value)
}

/** 字号档位：与 appearance.ts 的单例 ref 同源，选择即写入 localStorage 并立即生效 */
const fontScaleMode = ref<FontScaleId>(fontScale.value)

function handleFontScaleChange(value: FontScaleId) {
  setFontScale(value)
}

const form = reactive({
  displayName: authStore.user?.displayName ?? '',
  email: authStore.user?.email ?? ''
})

// 与后端 user.service.ts EMAIL_PATTERN 保持一致，保存前先做前端校验
const EMAIL_PATTERN = /^[\w.+-]+@[\w-]+(\.[\w-]+)+$/
const emailError = ref('')

function validateEmail(): boolean {
  const mail = form.email.trim()
  if (mail.length === 0) {
    emailError.value = ''
    return true
  }
  if (!EMAIL_PATTERN.test(mail)) {
    emailError.value = '邮箱格式不正确'
    return false
  }
  emailError.value = ''
  return true
}

const previewUrl = ref('')
const selectedFile = ref<File | null>(null)
const removeAvatarFlag = ref(false)
const saving = ref(false)

const isLocalUser = computed(() => authStore.user?.authSource === 'LOCAL')

const authSourceLabel = computed(() => {
  switch (authStore.user?.authSource) {
    case 'LOCAL':
      return '本地账号'
    case 'FEISHU':
      return '飞书'
    case 'ECP':
      return 'ECP'
    case 'COMPANY_SSO':
      return '公司 SSO'
    case 'LDAP':
      return 'LDAP 目录账号'
    default:
      return '—'
  }
})

const authSourceTagType = computed<'primary' | 'info'>(() =>
  isLocalUser.value ? 'primary' : 'info'
)

function handleFileChange(file: UploadFile) {
  const raw = file.raw
  if (!raw) return
  const isImage =
    /\.(jpe?g|png|webp)$/i.test(raw.name) ||
    ['image/jpeg', 'image/png', 'image/webp'].includes(raw.type)
  if (!isImage) {
    ElMessage.error('仅支持 jpg / png / webp 格式')
    return
  }
  if (raw.size > MAX_SIZE) {
    ElMessage.error('图片不能超过 5MB')
    return
  }
  if (previewUrl.value) {
    URL.revokeObjectURL(previewUrl.value)
  }
  previewUrl.value = URL.createObjectURL(raw)
  selectedFile.value = raw
  removeAvatarFlag.value = false
}

function markRemoveAvatar() {
  removeAvatarFlag.value = true
  if (previewUrl.value) {
    URL.revokeObjectURL(previewUrl.value)
    previewUrl.value = ''
  }
  selectedFile.value = null
}

async function save() {
  if (saving.value) return
  if (isLocalUser.value && !form.displayName.trim()) {
    ElMessage.error('显示名称不能为空')
    return
  }
  if (isLocalUser.value && !validateEmail()) {
    ElMessage.error(emailError.value)
    return
  }
  saving.value = true
  try {
    // 上传新头像（local / OSS 双模式复用现有链路）
    let avatarUrl: string | null | undefined = authStore.user?.avatarUrl ?? null
    if (selectedFile.value) {
      const urls = await uploadImages([selectedFile.value])
      if (urls.length === 0) {
        // 上传失败：清理预览态并提示（uploadImages 内部已提示具体失败原因）
        clearPreview()
        ElMessage.error('头像上传失败，请重试')
        return
      }
      avatarUrl = urls[0]
    } else if (removeAvatarFlag.value) {
      // 传空字符串表示移除头像（null 表示不修改）
      avatarUrl = ''
    }

    await api.put('/users/me/profile', {
      displayName: isLocalUser.value ? form.displayName : undefined,
      email: isLocalUser.value ? form.email : undefined,
      avatarUrl
    })

    // 清理预览态（保存已成功）
    clearPreview()

    // 刷新用户信息失败不影响保存结果，顶栏头像会在下次成功刷新时同步
    try {
      await authStore.fetchUserInfo()
    } catch {
      // 忽略：已保存成功，仅本地缓存未刷新
    }

    ElMessage.success('保存成功')
  } catch {
    // 保存失败：保留预览状态以便用户重试（具体错误已由 API 拦截器提示）
  } finally {
    saving.value = false
  }
}

function clearPreview() {
  if (previewUrl.value) {
    URL.revokeObjectURL(previewUrl.value)
    previewUrl.value = ''
  }
  selectedFile.value = null
  removeAvatarFlag.value = false
}

onBeforeUnmount(() => {
  if (previewUrl.value) {
    URL.revokeObjectURL(previewUrl.value)
  }
})
</script>

<style scoped>
.profile-page {
  max-width: 560px;
}

.page-header {
  margin-bottom: 20px;
}

.page-title {
  margin: 0 0 8px;
  color: var(--aw-ink);
  font-size: 20px;
  font-weight: 600;
}

.page-desc {
  margin: 0;
  color: var(--aw-ink-muted);
  font-size: 13px;
  line-height: 1.5;
}

.profile-card {
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  padding: 24px;
}

.theme-card {
  margin-bottom: 20px;
}

.theme-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

/* 外观卡内多行排布：行间距 */
.theme-row + .theme-row {
  margin-top: 16px;
}

.accent-swatches {
  display: flex;
  align-items: center;
  gap: 8px;
}

.accent-swatch {
  width: 20px;
  height: 20px;
  padding: 0;
  border: 2px solid transparent;
  border-radius: 50%;
  cursor: pointer;
  flex-shrink: 0;
}

.accent-swatch.active {
  border-color: var(--aw-primary);
}

.theme-label {
  font-size: 13px;
  font-weight: 600;
  color: var(--aw-ink);
  margin-bottom: 4px;
}

.theme-hint {
  font-size: 12px;
  color: var(--aw-ink-muted);
}

@media (max-width: 640px) {
  .theme-row {
    flex-direction: column;
    align-items: flex-start;
  }
}

.avatar-section {
  display: flex;
  align-items: center;
  gap: 16px;
  padding-bottom: 20px;
  border-bottom: 1px solid var(--aw-divider-soft);
  margin-bottom: 20px;
}

.profile-avatar {
  flex-shrink: 0;
  background: var(--aw-surface-hover);
  color: var(--aw-ink-muted);
}

.avatar-actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.avatar-hint {
  font-size: 12px;
  color: var(--aw-ink-muted);
}

.profile-form {
  max-width: 360px;
}

.profile-form :deep(.el-form-item__label) {
  font-size: 13px;
  line-height: 20px;
}

.profile-card :deep(.el-tag) {
  font-size: 12px;
}

.profile-tip {
  font-size: 12px;
  color: var(--aw-ink-muted);
  margin-bottom: 16px;
}

.field-hint {
  font-size: 12px;
  color: var(--aw-ink-muted);
  line-height: 1.5;
}

.profile-actions {
  margin-top: 8px;
  border-top: 1px solid var(--aw-divider-soft);
  padding-top: 16px;
}
</style>
