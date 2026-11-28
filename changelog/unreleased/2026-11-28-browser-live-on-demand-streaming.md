### 后端

- **浏览器直播按需推流（观看意图记账 + 零观看丢帧）**：客户端 auth 帧新增 `watchIntent` 能力声明，新帧 `browser_live_watch` 声明观看（属主校验 + 按连接限速 1/s+burst 5）；后端按「用户 × 会话」记账观看连接，零观看（且无未声明能力的旧客户端在场）时帧载荷直接不入队——直播帧下行流量只在有人观看时产生。控制帧（started/stopped/absent/订阅重放）不过门，chip 与直播态永远准确。
- **零观看自动挂起采集（8s 迟滞）**：观看者归零持续 8s 后向 sidecar 下发 `browser_live_suspend`，恢复观看立即恢复采集（首帧秒级）；录制开启视为恒有观众，不受观看状态影响。runner 连接建立时按当前观看态同步一次挂起状态（瞬断重连不断流）；断连/终态自动清账清定时器。
- **sidecar 观看槽与 started 解耦**：观看槽独立于录制槽（双源驱动：CLOUD suspend 帧 / LOCAL POST /watch，幂等）；runner 握手回执新增 `watchGate` 协商（旧后端恒持有观看槽，行为不变）；started 改为首个页面接入即发射（原先随首帧惰性发射，零观看挂起时 chip 永远不亮）。旧 sidecar / 旧 hub 均自动降级为今天的恒采行为。

### 前端（桌面 / Web / 安卓）

- **直播 Tab 挂载即声明观看**：直播 Tab 激活（KeepAlive activated/deactivated 生命周期 + 会话切换跟随）声明/解除观看；WS 断线重连自动重放观看声明，观看端断线由后端清账兜底。安卓后台挂连接不再白耗直播帧流量。

### 桌面 Electron

- **画中画观看接入观看聚合**：直播 Tab 上报与画中画显隐边沿（含关窗）在主进程枢纽按会话聚合（画中画观看会话跟随活跃画面）；翻转分流——CLOUD 转请 renderer 发 WS 声明（迟滞在后端），LOCAL 观看归零迟滞 8s 后 POST /watch 停采、恢复立即。SSE 恒连语义不变（chip 靠它）。
- **sidecar 重启 / 主窗刷新的观看态对账**：SSE 重连或新一场 started 到达时补发观看声明（sidecar 重启新实例默认停采的坑）；聚合观看态随 getState 快照下发，主窗刷新后画中画观看场景自动重放 CLOUD 声明。
