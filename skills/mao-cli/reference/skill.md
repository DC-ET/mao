# 技能模块（skill）

## 模块职责

管理当前用户的个人 Skill（`/user-skills`），以及下载 LOCAL 模式技能同步包（`/skills/sync-package`，二进制 zip）。全局技能目录见 [skill-docs.md](skill-docs.md)。管理后台「Skills 管理 → 个人 Skills」可跨用户查看、删除，以及把技能上传到指定用户（`/admin/user-skills`）。本命令只操作当前用户；发给指定用户用 `mao skill-docs assign`。

## 命令选择

| 场景 | 命令 |
|------|------|
| 列出个人技能 | `skill list` |
| 查看技能详情 | `skill get` |
| 上传技能目录 | `skill upload` |
| 删除技能 | `skill delete` |
| 下载同步包 zip | `skill sync-package` |
| 导出技能 bundle | `skill bundle-get` |
| 导入技能 bundle | `skill bundle-import` |

---

## 命令：mao skill list

### 用途

列出当前用户已上传的个人技能。

### 参数说明

无。需要鉴权。

### 返回结果

元素含 `name`、`description`、`folderPath`。

### 示例

```bash
mao skill list --json
```

---

## 命令：mao skill get

### 用途

按名称获取技能详情（含正文 body）。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--name` | 是 | 字符串 | 技能名称（frontmatter 名；目录名亦可） |
| `--folder` | 否 | 字符串 | 列表行级「路径」（绝对）。同一用户存在多个 frontmatter 同名技能目录时必传，否则返回 409 并列全部候选目录 |

### 示例

```bash
mao skill get --name my-skill
```

---

## 命令：mao skill upload

### 用途

将本地技能目录以 multipart 上传。目录必须包含 `SKILL.md`，且 frontmatter 含 `name`、`description`。

CLI 会把目录内文件打包为字段名 `files`，文件名形如 `目录名/相对路径`（与桌面端上传约定一致）。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--dir` | 是 | 路径 | 本地技能根目录（该目录本身作为技能名） |

### 参数约束

- 目录必须存在且含 `SKILL.md`
- 隐藏文件（以 `.` 开头）不会上传
- 与系统技能（全局技能库）同名的技能会被拒绝（409）：技能身份取 `SKILL.md` frontmatter 的 `name`，个人技能会在会话里覆盖同名系统技能，故禁止上传；目录名与系统技能同名但 frontmatter 名不同不受限
- 其余同名个人技能会被覆盖
- 上传校验（0.0.84 起，桌面端）：最多 500 个文件、单文件 ≤ 20MB、总量 ≤ 50MB；`node_modules` / `.git` / `dist` 等目录会被跳过并提示

### 返回结果

`data` 为成功导入的技能名字符串数组。

### 示例

```bash
mao skill upload --dir ./my-skill
```

---

## 命令：mao skill delete

### 用途

删除个人技能目录。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--name` | 是 | 字符串 | 技能名称（frontmatter 名；目录名亦可） |
| `--folder` | 否 | 字符串 | 列表行级「路径」（绝对）。同一用户存在多个 frontmatter 同名技能目录时必传，否则返回 409 并列全部候选目录，点名不到具体目录 |

### 示例

```bash
mao skill delete --name my-skill
```

---

## 命令：mao skill sync-package

### 用途

按会话下载该会话 Agent 对应的技能同步 zip（LOCAL 桌面端同步用）。**响应是二进制 zip，不是 Result JSON。**

### 参数说明

| 参数 | 必填 | 类型 | 默认值 | 含义 |
|------|------|------|--------|------|
| `--session-id` | 是 | 数字 | — | 会话 ID → 查询参数 `sessionId` |
| `--out` | 否 | 路径 | `skills-sync-{sessionId}.zip` | 本地保存路径 |

### 返回结果与状态判断

- 成功：文件写出；默认打印「已保存 N 字节到路径」
- `--json` 时输出 `{ path, bytes, contentType }`
- HTTP 失败：非零退出

### 示例

```bash
mao skill sync-package --session-id 12 --out /tmp/skills.zip
```

## 命令：mao skill bundle-get / bundle-import

mao-skill-bundle v1 导出/导入（资产分发闭环）。

| 命令 | 参数 | 后端 |
|------|------|------|
| `skill bundle-get` | `--name`（必填）、`--owner <用户id>`（可选，缺省=系统技能）、`--out <路径>`（可选，落盘 JSON） | `GET /skill-bundles/{name}`（无 owner 导出系统技能需 `skill:read`；导出本人技能登录即可） |
| `skill bundle-import` | `--bundle-file <路径>` 或 `--bundle-json '<JSON>'`（二选一）、`--confirm true\|false`（缺省 false=只预览） | `POST /skill-bundle/import`（需 `skill:write`，两段式写入系统技能目录） |

```bash
mao skill bundle-get --name bigdata-cli --out /tmp/bigdata.bundle.json
mao skill bundle-import --bundle-file /tmp/bigdata.bundle.json --confirm true
```

## 注意事项

- 同步包依赖会话存在且 Agent 有效
- 本模块不管理系统级 Skill 文档库的管理端上传
