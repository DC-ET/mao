# CLOUD / LOCAL 统一 Shell 环境注入技术方案

- 日期：2026-12-04
- 状态：**已实现**（含一次明确决策反转：LOCAL 从「不做」改为「全量对齐」；撤销 agent-cli「shell 内不注入 token」的安全例外）
- 覆盖端：后端 backend-ts、桌面 / Web 共用前端 desktop、桌面 Electron、终端 CLI（mao-agent）
- 不涉及：管理后台、安卓原生壳、容器镜像构建

## 1. 背景与目标

2026-10-18 的三级环境变量方案（`docs/plan/2026-10/2026-10-18-env-variables-technical-design.md`）§2.2 #1 明确「不做 LOCAL 注入」，理由是「LOCAL 跑在用户自己电脑上，本机 rc 天然生效」。同时 agent-cli 在 `src/local/tools/shell.ts` 留有注释「有意不注入 MAO_TOKEN：shell 命令由模型生成，注入凭据等于把 JWT 交给模型可控的子进程」。

实际后果：同一任务切到 LOCAL 执行后，

- 私有仓 `git clone/push` 没有 `GIT_TOKEN_*`（用户只能自己在终端配凭据）；
- `lark-cli` 没有 `LARKSUITE_CLI_USER_ACCESS_TOKEN`；
- ECP / 公司 SSO 登录态在桌面 shell 里不可用（`ECP_TOKEN` / `COMPANY_SSO_TOKEN` 不存在）；
- 桌面设置页配置的三级环境变量不生效（界面文案也写着「LOCAL 不在此配置」）；
- agent-cli 的 LOCAL shell 连 `MAO_TOKEN` 都没有，`mao` / `mao-agent` 必须另行登录。

本次目标：把「会话 shell 环境」抽成**服务端构建、随帧下发**的一份 bundle，CLOUD 与 LOCAL 共用同一形状与同一取数口径。容器专属项不进入 bundle。

## 2. 决策

| # | 决策 | 取舍 |
|---|------|------|
| D1 | LOCAL 注入面 = CLOUD 注入面去掉容器专属项 | 注入 `MAO_TOKEN`（短效 shell JWT）、`ECP_TOKEN`、`COMPANY_SSO_TOKEN`、`LARKSUITE_CLI_*`、`GIT_TOKEN_*` + `GIT_ASKPASS`、`MAO_BASE_URL`、`MAO_TASK_NAME`、`MAO_SESSION_ID` / `MAO_SESSION_WORKSPACE` 与三级变量。**不注入** `depsEnv`（`NPM_CONFIG_PREFIX` / `PIP_TARGET` / `MAO_DEPS_BIN` 是容器内 POSIX 路径）、虚拟 `HOME`、`runtimeDir` |
| D2 | 下发通道挂在工具 / 终端帧上，不开新 REST | `tool_execute` 帧带 `env`、中继 `open` 帧带 `env`；桌面内嵌终端另设 WS 请求帧 `shell_env_request` / `shell_env_result`。理由：天然 per-dispatch 刷新，不需要额外的订阅/失效广播 |
| D3 | agent-cli 无条件注入，删除旧的安全例外 | 统一由「CLOUD 怎么注入，LOCAL 就怎么注入」决定。旧例外的威胁模型是「模型可控子进程拿到长寿命 access token」；现在注入的是 2 小时短效 shell JWT，且与 CLOUD shell 完全同源，风险面未扩大 |
| D4 | 本机 `HOME` / `PATH` / `process.env` 保留 | 用户本机 rc 与新注入的变量叠加：bundle 只覆盖它自己声明的键，`unset` 只清它显式声明的键 |
| D5 | `askpass` 脚本由服务端下发内容、客户端落盘 | 服务端不提供本地路径；客户端写 `userData/shell-env/askpass-<sessionId>.sh`（桌面）或 `~/.mao/agent-cli/.../shell-env/`（CLI），再把 `GIT_ASKPASS` 指向它 |

## 3. 契约

`shared/contracts/src/shell-env.ts`：

```ts
export interface SessionShellEnv {
  sessionId: number;
  workspace: string | null;
  expiresAt: number;          // MAO_TOKEN 的 exp（epoch ms）
  env: Record<string, string>;
  unset: string[];
  gitAskpassScript: string | null;
}
```

`shared/contracts/src/ws.ts` 增 `WsShellEnvRequestFrame`（`{ type:'shell_env_request', requestId, sessionId }`）与 `WsShellEnvResultData`（`{ requestId, env?, error? }`）。

## 4. 服务端

新增 `backend-ts/src/harness/local/session-shell-env.ts`：`SessionShellEnvBuilder`，取数逻辑与 `SessionEnvelopeBuilder` 同源但**非容器版**：

| 键 | 依赖 | 失败语义 |
|----|------|----------|
| `MAO_TOKEN` | `JwtService.generateShellToken` + `userRepo.findById` | 跳过 + warn（不阻断派发） |
| `ECP_TOKEN` | **只读** `createEcpCredentialsInjector(repo, () => null)` | 无票不 unset（不清掉仍有效的票） |
| `COMPANY_SSO_TOKEN` | `createCompanySsoTokenInjector` | 查到空值才 unset；查询失败两者皆无 |
| `LARKSUITE_CLI_*` | `createLarkUatInjector` | 跳过 |
| `GIT_TOKEN_*` | `gitTokenResolver.resolveForSession`（用户 token ∩ Agent 允许域） | 跳过；有 token 才附 `GIT_TERMINAL_PROMPT=0` 与 `gitAskpassScript` |
| `MAO_BASE_URL` | `SystemSettingService.getSiteBaseUrl` | 跳过 |
| `MAO_TASK_NAME` | 会话标题归一化（`normalizeShellTaskName`，与终端同式） | — |
| `MAO_BROWSER_LIVE_RECORD` | `getBrowserLiveRecordEnabled` | 关闭时 unset；读取失败两者皆无 |
| 三级变量 | `EnvVariableService.resolveForSession` | 最后合并；保留键服务层已双保险过滤 |

