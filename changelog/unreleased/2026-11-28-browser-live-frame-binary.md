### 后端

- **浏览器直播帧通道二进制化**：CLOUD WS 链路（sidecar→后端→客户端）的直播帧从「JPEG base64 塞 JSON」迁移为「JSON 元数据帧 + WS 二进制帧（12 字节头带 sessionId+seq）」，后端对二进制帧零 parse/零 re-stringify（只读帧头），限速/属主/转发语义不变。带宽省 ~25%，后端每帧约 1MB 的字符串处理消失。新旧四象限全容错，无需协调发布：旧 sidecar / 旧客户端按原 JSON 路径照常工作（能力协商自动降级）。

### 前端（桌面 / Web / 安卓）

- **直播渲染链路直用字节**：WS 二进制帧直取字节绘制（Blob object URL，不再有 base64 大字符串与主线程 JSON.parse），多会话并行直播按帧内 sessionId 精确路由不串台；回放取帧从「arraybuffer→base64→字符串→Blob」简化为「arraybuffer→Blob」。安卓 WebView（最弱端点）主线程 GC 压力显著下降。

### 桌面 Electron

- **直播枢纽帧载荷统一为字节**：LOCAL SSE 的 base64 在主进程解码一次，对渲染进程 / 画中画窗的 IPC 与状态快照只传字节；CLOUD 帧经 renderer 回灌链路同步字节化。画中画隐藏门控等行为不变。本项改了 Electron 主进程，需重打桌面安装包（只发 `desktop/dist` 时旧壳与新版 sidecar/后端四象限兼容、功能不受影响，仅 LOCAL 直播的解码优化与 CLOUD 回灌字节化不生效）。
