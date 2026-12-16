<template>
  <!-- 子代理图标：顶部信号天线 + 圆润胶囊面罩 + 灵动双眼（16px 双层风格，14–15px 清晰锐利） -->
  <svg class="subagent-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <!-- 顶部委派信号天线 -->
    <circle cx="8" cy="2.35" r="1.15" fill="currentColor" />
    <path
      d="M8 3.35V5"
      stroke="currentColor"
      stroke-width="1.45"
      stroke-linecap="round"
    />
    <!-- 圆润超椭圆 AI 面罩（微填充提升小尺寸立体感） -->
    <rect
      x="2.25"
      y="5"
      width="11.5"
      height="8.75"
      rx="3.4"
      fill="currentColor"
      fill-opacity="0.14"
      stroke="currentColor"
      stroke-width="1.5"
    />
    <!-- 灵动胶囊双眼 -->
    <path
      d="M5.9 8.25v2.2M10.1 8.25v2.2"
      stroke="currentColor"
      stroke-width="1.65"
      stroke-linecap="round"
    />
  </svg>
</template>

<style scoped>
.subagent-icon {
  width: 1em;
  height: 1em;
  display: block;
}
</style>
