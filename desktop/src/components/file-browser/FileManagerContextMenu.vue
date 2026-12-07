<template>
  <Teleport to="body">
    <div
      v-if="visible"
      ref="menuRef"
      class="file-tree-context-menu mao-context-menu"
      role="menu"
      aria-label="文件操作"
      :style="{ left: adjustedX + 'px', top: adjustedY + 'px' }"
      @click="hide"
    >
      <template v-if="isMulti">
        <template v-if="!writesLocked">
          <div class="context-menu-item danger" role="menuitem" tabindex="-1" @click="$emit('remove')"><el-icon><Delete /></el-icon><span>删除（{{ selectedCount }} 项）</span></div>
          <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('cut')"><el-icon><Scissor /></el-icon><span>剪切</span></div>
          <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('copy')"><el-icon><DocumentCopy /></el-icon><span>复制</span></div>
        </template>
        <div class="context-menu-divider"></div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('download')"><el-icon><Download /></el-icon><span>下载（{{ selectedCount }} 项）</span></div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('copy-absolute')"><el-icon><DocumentCopy /></el-icon><span>复制绝对路径</span></div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('copy-relative')"><el-icon><DocumentCopy /></el-icon><span>复制相对路径</span></div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('add-to-chat')"><el-icon><ChatDotRound /></el-icon><span>添加到聊天</span></div>
      </template>
      <template v-else-if="entry">
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('open')"><el-icon><View /></el-icon><span>打开</span></div>
        <template v-if="!writesLocked && entry.isDirectory">
          <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('create-file')"><el-icon><DocumentAdd /></el-icon><span>新建文件</span></div>
          <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('create-dir')"><el-icon><FolderAdd /></el-icon><span>新建文件夹</span></div>
          <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('upload-here')"><el-icon><Upload /></el-icon><span>上传到此处</span></div>
        </template>
        <template v-if="!writesLocked">
          <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('rename')"><el-icon><EditPen /></el-icon><span>重命名</span></div>
          <div class="context-menu-item danger" role="menuitem" tabindex="-1" @click="$emit('remove')"><el-icon><Delete /></el-icon><span>删除</span></div>
          <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('cut')"><el-icon><Scissor /></el-icon><span>剪切</span></div>
          <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('copy')"><el-icon><DocumentCopy /></el-icon><span>复制</span></div>
          <div v-if="canPaste" class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('paste')"><el-icon><CopyDocument /></el-icon><span>粘贴</span></div>
        </template>
        <div class="context-menu-divider"></div>
        <div v-if="entry.isDirectory" class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('download-zip')"><el-icon><Download /></el-icon><span>下载此目录（zip）</span></div>
        <div v-else class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('download')"><el-icon><Download /></el-icon><span>下载此文件</span></div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('copy-absolute')"><el-icon><DocumentCopy /></el-icon><span>复制绝对路径</span></div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('copy-relative')"><el-icon><DocumentCopy /></el-icon><span>复制相对路径</span></div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('add-to-chat')"><el-icon><ChatDotRound /></el-icon><span>添加到聊天</span></div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('locate')"><el-icon><Position /></el-icon><span>在文件树中显示</span></div>
      </template>
      <template v-else>
        <template v-if="!writesLocked">
          <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('create-file')"><el-icon><DocumentAdd /></el-icon><span>新建文件</span></div>
          <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('create-dir')"><el-icon><FolderAdd /></el-icon><span>新建文件夹</span></div>
          <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('upload-here')"><el-icon><Upload /></el-icon><span>上传到此处</span></div>
          <div v-if="canPaste" class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('paste')"><el-icon><CopyDocument /></el-icon><span>粘贴</span></div>
        </template>
        <div class="context-menu-divider"></div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="$emit('select-all')"><el-icon><Finished /></el-icon><span>全选</span></div>
      </template>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import {
  ChatDotRound, CopyDocument, Delete, DocumentAdd, DocumentCopy, Download, EditPen,
  FolderAdd, Position, Scissor, View,
} from '@element-plus/icons-vue'
import type { FileNode } from '../../types/file-browser'

const props = defineProps<{
  visible: boolean
  x: number
  y: number
  entry: FileNode | null
  selectedCount: number
  canPaste: boolean
  writesLocked?: boolean
}>()

const emit = defineEmits<{
  hide: []
  open: []
  'create-file': []
  'create-dir': []
  'upload-here': []
  rename: []
  remove: []
  cut: []
  copy: []
  paste: []
  download: []
  'download-zip': []
  'copy-absolute': []
  'copy-relative': []
  'add-to-chat': []
  locate: []
  'select-all': []
}>()

const isMulti = computed(() => props.selectedCount > 1)

const menuRef = ref<HTMLDivElement>()
const adjustedX = ref(props.x)
const adjustedY = ref(props.y)

watch(() => [props.visible, props.x, props.y] as const, async ([vis, px, py]) => {
  if (!vis) return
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
 *  避免先冒泡触发菜单下方文件行再关菜单。 */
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
