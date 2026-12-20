<template>
  <div class="list-search" role="search">
    <span class="list-search-icon" aria-hidden="true">
      <el-icon :size="13" :class="{ 'is-loading': loading }">
        <Loading v-if="loading" />
        <Search v-else />
      </el-icon>
    </span>
    <input
      ref="inputEl"
      class="list-search-input"
      type="text"
      v-model="draft"
      :placeholder="placeholder"
      :aria-label="placeholder"
      maxlength="100"
      autocomplete="off"
      spellcheck="false"
      @input="onInput"
      @compositionstart="composing = true"
      @compositionend="onCompositionEnd"
      @keydown.enter="onEnter"
      @keydown.esc="onEsc"
    />
    <button
      v-if="modelValue"
      class="list-search-clear"
      type="button"
      title="清空搜索"
      aria-label="清空搜索"
      @click="onClear"
    >
      <el-icon :size="12"><Close /></el-icon>
    </button>
  </div>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { Close, Loading, Search } from '@element-plus/icons-vue'

/**
 * 任务列表的搜索框（技术方案 2026-12-20 §5.6）：聚焦第一层与标准模式第二层头部各一个。
 * 输入法组合期间不上报（否则拼音字母会被当成关键词发请求），组合结束才当成一次输入。
 *
 * 绑定必须走 v-model（vModelText 指令）：请求在途时 loading 翻转会让组件重渲染，
 * 指令 beforeUpdate 带 el.composing 守卫，不会把正在合成的 DOM 值回写成 props 旧值；
 * 裸 :value 没有 this 守卫，拼音缓冲会被打断（评审实证：合成中 DOM 被回写成上次提交词）。
 */
const props = defineProps<{
  modelValue: string
  placeholder: string
  loading?: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
  /** 回车：跳过防抖立即搜索 */
  submit: []
  clear: []
  /** 原样抛出 Esc，由面板决定是清空关键词还是继续向上回退 */
  escape: [event: KeyboardEvent]
}>()

/** v-model 的本地镜像；外部改写（清空 / 关键词被别处重置）经 watch 回写。 */
const draft = ref(props.modelValue)
watch(() => props.modelValue, (value) => {
  draft.value = value
})

const composing = ref(false)
const inputEl = ref<HTMLInputElement | null>(null)

function onInput(e: Event) {
  if (composing.value) return
  emit('update:modelValue', (e.target as HTMLInputElement).value)
}

function onCompositionEnd(e: CompositionEvent) {
  composing.value = false
  onInput(e)
}

function onEnter(e: KeyboardEvent) {
  // 输入法里按回车是「上屏候选词」，不是搜索
  if (composing.value || e.isComposing || e.keyCode === 229) return
  e.preventDefault()
  emit('submit')
}

function onEsc(e: KeyboardEvent) {
  // 输入法组合期按 Esc 是取消本次候选词，不清关键词、不回退
  if (composing.value || e.isComposing) return
  emit('escape', e)
}

function onClear() {
  emit('clear')
  // 清空按钮点击后焦点落在按钮上：回到输入框，方便继续搜下一个词
  void nextTick(() => inputEl.value?.focus())
}
</script>
