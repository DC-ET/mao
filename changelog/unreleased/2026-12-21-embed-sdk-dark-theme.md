### 前端（桌面 / Web / 安卓）

- **Web Embed SDK 支持暗色模式与主题跟随**：`theme` 新增 `mode: 'light' | 'dark' | 'auto'`（缺省 `auto`，跟随系统 `prefers-color-scheme` 并实时切换），新增实例方法 `setThemeMode(mode)`；浮窗补齐暗色令牌并收编散落硬编码颜色，暗色下主色派生（文字 / 描边 / hover）按暗底对比度重算。**行为变化**：未传 `theme.mode` 的宿主在系统暗色下浮窗会变暗；需固定浅色请显式传 `theme: { mode: 'light' }`。管理后台内置浮窗显式锁定浅色；产物更新为 `mao-chat.js` 与新版版本锁定副本（旧版本归档保留）。
