<template>
  <Teleport to="body">
    <div
      v-if="visible"
      ref="menuRef"
      class="file-tree-context-menu mao-context-menu"
      role="menu"
      aria-label="文件树操作"
      :style="{ left: adjustedX + 'px', top: adjustedY + 'px' }"
      @click="hide"
    >
      <template v-if="canWrite && showNodeItems">
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('create-file')"><span>新建文件</span></div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('create-dir')"><span>新建文件夹</span></div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('rename')"><span>重命名</span></div>
        <div class="context-menu-item danger" role="menuitem" tabindex="-1" @click="$emit('remove')"><span>删除</span></div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('cut')"><span>剪切</span></div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('copy')"><span>复制</span></div>
        <div v-if="canPaste" class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('paste')"><span>粘贴</span></div>
        <div v-if="isDirectory" class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('upload')"><span>上传到此处</span></div>
        <div class="context-menu-divider"></div>
      </template>
      <template v-else-if="canWrite">
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('create-file')"><span>新建文件</span></div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('create-dir')"><span>新建文件夹</span></div>
        <div v-if="canPaste" class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('paste')"><span>粘贴</span></div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('upload')"><span>上传到此处</span></div>
      </template>
      <div v-if="showNodeItems && showCopyAbsolute" class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('copy-absolute')">
        <el-icon><DocumentCopy /></el-icon>
        <span>复制绝对路径</span>
      </div>
      <div v-if="showNodeItems" class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('copy-relative')">
        <el-icon><DocumentCopy /></el-icon>
        <span>复制相对路径</span>
      </div>
      <div v-if="showOpenInBrowser || showOpenInFinder" class="context-menu-divider"></div>
      <div v-if="showOpenInBrowser" class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('open-in-browser')">
        <el-icon><BrowserWindowIcon /></el-icon>
        <span>在浏览器中打开</span>
      </div>
      <div v-if="showOpenInFinder" class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('open-in-finder')">
        <el-icon><FolderOpened /></el-icon>
        <span>在 Finder 中打开</span>
      </div>
      <div v-if="showNodeItems" class="context-menu-divider"></div>
      <div v-if="showNodeItems" class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('add-to-chat')">
        <el-icon><ChatDotRound /></el-icon>
        <span>添加到聊天</span>
      </div>
      <div v-if="showNodeItems && showDownloadActions" class="context-menu-divider"></div>
      <div v-if="showNodeItems && showDownloadActions && !isDirectory" class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('download-file')">
        <el-icon><Download /></el-icon>
        <span>下载此文件</span>
      </div>
      <div v-else-if="showNodeItems && showDownloadActions && isDirectory" class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('download-directory')">
        <el-icon><Download /></el-icon>
        <span>下载此目录</span>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, ref, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { DocumentCopy, FolderOpened, ChatDotRound, Download } from '@element-plus/icons-vue'
import BrowserWindowIcon from '../common/BrowserWindowIcon.vue'

const props = defineProps<{
  visible: boolean
  x: number
  y: number
  showLocalActions?: boolean
  showDownloadActions?: boolean
  showCopyAbsolute?: boolean
  isDirectory?: boolean
  showOpenInFinder?: boolean
  /** 在浏览器中打开（仅 LOCAL Electron 的 HTML 文件）：与「在 Finder 中打开」同一分区展示 */
  showOpenInBrowser?: boolean
  canWrite?: boolean
  canPaste?: boolean
  hasNode?: boolean
}>()

const emit = defineEmits<{
  'copy-absolute': []
  'copy-relative': []
  'open-in-finder': []
  'open-in-browser': []
  'add-to-chat': []
  'download-file': []
  'download-directory': []
  'create-file': []
  'create-dir': []
  rename: []
  remove: []
  cut: []
  copy: []
  paste: []
  upload: []
  hide: []
}>()

const showNodeItems = computed(() => props.hasNode !== false)

const menuRef = ref<HTMLDivElement>()
const adjustedX = ref(props.x)
const adjustedY = ref(props.y)

watch(() => [props.visible, props.x, props.y] as const, async ([vis, px, py]) => {
  if (!vis) return
  // Reset to raw position first so the menu renders at original spot
  adjustedX.value = px
  adjustedY.value = py
  await nextTick()
  const el = menuRef.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  const margin = 4
  let nx = px
  let ny = py
  if (px + rect.width > window.innerWidth - margin) {
    nx = Math.max(margin, window.innerWidth - rect.width - margin)
  }
  if (py + rect.height > window.innerHeight - margin) {
    ny = Math.max(margin, window.innerHeight - rect.height - margin)
  }
  adjustedX.value = nx
  adjustedY.value = ny
})

function hide() {
  emit('hide')
}

/** 点击菜单外关闭右键菜单。首击只关菜单不穿透（原生菜单语义）：capture 吞掉该 click，
 *  避免先冒泡触发菜单下方文件树节点再关菜单。 */
function onGlobalClick(e: MouseEvent) {
  if (!props.visible) return
  const target = e.target instanceof Element ? e.target : null
  if (target && target.closest('.file-tree-context-menu')) return
  e.preventDefault()
  e.stopPropagation()
  hide()
}

function onGlobalKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && props.visible) hide()
}

onMounted(() => {
  document.addEventListener('click', onGlobalClick, true)
  document.addEventListener('keydown', onGlobalKeydown)
})
onUnmounted(() => {
  document.removeEventListener('click', onGlobalClick, true)
  document.removeEventListener('keydown', onGlobalKeydown)
})
</script>
