<template>
  <div class="git-url-field" :class="inputClass">
    <el-input
      :model-value="modelValue"
      :placeholder="placeholder"
      :size="size"
      clearable
      @update:model-value="onInput"
    />
    <p v-if="hint" class="git-url-hint" :class="hint.kind" role="status">{{ hint.text }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  SSH_CONVERTED_HINT,
  normalizeGitCloneInput,
  validateHttpsGitUrl,
} from '../../utils/cloud-project'

const props = withDefaults(defineProps<{
  modelValue?: string
  placeholder?: string
  size?: 'large' | 'default' | 'small'
  inputClass?: string
}>(), {
  modelValue: '',
  // 后端 git-url-parser 只收 HTTPS（git@/http:// 报错），placeholder 不再宣称支持 SSH（2026-12-05 P2-11）
  placeholder: 'Git 地址（HTTPS）',
  size: 'small',
  inputClass: '',
})

const emit = defineEmits<{
  'update:modelValue': [url: string]
}>()

const converted = ref(false)
/** 最近一次写回父组件的值。外部改地址（换任务、清空）时撤掉转换说明。 */
const lastEmitted = ref<string | null>(null)

function onInput(value: string) {
  const previous = props.modelValue || ''
  const next = value || ''
  const normalized = normalizeGitCloneInput(next, { acceptShortPath: next.length > previous.length + 1 })
  converted.value = normalized.convertedFromSsh
  lastEmitted.value = normalized.url
  emit('update:modelValue', normalized.url)
}

watch(() => props.modelValue, (url) => {
  if (lastEmitted.value !== null && (url || '') !== lastEmitted.value) {
    converted.value = false
    lastEmitted.value = null
  }
})

const hint = computed(() => {
  if (converted.value) return { kind: 'ok' as const, text: SSH_CONVERTED_HINT }
  const url = props.modelValue || ''
  if (!url.trim()) return null
  const error = validateHttpsGitUrl(url)
  if (!error) return null
  return { kind: 'error' as const, text: error }
})
</script>

<style scoped>
.git-url-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
  min-width: 0;
}

.git-url-field :deep(.el-input) {
  width: 100%;
}

.git-url-hint {
  margin: 0;
  font-size: var(--aw-text-micro);
  line-height: 1.45;
}

.git-url-hint.error {
  color: var(--aw-danger);
}

.git-url-hint.ok {
  color: var(--aw-ink-muted-80);
}
</style>