ECP 注入器必须是只读实例（`resolveUserHome` 返回 `null`）：LOCAL 链路不得写/清用户 shell 的 AccessOne 布局。

投递点（均在 `create-app.ts` 装配一次 builder）：

1. `LocalToolSessionRegistry.sendToolRequest` → `tool_execute.data.env`；
2. `LocalTerminalRelay.create` → 中继 `open.env`；
3. `StreamingWsHandler.handleShellEnvRequest` → `shell_env_result.data.env`（按发起连接定向回帧）。

三处缺省 / 失败都只省略 `env` 字段：旧客户端与旧后端互相降级，不阻塞工具或终端。

## 5. 客户端

### 5.1 桌面 Electron

- `localShell.cjs`（与 `agent-cli/vendor/localShell.cjs` 字节一致）承载纯逻辑：
  - `mergeSessionShellEnv(baseEnv, bundle, askpassDir)`：spawn 期合并（内嵌终端 / 中继终端）；
  - `applySessionShellEnv(session, protocol, bundle, askpassDir)`：持久 shell 每条命令前 export/unset；
  - `isSessionShellEnvUsable`：会话匹配 + 未过期；
  - `writeAskpassScript`：askpass 落盘。
- `createLocalShellRuntime` 新增 `applyShellEnv` 钩子：返回 false 时退回归档的 `refreshToken`（本机 auth.json 的 `MAO_TOKEN` / `MAO_BASE_URL`），并补 `MAO_SESSION_ID` / `MAO_SESSION_WORKSPACE`。
- `shellEnvBundle.cjs`：按会话缓存，token 绑定失效（`auth-set-tokens` / `auth-clear-tokens` 整表失效）。
- `main.cjs`：`tool-execute` IPC 收 `shellEnv` → 缓存；`terminal:create` 收 `shellEnv` → 合并；`TerminalHost.mergeEnv` 处理中继 `open.env`。
- 渲染层：`useStreamWS` 的 `tool_execute` 透传 `env`；新增 `requestSessionShellEnv(sessionId)`（1.5s 超时，失败返回 null）；`useTerminal.createTerminal` 在 LOCAL 执行端建内嵌终端前拉一次。

### 5.2 agent-cli

- `src/local/tools/shell.ts`：`buildEnv` 保持本机环境；`applyShellEnv` 用 vendor 的 `applySessionShellEnv` 写入 bundle。
- `src/local/executor.ts`：`tool_execute` 帧的 `env` 按 sessionId 缓存，`runShell` 传入 `shellEnv`；`close(sessionId)` 时清除。
- `src/local/terminal-host.ts`：`open.env` 用 vendor 的 `mergeSessionShellEnv` 合并。

## 6. 安全与失效

- `MAO_TOKEN` 是 `type:'shell'` 短效 JWT（`jwt.shellExpiration`，默认 2h），`validateAccessToken` 接受 `access|shell`——它与 access token 同权，非降权（与 CLOUD shell 完全一致，这是「统一」的必然结果）。客户端按 `expiresAt` 弃用。
- bundle 只走既有鉴权 WS / IPC，不落盘、不进日志（`harnessLog('debug')` 只记键数）。
- 登录态变化：桌面 `sessionShellEnvCache.invalidate(token)`；agent-cli 会话关闭即删。
- **站点绑定**：缓存的每条记录同时绑 `token` 与 `scopeKey`（`getServerHostKey()`）。`sessionId` 在各站点独立编号，只按 token 区分不足以覆盖「同一账号连不同站点」，同号会话会命中旧站点的凭据包。因此命中判定里做双重比较，`applyServerConfig` 切换站点时另外整表失效（防御性双保险）。
- 中继终端 `open.env` 同时下发到 mao-agent 与桌面主机，二者都只写本机进程环境。

## 7. 兼容

| 组合 | 行为 |
|------|------|
| 新后端 + 旧桌面 | 旧壳忽略 `tool_execute.env` / `open.env`，也不发 `shell_env_request`：维持本机 auth.json 口径 |
| 旧后端 + 新桌面 | 帧里没有 `env`；`shell_env_request` 无人应答，1.5s 超时后建终端，退回本机环境 |
| 新后端 + 旧 mao-agent | 忽略 `env` 字段，本地 shell 不注入（与 2026-12 之前一致） |

## 8. 验证

- `backend-ts`：`session-shell-env.spec.ts`（逐项凭据 / 失败 / 过期 / 无容器项）、`local-tool-session-registry.spec.ts`（payload 有 env / 缺省 / 构建失败）、`local-terminal-relay.spec.ts`（open 帧带 env / 省略）。
- `desktop`：`electron/shellEnvBundle.test.cjs`（合并 / unset / askpass / 过期 / token 失效 / 容量）。
- `agent-cli`：vendor 字节一致（CI `cmp`），`npm run build && npm test`。
- 手测：同一用户同工作区，CLOUD 与 LOCAL 各跑 `echo ${MAO_TOKEN:+injected}`、`echo ${ECP_TOKEN:+injected}`、私有仓 `git clone`、`echo $<自定义三级变量>`，逐项对齐；桌面内嵌终端重开后仍生效；登出后新会话不再带旧凭据。
