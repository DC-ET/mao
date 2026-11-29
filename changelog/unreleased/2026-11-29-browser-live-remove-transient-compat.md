### 后端

- **直播帧下行收敛为纯二进制链路，删除 legacy JSON 组装分支**：所有渲染端（Electron 主窗远程加载 SPA / Web / 安卓 WebView）随 dist 部署同步更新、均无条件声明二进制能力，组装分支无真实消费者。auth 帧 `binaryFrames` 声明字段删除（registry 连接能力表、队列 `frameRouting` 分流一并移除），`browser_frame_meta` 事件改为与二进制帧同目标集合全员下发，相邻入队保序不变。
- **sidecar 删除对旧后端的协商回退**：runner WS `connected` 回执不再被读取，恒走 meta+binary 二进制发送与观看槽模式（连接后不自动持槽，等 `browser_live_suspend` 对齐帧驱动）。回执字段本身保留下发（服务老 sidecar）；画质/帧率 `{quality,fps}` 与 legacy `{level}` 双形态解析也不变（服务老壳 / 老 CLI 人群）。
- **保留的耐久兼容（勿动）**：老 CLI 安装的 sidecar 仍发 runner JSON `browser_frame`——后端 JSON 帧接收与原样转发路径保留；老壳（已装桌面端未重装）依赖的 legacy 画质 IPC 通道、`watchIntent` 缺省恒推保守路径均不受影响。

### 前端（桌面 / Web / 安卓）

- **auth 帧不再声明 `binaryFrames`**：后端已不按该声明分流直播帧；`watchIntent` 声明语义不变（旧壳 watch 通道不全时仍走后端恒推的保守路径）。
