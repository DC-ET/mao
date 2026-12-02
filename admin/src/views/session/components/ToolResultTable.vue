<template>
  <div class="tool-result-table">
    <div class="tool-result-table-toolbar">
      <span class="tool-result-table-hint">{{ props.rows.length - 1 }} 行 × {{ props.rows[0]?.length ?? 0 }} 列</span>
      <button type="button" class="table-copy-btn" title="复制为 CSV" aria-label="复制为 CSV" @click="copyCsv">
        <el-icon :size="14"><CopyDocument /></el-icon>
      </button>
    </div>
    <div class="tool-result-table-body">
      <table>
        <thead><tr><th v-for="(cell, index) in headerCells" :key="index" :title="cell">{{ cell }}</th></tr></thead>
        <tbody>
          <tr v-for="(row, rowIndex) in bodyRows" :key="rowIndex">
            <td v-for="(cell, cellIndex) in row" :key="cellIndex" :title="cell">{{ cell }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { ElMessage } from 'element-plus'
import { CopyDocument } from '@element-plus/icons-vue'
import { copyText } from '../utils/clipboard'
import { toCsv } from '../utils/tool-result-table'

const props = defineProps<{ rows: string[][] }>()
const headerCells = computed<string[]>(() => props.rows[0] ?? [])
const bodyRows = computed<string[][]>(() => props.rows.slice(1))

async function copyCsv() {
  const copied = await copyText(toCsv(props.rows))
  if (copied) ElMessage.success('已复制 CSV')
  else ElMessage.error('复制失败')
}
</script>

<style scoped>
.tool-result-table { display: flex; flex-direction: column; max-height: 280px; margin-bottom: 8px; overflow: hidden; border: 1px solid var(--el-border-color-lighter); border-radius: 4px; background: var(--el-fill-color); }
.tool-result-table-toolbar { display: flex; flex: none; align-items: center; justify-content: space-between; padding: 4px 10px; border-bottom: 1px solid var(--el-border-color-lighter); background: var(--el-fill-color-light); }
.tool-result-table-hint { color: var(--el-text-color-secondary); font-size: 12px; }
.table-copy-btn { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; padding: 0; border: 0; border-radius: 4px; background: transparent; color: var(--el-text-color-secondary); cursor: pointer; }
.table-copy-btn:hover { color: var(--el-text-color-primary); }
.tool-result-table-body { flex: 1; min-height: 0; overflow: auto; }
table { width: max-content; min-width: 100%; border-collapse: separate; border-spacing: 0; font-family: 'SF Mono', Monaco, Consolas, monospace; font-size: 12px; }
th { position: sticky; top: 0; z-index: 1; padding: 7px 12px; border-bottom: 1px solid var(--el-border-color-lighter); background: var(--el-fill-color-light); color: var(--el-text-color-primary); text-align: left; white-space: nowrap; }
td { max-width: 480px; padding: 6px 12px; overflow: hidden; border-bottom: 1px solid var(--el-border-color-lighter); color: var(--el-text-color-regular); text-overflow: ellipsis; white-space: nowrap; }
tbody tr:nth-child(even) td { background: var(--el-fill-color-light); }
tbody tr:hover td { background: var(--el-color-primary-light-9); }
</style>
