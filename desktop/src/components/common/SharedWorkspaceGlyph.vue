<template>
  <!-- 共享工作区默认头像图形：前后双人剪影，后一位半透明退后（24 网格，实心造型）。
       配套磁贴为薄荷绿→青绿渐变、剪影取 currentColor（主头像白色，自定义头像的角标取青绿）。
       父级给 svg 定的线性图标规则（fill:none + stroke）只作用于 svg 自身，
       这里用呈现属性逐个覆盖成实心剪影，9–22px 下比线性图标更清晰。 -->
  <svg class="shared-workspace-glyph" viewBox="0 0 24 24" aria-hidden="true">
    <g fill="currentColor" stroke="none" opacity="0.6">
      <circle cx="16.9" cy="7.1" r="2.7" />
      <path d="M12.6 15.8c0-2.9 1.9-5 4.3-5s4.3 2.1 4.3 5c0 .7-.5 1.1-1.1 1.1h-6.4c-.6 0-1.1-.4-1.1-1.1z" />
    </g>
    <g fill="currentColor" stroke="none">
      <circle cx="9.6" cy="8" r="3.5" />
      <path d="M2.9 18.6c0-3.6 3-6 6.7-6s6.7 2.4 6.7 6c0 .7-.5 1.1-1.1 1.1H4c-.6 0-1.1-.4-1.1-1.1z" />
    </g>
  </svg>
</template>
