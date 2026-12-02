<template>
  <div class="admin-markdown" @click="onClick">
    <div ref="root" v-html="html" />
    <el-image-viewer
      v-if="previewUrl"
      :url-list="[previewUrl]"
      teleported
      hide-on-click-modal
      @close="previewUrl = ''"
    />
  </div>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { api } from '../../../api'
import { renderMarkdown } from '../composables/useMarkdown'

const props = withDefaults(defineProps<{
  content: string
  sessionId?: string | number
}>(), {
  sessionId: '',
})

const root = ref<HTMLElement | null>(null)
const html = ref('')
const previewUrl = ref('')
const objectUrls = new Set<string>()
let renderGen = 0
let mermaidId = 0
let mermaidReady: Promise<typeof import('mermaid')['default']> | null = null

function loadMermaid() {
  mermaidReady ??= import('mermaid').then(module => module.default)
  return mermaidReady
}

async function renderDiagrams(gen: number): Promise<void> {
  const host = root.value
  if (!host) return
  const blocks = Array.from(host.querySelectorAll<HTMLPreElement>('pre:has(code.language-mermaid)'))
  if (blocks.length === 0) return
  const mermaid = await loadMermaid()
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme: document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'default',
  })
  for (const pre of blocks) {
    if (gen !== renderGen || !pre.isConnected) continue
    const code = pre.querySelector('code.language-mermaid')
    const source = code?.textContent?.trim() ?? ''
    if (!source || source.length > 100_000) continue
    const container = document.createElement('div')
    container.className = 'mermaid-diagram'
    pre.replaceWith(container)
    try {
      const { svg } = await mermaid.render(`admin-mermaid-${++mermaidId}`, source)
      if (gen === renderGen && container.isConnected) container.innerHTML = svg
    } catch {
      // 渲染失败保留可复制的源代码块，避免管理端出现空白图表。
      if (container.isConnected) container.replaceWith(pre)
    }
  }
}

function isRelativeImage(src: string): boolean {
  return src !== ''
    && !/^(?:https?:|data:|blob:|mailto:|tel:|#|\/)/i.test(src)
    && !src.startsWith('//')
}

async function decorateImages(gen: number): Promise<void> {
  const host = root.value
  const sessionId = props.sessionId
  if (!host || sessionId === '') return
  const images = Array.from(host.querySelectorAll<HTMLImageElement>('img'))
    .filter(image => isRelativeImage(image.getAttribute('src') ?? ''))
    .slice(0, 20)
  await Promise.all(images.map(async image => {
    const src = image.getAttribute('src') ?? ''
    try {
      const response = await api.get(`/admin/sessions/${sessionId}/files/read`, {
        params: { path: src.replace(/^\.\//, '') },
        responseType: 'blob',
        skipErrorToast: true,
      })
      if (gen !== renderGen || !image.isConnected) return
      const blob = (response as { data?: Blob }).data
      if (!(blob instanceof Blob) || !blob.type.startsWith('image/')) return
      const url = URL.createObjectURL(blob)
      objectUrls.add(url)
      image.src = url
    } catch {
      // 非工作区图片或 LOCAL 会话保留原路径，由浏览器给出默认破图状态。
    }
  }))
}

function onClick(event: MouseEvent): void {
  const target = event.target
  if (!(target instanceof Element)) return
  const image = target.closest('img')
  if (!(image instanceof HTMLImageElement)) return
  previewUrl.value = image.currentSrc || image.src
}

watch(
  () => [props.content, props.sessionId] as const,
  async ([content]) => {
    const gen = ++renderGen
    html.value = renderMarkdown(content)
    await nextTick()
    if (gen !== renderGen) return
    await Promise.all([renderDiagrams(gen), decorateImages(gen)])
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  renderGen += 1
  for (const url of objectUrls) URL.revokeObjectURL(url)
  objectUrls.clear()
})
</script>

<style scoped>
.admin-markdown {
  min-width: 0;
}

.mermaid-diagram {
  margin: 8px 0;
  padding: 12px;
  overflow-x: auto;
  text-align: center;
  background: var(--el-fill-color-light);
  border-radius: 6px;
}

.mermaid-diagram :deep(svg) {
  max-width: 100%;
  height: auto;
}
</style>
