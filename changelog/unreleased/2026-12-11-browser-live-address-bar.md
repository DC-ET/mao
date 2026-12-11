### 前端（桌面 / Web / 安卓）

- **浏览器直播 Tab 地址栏改为居中 omnibox**：原放在左上角的纯文本页面地址，升级为类似真实浏览器的居中地址栏——简化展示 URL（去协议、保留 host+路径+查询，超长省略、悬停看完整地址），并内置「复制地址」与「刷新页面」两个按钮。复制为纯 renderer 能力（`navigator.clipboard` + `execCommand` 兜底，成功 / 失败轻提示）；刷新经既有协作输入通道发无参数 `reload`，采集端翻译为 CDP `Page.reload`（合成 F5 / Ctrl+R 经 `Input.dispatchKeyEvent` 只进页面渲染器，触发不了浏览器进程级刷新命令）。刷新按钮仅在直播中且采集端支持协作控制时可用；PiP 小窗与回放模式仍用原标题布局。Electron 主进程 / preload 零改动（input events 整体透传、不解析事件类型），桌面端随 renderer（`desktop/dist` / OTA）更新即可、无需重打安装包；LOCAL 刷新需 browser-use 技能脚本随 skills 同步到新会话，旧采集端 / 旧后端不识别 `reload` 时刷新静默无效，不影响观看与鼠标键盘协作。

### 后端

- **浏览器直播输入通道新增 `reload` 导航事件**：`browser_live_input` 的 events 联合增加无参数 `{ type: 'reload' }`，后端在事件校验白名单显式放行（无坐标 / 按键 / 文本载荷，无新增注入面），属主校验、按会话限速、targetId 路由与 runner 转发全部复用既有输入链路；采集端 sidecar 收到后路由到目标页执行 CDP `Page.reload`（普通刷新，`ignoreCache: false`）。旧后端在 default 分支整批丢弃、旧 sidecar 校验拒绝未知事件，均静默不报错、不断连。无新增端口、无 Nginx / 反向代理改动。
