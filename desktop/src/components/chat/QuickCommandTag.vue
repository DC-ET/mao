<template>
  <el-tooltip
    v-if="content"
    :content="content"
    placement="top"
    :show-after="300"
    :popper-options="{ strategy: 'fixed' }"
    popper-class="quick-command-tag-tip"
  >
    <span class="quick-command-tag" :class="`tag-${type}`">
      <span class="quick-command-tag-name">{{ name }}</span>
    </span>
  </el-tooltip>
  <span v-else class="quick-command-tag" :class="`tag-${type}`">
    <span class="quick-command-tag-name">{{ name }}</span>
  </span>
</template>

<script setup lang="ts">
defineProps<{
  type: 'skill' | 'command'
  name: string
  content?: string
}>()
</script>

<style>
.quick-command-tag-tip {
  max-width: 400px;
  word-break: break-word;
}
</style>

<style scoped>
.quick-command-tag {
  display: inline-flex;
  align-items: center;
  /* 指令 / 技能名过长时不允许撑出气泡，胶囊内省略 */
  max-width: 100%;
  min-width: 0;
  padding: 2px 8px;
  border-radius: 10px;
  font-weight: 500;
  line-height: 1.4;
  vertical-align: baseline;
  white-space: nowrap;
}

.quick-command-tag-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tag-skill {
  background: var(--aw-primary);
  color: white;
}

.tag-command {
  background: #7c3aed;
  color: white;
}

:root[data-theme="dark"] .tag-skill {
  background: #5b9bd5;
  color: white;
}

:root[data-theme="dark"] .tag-command {
  background: #a78bfa;
  color: white;
}
</style>
