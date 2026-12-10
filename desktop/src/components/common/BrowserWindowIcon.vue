<template>
  <!-- 浏览器窗口 + 右上外跳箭头：供文件预览工具条与右键菜单共用（16px 描边风格） -->
  <svg class="browser-window-icon" viewBox="0 0 16 16" aria-hidden="true">
    <path
      d="M9.6 4.6H3.5c-.83 0-1.5.67-1.5 1.5v6.4c0 .83.67 1.5 1.5 1.5h6.4c.83 0 1.5-.67 1.5-1.5V8.4"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
    <path d="M2.4 7.1h8.6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
    <path
      d="M9.9 2.2h3.9v3.9M13.4 2.6 9.4 6.6"
      fill="none"
      stroke="currentColor"
      stroke-width="1.4"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  </svg>
</template>

<style scoped>
.browser-window-icon {
  width: 1em;
  height: 1em;
  display: block;
}
</style>
