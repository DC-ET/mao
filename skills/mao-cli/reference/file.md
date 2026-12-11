# 文件模块（file）

## 模块职责

附件上传/列表/下载/删除，以及会话工作区与云端项目的常用浏览（列表 / 目录 / 读取 / Git 状态与差异）。完整文件操作面见文末「未 CLI 封装的文件能力」。

所有 `--session-id` 参数支持 `current`：读取平台注入的 `MAO_SESSION_ID`（Mao 会话 shell / 终端自动注入），用于操作当前会话；非 Mao 环境需显式传数字会话 id。

## 命令选择

| 场景 | 命令 |
|------|------|
| 上传附件 | `file upload` |
| 附件列表 | `file list` |
| 删除附件 | `file delete` |
| 下载附件 | `file download` |
| 工作区文件搜索列表 | `file workspace-list` |
| 工作区目录浏览 | `file workspace-directory` |
| 读取工作区文件内容 | `file workspace-read` |
| 工作区 Git 状态 | `file workspace-git-status` |
| 工作区 Git 单文件差异 | `file workspace-git-diff` |
| 云端项目文件列表 | `file project-list` |
| 工作区总览（项目 slug） | `file workspace-overview` |

---

## 命令：mao file upload

### 用途

multipart 上传单个文件，字段名 `file`，可选关联会话。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--file` | 是 | 路径 | 本地文件路径 |
| `--session-id` | 否 | 数字 | 关联会话 → 表单字段 `sessionId` |

### 返回结果

`id`、`originalName`、`fileSize`、`mimeType`、`sessionId`、`url`、`createdAt`。

### 示例

```bash
mao file upload --file ./note.pdf --session-id 12
```

---

## 命令：mao file list

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--session-id` | 否 | 数字 | 按会话过滤 → `sessionId` |

### 示例

```bash
mao file list --session-id 12
```

---

## 命令：mao file delete

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--id` | 是 | 数字 | 文件 ID |

### 示例

```bash
mao file delete --id 8
```

---

## 命令：mao file download

### 用途

下载附件二进制到本地文件。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--id` | 是 | 数字 | 文件 ID |
| `--out` | 是 | 路径 | 本地输出路径 |

### 示例

```bash
mao file download --id 8 --out /tmp/a.pdf
```

---

## 命令：mao file workspace-list

### 用途

在会话工作区内按过滤条件列出文件。会话必须属于当前用户且已配置 workspace。

### 参数说明

| 参数 | 必填 | 类型 | 默认值 | 含义 |
|------|------|------|--------|------|
| `--session-id` | 是 | 数字 | — | 会话 ID |
| `--filter` | 否 | 字符串 | — | 过滤关键字 → `filter` |
| `--limit` | 否 | 整数 | 服务端默认 20 | 返回条数上限 → `limit` |

### 返回结果

`{ "files": [ ... ] }`

### 示例

```bash
mao file workspace-list --session-id 12 --filter '*.ts' --limit 50
```

---

## 命令：mao file workspace-directory

### 用途

列出工作区某目录下的条目。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--session-id` | 是 | 数字 | 会话 ID |
| `--dir` | 否 | 字符串 | 相对工作区的目录，默认根目录 → `dir` |

### 示例

```bash
mao file workspace-directory --session-id 12 --dir src
```

---

## 命令：mao file workspace-read

### 用途

读取工作区文本文件片段。

### 参数说明

| 参数 | 必填 | 类型 | 默认值 | 含义 |
|------|------|------|--------|------|
| `--session-id` | 是 | 数字 | — | 会话 ID |
| `--path` | 是 | 字符串 | — | 相对工作区路径 → `path` |
| `--offset` | 否 | 整数 | 0 | 起始偏移 → `offset` |
| `--limit` | 否 | 整数 | 5000 | 读取长度上限 → `limit` |

### 示例

```bash
mao file workspace-read --session-id 12 --path README.md --offset 0 --limit 2000
```

---

## 命令：mao file project-list

### 用途

列出用户云端项目目录下的文件（不依赖会话）。

### 参数说明

| 参数 | 必填 | 类型 | 默认值 | 含义 |
|------|------|------|--------|------|
| `--project-key` | 是 | 字符串 | — | 项目目录名 → `projectKey` |
| `--filter` | 否 | 字符串 | — | 过滤关键字 |
| `--limit` | 否 | 整数 | 20 | 条数上限 |

### 示例

```bash
mao file project-list --project-key demo --limit 30
```

---

## 命令：mao file workspace-overview

### 用途

列出本人工作区总览（`projects/` 下的项目、会话临时目录、受管机器人通道工作区等），用于获取项目 slug。创建 SCRIPT 信号哨兵时，`--script-path` 需要 `<项目slug>/<子路径>` 或本人 projects 根内绝对路径，可先用本命令拿 slug。

### 参数说明

| 参数 | 必填 | 类型 | 默认值 | 含义 |
|------|------|------|--------|------|
| `--kind` | 否 | 枚举 | — | 只列指定类型：`project` / `temp` / `other` / `channel` |

### 示例

```bash
mao file workspace-overview --kind project
```

---

## 命令：mao file workspace-git-status

### 用途

只读获取会话工作区的 Git 状态汇总，供桌面端文件变更面板/任务检查器同类诊断使用。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--session-id` | 是 | 数字 | 会话 ID |

