# Git 凭证模块（git）

## 模块职责

管理当前用户的 Git 访问凭证（域名 + access token），供 CLOUD 模式按 git URL 克隆等场景使用。

> **注入范围（2026-11-06 起）**：凭据仍按用户存储，但注入给会话时只取「用户凭据域 ∩ 当前 Agent 允许域」
> （Agent 编辑页的「Git 凭据域」白名单）。未配置允许域的 Agent 按系统设置「Git 凭据域策略」处理：
> 宽松=不限制（默认，兼容存量）、严格=不注入。因此同一账号在不同 Agent 下能访问的 Git 服务可能不同。
>
> **系统默认兜底（2026-11-12 起）**：管理员可在管理后台按域名配置系统默认 Token；白名单放行且用户未配置
> 该域时自动注入系统默认（同域用户 Token 优先）。默认 Token 通常为只读，需要写权限仍需自行配置该域凭证。
>
> **Windows 非交互（2026-12-29 起）**：注入 `GIT_ASKPASS` 时一并注入 `GIT_TERMINAL_PROMPT=0`、
> `GCM_INTERACTIVE=never`，并用 `GIT_CONFIG_PARAMETERS` 清空 `credential.helper`，避免 Git for Windows
> 自带的 Git Credential Manager（GUI 助手）抢在 askpass 之前弹登录框。`GCM_INTERACTIVE` 与 `GIT_CONFIG_*`
> 已加入平台保留变量，三层环境变量不可配置。

## 命令选择

| 场景 | 命令 |
|------|------|
| 列表 | `git list` |
| 新建 | `git create` |
| 更新 | `git update` |
| 删除 | `git delete` |
| 我可用的系统默认凭证（脱敏） | `git my-defaults` |
| 管理端查看指定用户凭证 | `git admin-user-list --user-id` |
| 管理端删除用户凭证 | `git admin-user-delete --user-id --id` |
| 全站 Git 域名并集 | `git domains` |
| 系统默认凭证 CRUD | `git default-list` / `default-create` / `default-update` / `default-delete` |

管理端另有按用户查看/删除凭证的接口：`GET /v1/admin/users/:id/git-credentials`（`user:read`）、
`DELETE /v1/admin/users/:id/git-credentials/:credentialId`（`user:write`），供用户详情视图使用。这里的 `accessToken` 与个人列表相同，只回前 4 位和后 4 位。

系统默认凭证（2026-11-12 起）端点：`GET/POST /v1/admin/git-default-credentials`、`PUT/DELETE /v1/admin/git-default-credentials/:id`（`settings:read` / `settings:write`）。管理端列表、创建和更新响应的 `accessToken` 同样只回前后缀；把掩码原样提交给 `default-update` 不会覆盖已存 Token。`GET /v1/admin/git-domains`（`agent:read`，用户凭据域 ∪ 系统默认域）；`GET /v1/user/git-default-credentials`（登录即可，只回域名与备注，不含 Token）。

---

## 命令：mao git list

### 用途

列出已保存的 Git 凭证。返回中的 `accessToken` 只保留前 4 位和后 4 位，形如 `ghp_****oken`；长度不超过 8 或解密失败时仍为 `****`。明文不返回。创建和更新的响应同样只回这段掩码。把列表里的掩码原样提交给 `git update` 不会覆盖已存 Token。

### 参数说明

无。

### 示例

```bash
mao git list --json
```

---

## 命令：mao git create

### 用途

新增一条域名凭证。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--domain` | 是 | 字符串 | Git 主机域名，如 `github.com` → `domain` |
| `--access-token` | 是 | 字符串 | 访问令牌 → `accessToken` |
| `--description` | 否 | 字符串 | 备注 → `description` |

### 示例

```bash
mao git create --domain git.example.com --access-token 'ghp_xxx' --description '工作账号'
```

---

## 命令：mao git update

### 用途

更新已有凭证。至少提供一个字段。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--id` | 是 | 数字 | 凭证 ID |
| `--access-token` | 否 | 字符串 | 新 token |
| `--description` | 否 | 字符串 | 新备注 |

注意：域名创建后不可通过本命令修改。

### 示例

```bash
mao git update --id 2 --access-token 'new_token'
```

---

## 命令：mao git delete

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--id` | 是 | 数字 | 凭证 ID |

### 示例

```bash
mao git delete --id 2
```

---

## 命令：mao git my-defaults / admin-user-list / admin-user-delete / domains / default-*

| 命令 | 后端 | 说明 |
|------|------|------|
| `mao git my-defaults` | `GET /user/git-default-credentials` | 我可用的系统默认凭证（域名 + 备注，无 Token） |
| `mao git admin-user-list --user-id 7` | `GET /admin/users/{id}/git-credentials` | 管理端查看指定用户凭证（`user:read`） |
| `mao git admin-user-delete --user-id 7 --id 2` | `DELETE /admin/users/{id}/git-credentials/{credentialId}` | 管理端删除用户凭证（`user:write`） |
| `mao git domains` | `GET /admin/git-domains` | 全站域名并集（`agent:read`），Agent 表单 Git 白名单候选 |
| `mao git default-list` | `GET /admin/git-default-credentials` | 系统默认凭证列表（`settings:read`） |
| `mao git default-create --domain github.com --access-token <token> [--description]` | `POST /admin/git-default-credentials` | 新建（`settings:write`） |
| `mao git default-update --id 2 [--access-token] [--description]` | `PUT /admin/git-default-credentials/{id}` | 更新（域名不可改） |
| `mao git default-delete --id 2` | `DELETE /admin/git-default-credentials/{id}` | 删除 |

```bash
mao git my-defaults
mao git domains
mao git default-create --domain git.example.com --access-token 'glpat-xxx' --description '只读镜像'
```

## 注意事项

- access token 属于敏感信息，避免写入 shell 历史时可改用环境变量拼命令
- 克隆地址（`workspace-mode=git` 的 `gitCloneUrl`）**不要携带账号或 Token**，服务端会直接拒绝；鉴权统一由该域名的凭证经 `GIT_ASKPASS` 与 `GIT_TOKEN_<域名>` 环境变量完成。服务端只接受 HTTPS。桌面端新建任务粘贴 `git@host:group/repo.git` 或 `ssh://`（端口 22）时会改写成对应的 HTTPS 再提交；`mao session create --git-clone-url` 需要直接传 HTTPS
- 凭证会被写进工作区 `.git/config`、会话日志与对话历史，因此任何位置都不要把 Token 拼进仓库 URL
- CLOUD `workspace-mode=git` 前应确保对应域名凭证已配置，否则私有仓库克隆会失败
