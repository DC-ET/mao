# skill-docs — 全局 Skill 文档

## 用途

管理服务端全局技能目录（`skill-docs`）：列表、详情、multipart 上传、删除。会话里的系统技能有三层来源：Agent 表单里的共用技能、角色按 Agent 追加的技能（`role skills` / `role assign-skills`）、当前发言者的个人技能。个人技能对所有 Agent 生效，并且同名时覆盖前两层的正文。`assign` 把同一份技能目录写入指定用户的个人技能，不进入全局库。管理后台同页「个人 Skills」Tab 聚合各用户 `/user-skills`（接口 `/admin/user-skills`，支持可选 `userId` 参数仅返回该用户技能），并提供同样的指定用户上传。

## 命令选择

| 场景 | 命令 |
|------|------|
| 查看全部技能 | `skill-docs list` |
| 查看正文 | `skill-docs get` |
| 从本地目录上传到全局库 | `skill-docs upload` |
| 写入指定用户的个人技能 | `skill-docs assign` |
| 删除全局技能文件夹 | `skill-docs delete` |
| 管理端个人技能清单 | `skill-docs list-user [--user-id]` |
| 指派目标用户下拉 | `skill-docs user-options` |
| 查看指定用户的某个技能 | `skill-docs get-user --user-id --name [--folder]` |
| 删除指定用户的某个技能 | `skill-docs delete-user --user-id --name [--folder]` |
| 技能运行依赖状态 | `skill-docs deps-status` |
| 安装技能运行依赖 | `skill-docs deps-install --skill <技能名>` |

## 命令：skill-docs list

无参数。`GET /skill-docs`

返回数组，项含 `name`、`description`、`folderPath`、`filePath`、`builtin`。`builtin=true` 表示内置技能（随仓库发版出现在系统 Skills，源目录在 git 检出内）；后台上传的系统技能 `builtin=false`。内置技能不能通过上传覆盖、不能删除、不能被 bundle 导入覆盖。

```bash
mao skill-docs list
```

## 命令：skill-docs get

| 参数 | 必填 | 类型 | 含义 | 后端 |
|------|------|------|------|------|
| `--name` | 是 | 字符串 | 技能名称（文件夹名） | 路径 `{name}` |

`GET /skill-docs/{name}`

成功 `data` 含 `name`、`description`、`body`、`folderPath`、`filePath`。

```bash
mao skill-docs get --name bigdata-cli
```

## 命令：skill-docs upload

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--dir` | 是 | 路径 | 本地技能目录或技能根目录 |

`POST /skill-docs/upload`，multipart 字段名 `files`。每个 part 的 filename 为相对路径，例如 `my-skill/SKILL.md`。需 `skill:write` 权限。

目录规则：

1. 若 `--dir` 下直接有 `SKILL.md`：将该目录视为单个技能，技能名=目录名，上传路径形如 `目录名/SKILL.md` 及子文件。
2. 若 `--dir` 为多技能根：递归子目录，相对路径须含 `技能名/...`。

成功：`data` 为已导入技能名字符串数组。任一技能的 `SKILL.md` frontmatter `name` 与内置技能同名 → 整请求 409、一个文件都不写（内置技能随版本发布，不能通过上传覆盖）。

```bash
mao skill-docs upload --dir ./my-skill
mao skill-docs upload --dir ./skills-root
```

## 命令：skill-docs assign

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--dir` | 是 | 路径 | 本地技能目录或技能根目录，规则与 `upload` 相同 |
| `--user-ids` | 是 | 逗号分隔的用户 ID | 写入这些用户的个人技能，例如 `1,2` |

`POST /admin/user-skills/upload`，multipart 字段 `userIds`（逗号分隔）与 `files`。需 `skill:write`。一次最多 100 个用户。用户必须已存在；同名个人技能会被覆盖，替换失败时保留该用户原来的技能。与系统技能同名的技能整个请求被拒绝（409，一名用户都不写入）：技能身份取 `SKILL.md` frontmatter 的 `name`，个人技能会在会话里覆盖同名系统技能，故禁止上传；目录名与系统技能同名但 frontmatter 名不同不受限。不会写入全局技能库，其他用户不受影响。这些用户的所有智能体会自动带上该技能。请求中断或文件数超限时整批不写入。管理后台上传还会跳过 `node_modules`、`.git`、`.svn`、`dist`、`__MACOSX`，并限制最多 500 个文件、单文件 20MB、总量 50MB。

成功 `data`：`skills` 为已导入技能名，`users` 为实际写入的用户（`id`、`username`、`displayName`）。

```bash
mao skill-docs assign --dir ./my-skill --user-ids 12,34
```

## 命令：skill-docs delete

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--name` | 是 | 字符串 | 技能名 |

`DELETE /skill-docs/{name}`，需 `skill:write` 权限。内置技能（`builtin=true`）不能删除 → 409；删除目标不在系统技能目录（`SKILLS_DIR`）内时服务端拒绝（500）且不删除。

```bash
mao skill-docs delete --name my-skill
```

## 命令：skill-docs 管理端个人技能与运行依赖

需要 `skill:read`（查看）/ `skill:write`（删除、安装）：

| 命令 | 后端 | 说明 |
|------|------|------|
| `mao skill-docs list-user [--user-id 7]` | `GET /admin/user-skills` | 不带 userId 返回全部用户技能（含 username/displayName），带 userId 只返回该用户 |
| `mao skill-docs user-options` | `GET /admin/user-skills/options/users` | 指派目标用户下拉（id/username/displayName） |
| `mao skill-docs get-user --user-id 7 --name my-skill [--folder <绝对路径>]` | `GET /admin/user-skills/{userId}/{name}` | 查看指定用户技能详情 |
| `mao skill-docs delete-user --user-id 7 --name my-skill [--folder <绝对路径>]` | `DELETE /admin/user-skills/{userId}/{name}` | 删除指定用户技能 |
| `mao skill-docs deps-status` | `GET /admin/skill-deps/status` | 按技能名聚合的运行依赖状态（含安装进度轮询） |
| `mao skill-docs deps-install --skill browser-use` | `POST /admin/skill-deps/{skill}/install` | 显式安装运行依赖（等同 Skills 页按钮，但**没有**确认框：`lark-cli` 会静默 `npm uninstall -g @larksuite/cli` 让出同名 bin，谨慎使用） |

```bash
mao skill-docs list-user --user-id 7
mao skill-docs get-user --user-id 7 --name my-skill
mao skill-docs deps-status
```

## 成功失败判断

- 上传无文件 / 无合法相对路径 → CLI 或服务端报错
- 系统技能上传与内置技能同名 → 409 整请求拒绝，不写入任何文件
- `assign` 未指定用户、用户 ID 非法、用户不存在、上传中断或文件数超限 → 业务错误；中断和超限不会写入任何用户。多名用户中途失败时，message 会列出已经写成功的用户
- `assign` 或用户技能上传与系统技能同名 → 409 整批拒绝，不写入任何用户
- 删除不存在 → 业务错误 message（如 Skill not found）；删除内置技能 → 409
- 成功：`code===0`

## 注意事项

- 不要上传隐藏文件（`.` 开头）；CLI 会跳过
- 根级单文件（无 `技能名/` 前缀）会被服务端忽略
