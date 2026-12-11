<template>
  <iframe
    class="html-preview-frame"
    :srcdoc="content"
    sandbox="allow-scripts allow-popups"
    referrerpolicy="no-referrer"
    title="HTML 渲染预览"
  ></iframe>
</template>

<script setup lang="ts">
defineProps<{
  content: string
}>()
</script>

<style scoped>
.html-preview-frame {
  display: block;
  width: 100%;
  height: 100%;
  border: 0;
  background: #fff;
}
</style>