### 返回结果

常见字段：`isGit`、`repoRoot`、`branch`、`insertions`、`deletions`、`changedFileCount`、`files`。`files` 元素含 `path`、`oldPath`、`changeType`、`insertions`、`deletions`、`binary`、`untracked`。

### 示例

```bash
mao file workspace-git-status --session-id 12 --json
```

---

## 命令：mao file workspace-git-diff

### 用途

只读获取某个工作区相对路径的 Git 差异内容。服务端会做工作区边界校验，并对大文件/二进制做截断或不可预览标记。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--session-id` | 是 | 数字 | 会话 ID |
| `--path` | 是 | 字符串 | Git 仓库内相对路径 |

### 返回结果

`path`、`changeType`、`beforeContent`、`afterContent`、`truncated`、`binary`、`unavailableReason`。

### 示例

```bash
mao file workspace-git-diff --session-id 12 --path src/main.ts --json
```

## 未 CLI 封装的文件能力（REST）

以下端点后端在册且前端在用，CLI 暂不封装（登录态 JWT，会话类需属主）：

| 族 | 端点 | 说明 |
|----|------|------|
| 工作区浏览/下载 | `GET /v1/files/workspace-search`、`workspace-preview`、`workspace-thumbnail`、`workspace-download`、`workspace-download-zip`、`POST workspace-download-multi-zip` | 搜索 / 预览 / 缩略图（160px webp）/ 单文件与打包下载 |
| 工作区写操作（非 Git） | `POST workspace-mkdir`、`workspace-write`、`workspace-rename`、`workspace-move`、`workspace-copy`、`workspace-upload`、`DELETE workspace-delete` | 文件增删改移 |
| 工作区总览 | `GET workspace-overview`、`GET workspace-overview/references`、`POST workspace-overview/refresh`、`DELETE workspace-overview` | 工作区概览文件 |
| 云端项目 | `GET project-directory`、`project-read`、`project-search`、`project-preview`、`project-thumbnail` | 除 `project-list` 外的项目文件能力 |
| owned 族 | `GET owned-directory|owned-read|owned-search|owned-download|owned-preview|owned-thumbnail|owned-download-zip`、`POST owned-download-multi-zip` | 工作区总览文件管理 |
| 附件 | `GET /v1/files/:id/preview`、`POST /v1/files/upload-incoming`、`POST /v1/files/send-download-ticket` | 预览 / 入站上传 / 12 小时下载票据 |
| Git 只读 | `GET workspace-git-repos`、`workspace-git-log`、`workspace-git-commit`、`workspace-git-commit-file-diff`、`workspace-git-branches`、`workspace-git-stashes`、`workspace-git-remotes`、`workspace-git-branch-compare`、`workspace-git-branch-compare-file-diff`、`POST workspace-git-activity` | 仓库 / 提交 / 分支 / stash / remote 诊断 |
| Git 写操作 | `POST workspace-git-refresh|commit|commit-message|pull|push|fetch|switch-branch|stash|discard`、`POST git-commit-message` | **有意不覆盖**（CLI 只做只读诊断） |

`workspace-git-status` / `workspace-git-diff` 还支持可选 `repoPath`（多仓库工作区按指定仓库取状态），CLI 暂未暴露。

## 注意事项

- 工作区相关命令在会话无 workspace 时会失败
- `download` 为二进制写文件，不是 Result JSON
- 工作区 Git 命令是只读诊断，不执行 commit/push/fetch/switch/stash/discard 等写操作
