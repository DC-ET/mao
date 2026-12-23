### 前端（桌面 / Web / 安卓）

- **技能同步网络失败不再只显示 `fetch failed`**：桌面端下载技能包失败时，把 undici 的 `error.cause` 错误码转成可读原因并带出目标地址（如「与服务器的连接被重置（ECONNRESET），目标 https://…」），失败阶段按实际所处步骤归为 download / extract。

### 终端 CLI（mao-agent）

- **技能同步网络失败给出可读原因**：mao-agent 下载技能包失败时同样把 `fetch failed` 的 cause 错误码转成可读原因与目标地址，不再把裸 `fetch failed` 上报为会话失败原因。
