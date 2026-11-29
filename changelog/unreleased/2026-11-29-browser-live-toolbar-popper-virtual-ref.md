### 前端（桌面 / Web / 安卓）

- **修复浏览器直播工具条「显示设置」「停止浏览器」点击无反应**：弹层（el-popover / el-popconfirm）的 `#reference` 里嵌套 el-tooltip 时，Element Plus 解析不到真实触发元素，点击监听绑不上，弹层永远打不开而悬停提示照常弹出（桌面端同样受影响）。改为 tooltip 包普通按钮 + 弹层 `virtual-triggering` 挂到按钮 ref 上，并补齐弹层开启期间禁用 tooltip、工具条卸载时重置开关状态。
