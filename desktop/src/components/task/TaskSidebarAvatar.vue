<template>
  <span class="avatar" :class="[tone, size === 'sm' ? 'sm' : '', size === 'session' ? 'session-av' : '', running ? 'is-running' : '']">
    <img v-if="imageUrl" class="avatar-photo" :src="imageUrl" alt="" />
    <span v-else-if="!kind && markLines" class="avatar-lines"><span v-for="(line, i) in markLines" :key="i">{{ line }}</span></span>
    <template v-else-if="!kind">{{ mark }}</template>
    <span v-if="showAgentBadge" class="avatar-agent" :class="{ 'is-photo': !!agentImageUrl }" :title="agentTitle || agentMark || ''">
      <img v-if="agentImageUrl" :src="agentImageUrl" alt="" />
      <template v-else>{{ agentMark }}</template>
    </span>
    <span v-else-if="kind && size !== 'session'" class="avatar-kind" :class="[`kind-${kind}`, { 'is-main': !imageUrl }]" :title="kindTitle">
      <img v-if="kind === 'feishu'" class="brand-icon" :src="feishuLogo" alt="" />
      <img v-else-if="kind === 'dingtalk'" class="brand-icon" :src="dingtalkLogo" alt="" />
      <img v-else-if="kind === 'weixin'" class="brand-icon" :src="weixinLogo" alt="" />
      <SharedWorkspaceGlyph v-else-if="kind === 'shared'" />
      <DevicePlatformIcon
        v-else-if="kind === 'macos' || kind === 'windows' || kind === 'linux'"
        :platform="kind"
      />
      <svg v-else viewBox="0 0 24 24" aria-hidden="true">
        <template v-if="kind === 'cloud'">
          <path d="M17.5 19H7a4 4 0 0 1-.5-8A5.5 5.5 0 0 1 17 9.5a3.5 3.5 0 0 1 .5 9.5Z" />
        </template>
        <template v-else-if="kind === 'temp'">
          <!-- 沙漏：临时工作区（时效）专用。白色线性、与折叠区同一体量（宽盖 + 收腰），避免细长单薄 -->
          <path d="M4.5 2.5h15M4.5 21.5h15" />
          <path d="M6.5 2.5v3.2a2.5 2.5 0 0 0 .9 1.9L12 12l-4.1 4.4a2.5 2.5 0 0 0-.9 1.9v3.2" />
          <path d="M17.5 2.5v3.2a2.5 2.5 0 0 1-.9 1.9L12 12l4.1 4.4a2.5 2.5 0 0 1 .9 1.9v3.2" />
        </template>
        <template v-else-if="kind === 'signal'">
          <circle cx="12" cy="12" r="2.5" />
          <path d="M16.2 7.8a6 6 0 0 1 0 8.4M7.8 16.2a6 6 0 0 1 0-8.4" />
        </template>
        <template v-else-if="kind === 'embed'">
          <rect x="3" y="4" width="18" height="13" rx="2" />
          <path d="M8 21h8m-4-4v4" />
        </template>
        <template v-else-if="kind === 'fold'">
          <!-- 双向下箭头：折叠区入口。避开档案盒图形，防与归档（archive）图标混淆 -->
          <path d="m6.5 6.5 5.5 5.5 5.5-5.5" />
          <path d="m6.5 12 5.5 5.5 5.5-5.5" />
        </template>
        <template v-else-if="kind === 'archive'">
          <!-- 档案盒：已归档入口（与任务操作里的归档图标同一图形） -->
          <rect x="3.5" y="4.5" width="17" height="4.5" rx="1" />
          <path d="M5.5 9v8A2.5 2.5 0 0 0 8 19.5h8a2.5 2.5 0 0 0 2.5-2.5V9" />
          <path d="M10 13.5h4" />
        </template>
        <template v-else>
          <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z" />
        </template>
      </svg>
    </span>
    <span v-if="badgeCount > 0" class="avatar-count" :title="`${badgeCount} 条未读`">{{ badgeCount > 99 ? '99+' : badgeCount }}</span>
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { GroupIconKind } from '../../utils/cloud-project'
import { groupKindLabel, avatarMarkLines, type AvatarTone } from './sidebarVisual'
import SharedWorkspaceGlyph from '../common/SharedWorkspaceGlyph.vue'
import DevicePlatformIcon from '../common/DevicePlatformIcon.vue'
import feishuLogo from '../../assets/feishu-logo.svg'
import dingtalkLogo from '../../assets/dingtalk-logo.svg'
import weixinLogo from '../../assets/weixin-logo.png'

const props = defineProps<{
  mark: string
  tone: AvatarTone
  size?: 'md' | 'sm' | 'session'
  kind?: GroupIconKind
  imageUrl?: string
  agentMark?: string
  agentImageUrl?: string
  agentTitle?: string
  unreadCount?: number
  running?: boolean
}>()

const kindTitle = computed(() => (props.kind ? groupKindLabel(props.kind) : ''))
/** 4 字关键词折成两行（每行 2 字）；2 字返回 null，走单行。 */
const markLines = computed(() => (props.kind ? null : avatarMarkLines(props.mark)))
const badgeCount = computed(() => props.unreadCount ?? 0)
const showAgentBadge = computed(() => props.size === 'session' && !!(props.agentImageUrl || props.agentMark))
</script>
