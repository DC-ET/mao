### 前端（桌面 / Web / 安卓）

- **修复执行状态行羽毛在手机上周期性闪白**：羽毛走笔由「每 100ms 切换一张 `background-image`」改为「16 帧横向 sprite 单图 + `background-position` `steps(16)` 动画」，只解码一次、不再逐帧重传纹理，消除安卓 WebView 上瞬时透出页面底色的白闪；走笔节奏、18px 尺寸、减弱动态停第 0 帧均保持不变
