# 认证模块（auth）

## 模块职责

用户登录、刷新令牌、登出、查询当前用户与登录能力开关，以及飞书扫码登录相关接口。

## 命令选择

| 场景 | 命令 |
|------|------|
| 密码登录 | `auth login` |
| 管理后台登录（密码开关关闭时仍可用） | `auth admin-login` |
| 刷新 accessToken | `auth refresh` |
| 登出并清缓存 | `auth logout` |
| 当前用户信息 | `auth me` / `auth whoami` |
| 自助修改资料 | `auth update-profile` |
| 自助修改密码 | `auth change-password` |
| 是否启用飞书 | `auth features` |
| 获取飞书二维码信息 | `auth feishu-qrcode` |
| 轮询飞书登录状态 | `auth feishu-status` |
| 用授权码换 token | `auth feishu-callback` |

---

## 命令：mao auth login

### 用途

用户名密码登录，成功后写入 `~/.mao/auth.json`（只存 JWT，不存密码）。管理后台关闭账号密码登录后，本命令失败，提示「账号密码登录已关闭」。

### 参数说明

| 参数 | 必填 | 类型 | 默认值 | 含义 |
|------|------|------|--------|------|
| `--username` | 是 | 字符串 | — | 登录用户名，对应请求体 `username` |
| `--password` | 是 | 字符串 | — | 登录密码，对应请求体 `password` |

### 返回结果

`data` 含 `accessToken`、`refreshToken`、`expiresIn`、`user`（`id/username/displayName/email/avatarUrl`）。

### 示例

```bash
mao auth login --username demo --password 'secret'
```

---

## 命令：mao auth admin-login

### 用途

管理后台登录（`POST /auth/admin/login`）。与 `auth login` 同一套账号密码，但**忽略「账号密码登录」总开关**：后台关闭账号密码登录后仍可用它登录管理端，避免本地管理员被锁在门外。成功后同样写入 `~/.mao/auth.json`。

```bash
mao auth admin-login --username admin --password 'secret'
```

---

## 命令：mao auth update-profile / change-password

### 用途

自助修改当前账号资料 / 本地密码（登录态即可，不要求 `user:write`）。

| 命令 | 参数 | 后端 |
|------|------|------|
| `auth update-profile` | `--display-name` / `--email` / `--avatar-url`（至少一个） | `PUT /users/me/profile` |
| `auth change-password` | `--old-password`、`--new-password`、`--confirm-password`（均必填） | `PUT /users/me/password` |

约束：LDAP / 飞书 / ECP / 公司 SSO 账号的资料由对应平台维护，仅可改头像；本地密码仅本地密码账号可改（第三方账号改密会被拒绝并提示前往对应平台）；新密码 8–64 位且含字母和数字，不能与旧密码相同。

```bash
mao auth update-profile --display-name 新名字 --email me@example.com
mao auth change-password --old-password 'OldPass1' --new-password 'NewPass1' --confirm-password 'NewPass1'
```

---

## 命令：mao auth refresh

### 用途

用 refreshToken 换取新的 accessToken，并更新本地缓存。

### 参数说明

| 参数 | 必填 | 类型 | 默认值 | 含义 |
|------|------|------|--------|------|
| `--refresh-token` | 否 | 字符串 | 环境变量或缓存 | 覆盖默认 refreshToken 来源 |

Token 解析顺序：`--refresh-token` > `MAO_REFRESH_TOKEN` > 缓存文件。

### 示例

```bash
mao auth refresh
```

---

## 命令：mao auth logout

### 用途

调用服务端登出，并删除本地 `auth.json`。即使服务端失败也会尝试清本地缓存。

### 参数说明

无业务参数。需要有效 accessToken（除非仅清本地，但本命令会先请求服务端）。

### 示例

```bash
mao auth logout
```

---

## 命令：mao auth me

### 用途

获取当前登录用户资料。对应 `GET /users/me`。

### 参数说明

无业务参数。需要鉴权。

### 示例

```bash
mao auth me --json
mao auth whoami
```

---

## 命令：mao auth features

### 用途

查询登录能力开关，例如是否启用飞书。无需登录。

### 参数说明

无。

### 返回结果

`data.passwordEnabled`：布尔值。为 `false` 时桌面端账号密码登录已关闭（含 LDAP），管理后台登录页仍保留用户名密码；字段缺失时客户端仍显示用户名密码。

`data.feishuEnabled`：布尔值（Mao 飞书 OAuth 是否可用）。

`data.ecpEnabled`：布尔值；为 `true` 时客户端可增加 ECP 飞书登录（`POST /v1/auth/ecp/feishu/start`），与密码/Mao 飞书/公司 SSO 换票并存；仅 ECP 飞书登录会写入服务端 ECP 票供 CLOUD shell 注入。飞书机器人通道在该开关开启后要求发送者具备有效 ECP 票。

### 示例

```bash
mao auth features
```

---

## 命令：mao auth feishu-qrcode

### 用途

获取飞书扫码登录所需 URL 与 state。无需登录。

### 参数说明

无。

### 返回结果

| 字段 | 含义 |
|------|------|
| `authUrl` | 授权页地址 |
| `qrCodeUrl` | 二维码图片地址 |
| `state` | 轮询用状态码 |
| `expiresIn` | 过期秒数 |
| `pollInterval` | 建议轮询间隔（毫秒或秒，以服务端为准） |

### 示例

```bash
mao auth feishu-qrcode --json
```

---

## 命令：mao auth feishu-status

### 用途

按 `state` 轮询飞书登录结果。若 `status=SUCCESS` 且含 `login`，自动缓存 token。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--state` | 是 | 字符串 | 来自 `feishu-qrcode` 的 `state` |

### 返回结果

`data.status`、`data.message`、可选 `data.login`（结构同 login）。

### 示例

```bash
mao auth feishu-status --state abc123
```

---

## 命令：mao auth feishu-callback

### 用途

用飞书授权码直接换取登录结果并缓存 token。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--code` | 是 | 字符串 | 飞书 OAuth 授权码，对应请求体 `code` |

### 示例

```bash
mao auth feishu-callback --code AUTH_CODE
```

## ECP 飞书登录（与 Mao 飞书 OAuth 是两条链路）

`auth feishu-*` 操作的是 **Mao 飞书 OAuth**（`/auth/feishu/qrcode|status|callback`），登录结果签发 Mao JWT。ECP 飞书登录是另一条链路（用于给 CLOUD shell 注入 ECP 票），端点为：

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/v1/auth/ecp/feishu/start` | 开始 ECP 登录，body `{ target?: 'desktop'\|'admin' }` |
| POST | `/v1/auth/ecp/feishu/callback` | 用 `{ state, code }` 完成登录 |
| GET | `/v1/auth/ecp/feishu/status?state=` | 轮询登录状态 |
| GET | `/v1/auth/ecp/feishu/channel-callback` | 飞书通道回跳 HTML 页（不签发登录凭证） |

ECP 浏览器流程由桌面/管理后台/飞书机器人驱动，mao-cli 不封装（config.md 有配置说明）；脚本需要时直接调 REST。

## 注意事项

- 飞书相关命令依赖服务端开启飞书登录
- 登录成功后后续命令无需再传 `--token`，除非要临时覆盖
