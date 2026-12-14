# 凭证机制：ECP → UAT

## 为什么不能照官网文档配

常规玩法是 `lark-cli config init` + `auth login`，两者都用 appId + appSecret
走 OAuth 设备流。**本场景拿不到 appSecret**（由 ECP 持有），所以整条路径都不可用。

可用的是官方为「外部凭证源」留的口子：**环境变量凭证 provider**
（`extension/credential/env`，由 `main.go` 空导入激活）。只要注入
`LARKSUITE_CLI_APP_ID` + `LARKSUITE_CLI_USER_ACCESS_TOKEN`，
lark-cli 就直接用这个 UAT 发请求，**不碰 appSecret、不碰 keychain、不需要登录**。

## 链路

```
Mao CLOUD shell 启动/每条命令前
  └─ 注入 ECP_TOKEN（明文 ECP sessionToken，来自 user_ecp_session 表解密）
       └─ 同时写 AccessOne 布局 $HOME/.config/com.access.accessone/
            profiles.json + profiles/mao/account.json
                 ↓
        lark-cli shim（bin/lark-uat-shim.js，PATH 上的 lark-cli）
          1) 读 ECP_TOKEN；没有则读 AccessOne account.json
          2) 命中本地 UAT 缓存 → 直接用
          3) 未命中 → POST ECP 换 UAT，写缓存（0600，原子替换）
          4) exec 真二进制，带 LARKSUITE_CLI_APP_ID + LARKSUITE_CLI_USER_ACCESS_TOKEN
                 ↓
        lark-cli env provider 接管
          └─ 校验并解析用户身份：GET /open-apis/authen/v1/user_info
                 ↓
        以 user 身份调用飞书 OpenAPI
```

## 依赖的 ECP 接口（已实测联通）

shim 调用 ECP 的 OAuth2 token 端点（与 Mao 后端 `EcpClient#getUserAccessToken` 同源）：

```
POST {ECP_BASE_URL}/public/protocols/oauth2/apps/token
     ?appCode={ECP_APP_CODE}&ecpUserToken=<ECP sessionToken>
200: { access_token, issued_token_type: urn:ecp:token-type:feishu-user-access-token,
       token_type: Bearer, expires_in }
401: { error, error_description }
```

字段做了宽松兼容：`data` 缺失时取根对象；token 依次取
`access_token` / `userAccessToken` / `accessToken` / `token`；有效期取
`expires_in` / `expiresIn`（秒）。ECP 后续若再改契约，只需改
`bin/lark-uat-shim.js` 的 `fetchUat()` 一处。

⚠️ 历史坑：早期版本打的是 `POST /public/lark/user-access-token`，ECP 上并不存在
（返回 404 `No static resource`），会让所有需要凭证的命令直接失败，
报 `ECP 换取 UAT 失败（HTTP 404）`。

## AppID 从哪来

`LARKSUITE_CLI_APP_ID` / `MAO_LARK_APP_ID` 都为空时，shim 从 UAT 的 JWT payload 取
`client_id`，也就是签发该 UAT 的飞书应用 AppID（当前为 `cli_aa873f2264385bcf`），
因此无需额外配置；只有拿到的不是 JWT 时才会报 `APP_ID_MISSING`。

## shim 的环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `LARKSUITE_CLI_APP_ID` / `MAO_LARK_APP_ID` | 无 | **必填**，飞书应用 AppID（UAT 与其绑定） |
| `ECP_BASE_URL` | `https://ecp.acg.team/api/v1` | ECP 基址 |
| `ECP_APP_CODE` | `EK6301` | ECP appCode（Mao 配置默认值） |
| `ECP_TIMEOUT_MS` | `10000` | 换票超时 |
| `LARK_CLI_BIN` | `/usr/local/lib/lark-cli/lark-cli` | 真二进制路径 |
| `LARK_UAT_CACHE_DIR` | `~/.cache/lark-cli-uat` | UAT 缓存目录 |
| `LARK_UAT_REQUIRED` | 未设 | 设 `1` 时无有效 UAT 直接失败（fail-closed） |
| `LARK_UAT_DEBUG` | 未设 | 设 `1` 时 stderr 打印取票来源与到期时间 |

## 已知行为边界（实测确认）

1. **身份被钉为 user**：env 提供 UAT → `SupportedIdentities=SupportsUser` →
   严格模式 `user`。`--as bot` 报 `strict mode is "user", only user-identity commands are available`，
   显式加 flag 也绕不过。**本接入不支持 bot 身份**；需要 bot 只能另配 appSecret 走 TAT。
2. **不会自动刷新**：env provider 的 `ResolveToken` 就是 `os.Getenv` 原样返回，
   没有 refresh 逻辑（keychain 路径才有，且 OAuth 刷新必须带 `client_secret`，
   本场景拿不到）。**所以刷新必须由 shim 承担**——这正是要本地缓存的原因。
3. **本地 scope 预检被跳过**：env token 不带 `Scopes`，`checkScopePrereqs` 遇空值直接放行。
   缺权限不会提前报错，只能等服务端拒绝（`error.type=permission`）。
4. **`auth` / `whoami` 在 env 模式下不可用于诊断**：
   - `auth status` → `credentials are provided externally and do not support interactive management`
   - `whoami` → `available: false`（它查 keychain，看不到 env token）
   判断凭证是否有效请用一次真实 API 调用，或看 shim 的 `LARK_UAT_DEBUG` 输出。
5. **身份校验失败是静默的**：provider 提供 UAT 时会调 `user_info` 校验，
   失败只清空 identity 字段、不打印告警（`SetWarnOut` 在生产路径未接线）。
   症状是后续报错但看不到根因——排查时先怀疑 UAT 无效。
6. **启动多一次 `user_info` 调用**：每次 `lark-cli` 进程启动（未命中缓存时）会有
   一次额外 API 往返，属正常开销。
