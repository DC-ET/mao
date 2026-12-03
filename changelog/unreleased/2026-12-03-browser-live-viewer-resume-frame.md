### 后端

- **修复浏览器直播打开后一直停在「直播已连接，等待画面…」**：录制槽常驻时采集流一直开着，而 CDP 只在画面变化时出帧——页面静止（Agent 等模型响应或跑命令）时，新打开直播 Tab 的观众永远收不到第一帧；新一场直播的首帧又常在无人观看时被零观看门丢弃（回放里有画面、直播是黑的）。现在观看恢复边沿（观看槽 0→1）对焦点页强制 `stopScreencast` + `startScreencast` 重采一次，立即补一帧当前画面，并清零该页帧节流保证这一帧不被丢掉。

- **采集端（browser-use 技能）**：`createWatchSlot` 增加 `onHold` 边沿回调（仅在观看恢复时触发一次），`syncScreencast` 支持 `forceRestart`，`startScreencast` 参数统一走 `castArgs()`。
