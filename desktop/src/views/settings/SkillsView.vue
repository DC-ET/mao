<template>
  <div class="skills-page">
    <header class="page-header">
      <div class="header-copy">
        <h1 class="page-title">Skills 技能</h1>
        <p class="page-desc">
          上传个人技能后，会在所有智能体中自动生效。系统技能随版本更新，此处只读，增删在管理后台。
        </p>
      </div>
    </header>
    <SkillManager />
  </div>
</template>

<script setup lang="ts">
import SkillManager from '../../components/skill/SkillManager.vue'
</script>

<style scoped>
.skills-page {
  max-width: 820px;
  padding-bottom: 32px;
}

.page-header {
  margin-bottom: 20px;
}

.header-copy {
  min-width: 0;
}

.page-title {
  font-size: 20px;
  font-weight: 600;
  color: var(--aw-ink);
  margin: 0 0 6px;
  line-height: 1.3;
}

.page-desc {
  font-size: 13px;
  color: var(--aw-ink-muted);
  margin: 0;
  line-height: 1.6;
  max-width: 580px;
}
</style>
