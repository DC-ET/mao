<template>
  <!-- 向左回勾箭头：撤销未提交改动。不用圆环箭头，避免和刷新按钮看混。 -->
  <svg
    class="git-discard-icon"
    viewBox="0 0 24 24"
    fill="none"
    aria-hidden="true"
    focusable="false"
  >
    <path
      d="M9 14 4 9l5-5"
      stroke="currentColor"
      stroke-width="2.2"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
    <path
      d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5 5.5 5.5 0 0 1-5.5 5.5H11"
      stroke="currentColor"
      stroke-width="2.2"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
</template>

<style scoped>
.git-discard-icon {
  width: 1em;
  height: 1em;
  display: block;
}
</style>
