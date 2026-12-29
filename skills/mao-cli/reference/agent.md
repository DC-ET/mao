# Agent 模块（agent）

## 模块职责

管理用户可见的 Agent：列表、详情、创建、更新、删除，以及 Agent 经验（experience）独立 CRUD。Agent 可另配推荐问题（suggestedQuestions，Embed SDK 空白态展示，最多 5 条），随创建/更新全量同步，无独立子命令。

`agent create/update` 暂不支持 `featuredTools`（特色工具：`image_generation` / `text_to_speech`），也不支持 `imageModelId` / `audioModelId`（特色工具模型绑定，2026-11-27）：CLI 新建的 Agent 默认不启用任何特色工具、不绑定模型（跟随该类型默认模型），更新时也不会改动已有配置；需要开启特色工具或指定图片 / 语音模型请在管理后台「Agent → 编辑 → 特色工具」操作。

## Agent 头像（REST / 管理后台）

- `POST /api/v1/agents/avatar`：需登录及 `agent:write`，以 multipart 字段 `file` 上传 PNG / JPEG / WebP，最大 2 MiB。服务端校验内容并转为 PNG，返回 `data: { avatarUrl: "/uploads/{用户id}/<uuid>.png" }`（2026-11-24 起新上传带用户 id 段；存量 `/uploads/<uuid>.png` 仍合法，客户端按 `/uploads/` 相对路径解析即可）。
- 创建 / 更新 Agent 的 JSON 支持 `avatarUrl`，使用上传返回的路径；更新省略字段保留原头像，传 `null` 清空。上传本身不修改 Agent，随后保存才生效。
- 列表和详情的 `avatarUrl` 为头像路径或 `null`，供客户端、后台及 SDK 共用；跨域调用方以 Mao 服务端 origin 解析 `/uploads/` 路径。
- 头像为公开展示资源，不要上传敏感内容。CLI 暂无专用头像上传/设置参数，使用管理后台或 REST。

## 角色定义与运行时注入

管理后台 / CLI 的 `systemPrompt`（角色定义）只写身份、业务目标、文风和领域禁忌。通道规则由引擎按会话注入，不要复制进每个 Agent：

- **嵌入网页浮窗**（会话持有 `page_*`）：页面上下文协议、可见范围、page 工具纪律、截图展示、安全边界、窄浮窗交互；不注入编程工作区 / `AGENTS.md`。
- **桌面 / CLI 编程会话**：工作目录、文件与 shell 用法、上传文件、`AGENTS.md`（会话级冻结：会话内编辑只对新会话 / 压缩后生效，见 [docs/guides/workspace-rules-snapshot.md](../../../docs/guides/workspace-rules-snapshot.md)）。
- **微信**：另有媒体发送说明与默认经验。
- **能力插件**：有对应工具才追加（待办、子代理、技能目录等）。

已写过页面上下文或「不要 glob 当前页」的旧提示词可删掉重复段，避免与系统注入叠床架屋。经验仍走「最佳实践」表。

## 团队经验库（experience-library，0.0.342 起）

与「最佳实践经验」（短条目、全量注入提示词）互补的**长经验渐进式发现**机制，按 Agent 一库（`agent.experienceLibraryEnabled`，V169 默认启用）：

- 存放于 `<MAO_SHARE_DIR>/agent-experience/<agentId>/`（share 已按 Agent 隔离，容器内只挂本 Agent 子路径）：`INDEX.md`（系统自动生成的索引，勿手改）+ 若干 `YYYY-MM-DD-主题.md` 子文档（首部 frontmatter：`title` / `keywords` / `summary` / `applicable` / `last_verified`）。
- 仅 CLOUD 会话生效：会话创建时工作区自动挂符号链接 `团队经验/`（git 工作区自动加入 `.git/info/exclude`），系统提示注入一小节固定路标——Agent 接手复杂任务先 grep 索引、命中再读子文档；多轮探索解决难题后自行写带日期的新子文档（write_file / edit_file 落盘后索引自动重建）。LOCAL 不挂载、不注入。会话文件管理可只读打开这个目录（预览、搜索、下载）；新建、改名、删除、上传仍拒绝，避免从文件管理改到全体成员共享的库。
- 管理后台「能力 → 经验库管理」（独立页面，Agent 列表行内「经验库」按钮直达对应库）维护：跨库总览（各库文档数 / 大小 / 最近更新、孤儿库标记）、开关启用、搜索 / 筛选 / 排序 / 分月分组 / 分页浏览、关键词下拉远程搜索标签（输入即按子串匹配全库 tag，不再只限 top50；候选底部提示总数）。列表展示文件名、关键词、最后验证、更新时间；点开文档、新建、编辑和查看索引都在弹窗里完成（Markdown 渲染态 / 源码态），列表保持在后面。可删除文档、强制重建索引。REST（相对 `/api/v1`，docs/index 读需登录、overview 读需 `agent:read`、写需 `agent:write`；CLI 暂无子命令）：
  - `GET /agents/experience-library/overview`（跨库统计：`libraries` 含名称与开关，`orphans` 为 Agent 已删除的残留库）；`PATCH /agents/:id/experience-library` `{ enabled }`
  - `GET /agents/:id/experience-library/docs`（参数 `page` / `size`（≤100）/ `sort`（fileName|title|updatedAt|sizeBytes|lastVerified）/ `order` / `keyword` / `tag` / `tagSearch`（只按子串收窄 `keywords` 候选、不影响文档过滤）/ `verifiedFrom` / `verifiedTo` / `updatedFrom` / `updatedTo` / `abnormal`（no-frontmatter|no-title）/ `groupBy`（month|keyword|none），返回 `total` / `docs` / `groupCounts` / `keywords` facets（前 50 条）/ `keywordsTotal`）
  - `GET /agents/:id/experience-library/index`（索引原文与 `docCount`）；`GET|PUT /agents/:id/experience-library/docs/content?file=`（读 / upsert 单篇，PUT 传 JSON `{ fileName, content }`；单篇上限 1MB）；`DELETE /agents/:id/experience-library/docs?file=`（禁删 `INDEX.md`）；`POST /agents/:id/experience-library/index/rebuild`
- 边界：库内容由 Agent 会话写入；2026-11-09 起 share 按 Agent 隔离——容器内只能读写本 Agent 的经验库与私有区，其他 Agent 目录在容器文件系统层面不可见（跨 Agent 互写不再成立）；建议对整个 share 做每日快照（见 [deploy.md](deploy.md) 容器隔离运行时一节）。

## 系统提示词版本（REST / 管理后台）

创建及更新提示词会自动保存版本；内容不变不新增版本。管理后台「Agent 管理 → 编辑 → 角色提示词 → 提示词版本」支持预览和确认回滚，详见 [admin.md](admin.md#系统提示词版本与回滚)。现有 Agent 在迁移时保留当前提示词为 v1，无法恢复迁移前已覆盖的内容。

以下接口均要求 `agent:write` 权限（路径相对于 `/api/v1`）；CLI 暂无专用子命令：

| 操作 | 接口 | 返回 |
|------|------|------|
| 历史列表 | `GET /agents/:id/prompt-versions` | 按版本倒序的数组，包含 `id`、`agentId`、`version`、`systemPrompt`、`operatorId`、`operatorName`、`sourceVersion`、`createdAt` |
| 回滚 | `POST /agents/:id/prompt-versions/:version/rollback` | 最新 Agent 详情；`:version` 为正整数版本号，无需请求体 |

回滚仅恢复提示词并生成带 `sourceVersion` 的新版本，不删除历史、不改动其他 Agent 配置。目标内容与当前一致时不重复生成版本。普通 `agent create/update` 命令同样触发服务端自动版本记录。


## 命令选择

| 场景 | 命令 |
|------|------|
| 搜索/列出 Agent | `agent list` |
| 查看详情 | `agent get` |
| 新建 | `agent create` |
| 修改 | `agent update` |
| 停用/启用 | `agent set-enabled` |
| 删除 | `agent delete` |
| 经验列表 | `agent experience list` |
| 新增经验 | `agent experience create` |
| 更新经验 | `agent experience update` |
| 删除经验 | `agent experience delete` |

---

## 技能独立 Bundle（mao-skill-bundle v1，REST）

技能的独立搬运格式（格式契约见仓库 [docs/guides/skill-bundle-format.md](../../../docs/guides/skill-bundle-format.md)）：

| 操作 | 接口 | 说明 |
|------|------|------|
| 导出 | `GET /api/v1/skill-bundles/:name` | 系统技能（无 `owner` 参数）要求 `skill:read`；`?owner=<userId>` 导出指定用户技能，本人即可、他人需 `skill:read`；响应为 bundle JSON 本体。同一用户多个目录 frontmatter 同名时拒绝导出并列出目录，不静默取第一个 |
| 导入 | `POST /api/v1/skill-bundle/import` | `skill:write`；body `{ bundle, confirm? }` 两段式写入**系统技能目录**，同名 exists-skip 不覆盖 |

---

## 命令：mao agent list

### 用途

列出使用侧可见的 Agent。默认只返回启用中的 Agent；已停用的不会出现，也不能用来新建会话。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--keyword` | 否 | 字符串 | 按名称等关键词过滤，对应查询参数 `keyword` |
| `--include-disabled` | 否 | 布尔 | 同时列出已停用 Agent。需要 `agent:read` 或 `agent:write`，否则服务端忽略 |
| `--missing-git-domains` | 否 | 布尔 | 只列「Git 域名白名单未覆盖工作区仓库域」的 Agent。需要 `agent:read` 或 `agent:write`，否则服务端忽略 |

### 示例

```bash
mao agent list --keyword 助手 --json
mao agent list --include-disabled --json
```

返回元素含 `enabled`（布尔）。管理后台列表使用 `includeDisabled=true`。

返回元素另含 `clientVisible`（布尔）：`false` 表示该 Agent 不出现在客户端「新建会话」的智能体列表里（对应管理后台 Agent 表单的「客户端可见」开关）。`GET /agents?scope=client` 只返回启用、客户端可见且当前账号角色可见的项。没有 `agent:read` / `agent:write` 的登录态即使不传 `scope`，也按同一客户端口径过滤；有管理权限且不传 `scope` 时仍是全量，返回体带 `visibleRoleIds` / `visibleRoleNames`（空数组 = 全员可见）。默认 Agent 恒为可见且必须全员可见；关闭可见或限制角色不影响已绑定会话继续对话。

---

## 命令：mao agent set-enabled

### 用途

停用或启用 Agent。需要 `agent:write`。默认 Agent 不能停用；已停用的 Agent 不能设为默认。停用后使用侧列表不再展示，且不能用它新建会话。已有会话可以继续。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--id` | 是 | 整数 | Agent ID |
| `--enabled` | 是 | 布尔 `true/false` | `true` 启用，`false` 停用 |

`PATCH /agents/{id}/enabled`，请求体 `{ "enabled": true|false }`。

### 示例

```bash
mao agent set-enabled --id 3 --enabled false
mao agent set-enabled --id 3 --enabled true
```

---

## 命令：mao agent get

### 用途

按 ID 获取 Agent 详情（含 skillNames、experiences、suggestedQuestions、enabled、mcpServerIds、httpToolIds、gitAllowedDomains、reportIssueEnabled、experienceLibraryEnabled、clientVisible）。有 Agent 管理权限时还返回 `visibleRoleIds` / `visibleRoleNames`。已停用的 Agent 仍可按 ID 查看；详情不按角色隐藏。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--id` | 是 | 数字 | Agent ID |

### 示例

```bash
mao agent get --id 1
```

---

## 命令：mao agent create

### 用途

创建 Agent。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--name` | 是 | 字符串 | Agent 名称 → `name` |
| `--system-prompt` | 是 | 字符串 | 角色定义（身份、业务目标、文风）→ `systemPrompt`；通道规则由引擎注入，不必写在这里 |
| `--description` | 否 | 字符串 | 描述 → `description` |
| `--skill-names` | 否 | 逗号分隔字符串 | 绑定技能名 → `skillNames` 数组 |
| `--experiences-json` | 否 | JSON 字符串 | 经验数组 → `experiences`。元素字段：`content`（字符串）、`sortOrder`（整数）、`enabled`（布尔）、可选 `id` |
| `--suggested-questions-json` | 否 | JSON 字符串 | 推荐问题数组 → `suggestedQuestions`。元素字段：`content`（字符串，1～100 字）、`sortOrder`（整数）、可选 `id`；最多 5 条 |
| `--is-default` | 否 | 布尔 `true/false` | 是否设为默认 Agent → `isDefault` |
| `--default-model-id` | 否 | 数字 | Agent 默认模型 ID（须为启用中的文本模型）→ `defaultModelId`；`0` 表示清除 |
| `--mcp-server-ids` | 否 | 逗号分隔数字 | 可用的全局 MCP 服务器 → `mcpServerIds` |
| `--http-tool-ids` | 否 | 逗号分隔数字 | 可用的自定义 HTTP 工具 → `httpToolIds` |
| `--git-allowed-domains` | 否 | 逗号分隔字符串 | Git 域名白名单 → `gitAllowedDomains` |
| `--report-issue-enabled` | 否 | 布尔 | 是否允许 `report_issue` 静默问题上报 → `reportIssueEnabled` |
| `--experience-library-enabled` | 否 | 布尔 | 是否启用团队经验库 → `experienceLibraryEnabled` |
| `--client-visible` | 否 | 布尔 | 是否出现在客户端 Agent 列表 → `clientVisible` |
| `--visible-role-ids` | 否 | 逗号分隔数字 | 客户端可见角色 → `visibleRoleIds`。不传或 `''` = 全员可见 |

### 参数约束

- `name`、`systemPrompt` 不能为空
- `--experiences-json` 必须是合法 JSON 数组

### 示例

```bash
mao agent create \
  --name '代码助手' \
  --system-prompt '你是资深工程师' \
  --skill-names 'git-helper' \
  --experiences-json '[{"content":"优先读 README","sortOrder":0,"enabled":true}]'
```

---

## 命令：mao agent update

### 用途

更新已有 Agent。至少提供一个可更新字段。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--id` | 是 | 数字 | Agent ID |
| `--name` | 否 | 字符串 | 新名称 |
| `--description` | 否 | 字符串 | 新描述 |
| `--system-prompt` | 否 | 字符串 | 新角色定义（身份、业务目标、文风） |
| `--skill-names` | 否 | 逗号分隔 | 覆盖技能名；传空字符串 `''` 清空绑定 |
| `--experiences-json` | 否 | JSON | 覆盖经验列表 |
| `--suggested-questions-json` | 否 | JSON | 覆盖推荐问题列表 |
| `--is-default` | 否 | 布尔 | 是否设为默认 Agent |
| `--default-model-id` | 否 | 数字 | Agent 默认模型 ID；`0` 表示清除（回退系统默认模型） |
| `--mcp-server-ids` | 否 | 逗号分隔数字 | 覆盖可用全局 MCP 服务器；传空字符串 `''` 清空绑定 |
| `--http-tool-ids` | 否 | 逗号分隔数字 | 覆盖可用自定义 HTTP 工具；传空字符串 `''` 清空绑定 |
| `--git-allowed-domains` | 否 | 逗号分隔字符串 | 覆盖 Git 域名白名单；传空字符串 `''` 清空为未配置（跟随全局策略） |
| `--report-issue-enabled` | 否 | 布尔 | 开关静默问题上报 |
| `--experience-library-enabled` | 否 | 布尔 | 开关团队经验库 |
| `--client-visible` | 否 | 布尔 | 开关客户端可见 |
| `--visible-role-ids` | 否 | 逗号分隔数字 | 覆盖可见角色。不传 = 不改；`--visible-role-ids ''` = 恢复全员可见 |

### 示例

```bash
mao agent update --id 1 --description '更新说明'
```

---

## 命令：mao agent delete

### 用途

删除 Agent。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--id` | 是 | 数字 | Agent ID |

### 示例

```bash
mao agent delete --id 1
```

---

## 命令：mao agent experience list

### 用途

列出某 Agent 的经验条目。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--agent-id` | 是 | 数字 | Agent ID |

### 示例

```bash
mao agent experience list --agent-id 1
```

---

## 命令：mao agent experience create

### 用途

为 Agent 新增一条经验。

### 参数说明

| 参数 | 必填 | 类型 | 默认值 | 含义 |
|------|------|------|--------|------|
| `--agent-id` | 是 | 数字 | — | Agent ID |
| `--content` | 是 | 字符串 | — | 经验正文 → `content` |
| `--sort-order` | 否 | 整数 | 服务端默认 | 排序 → `sortOrder` |
| `--enabled` | 否 | 布尔 `true/false` | 服务端默认 | 是否启用 → `enabled` |

### 示例

```bash
mao agent experience create --agent-id 1 --content '先搜索再改代码' --sort-order 1 --enabled true
```

---

## 命令：mao agent experience update

### 用途

更新一条经验。至少提供一个字段。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--agent-id` | 是 | 数字 | Agent ID |
| `--id` | 是 | 数字 | 经验 ID |
| `--content` | 否 | 字符串 | 新内容 |
| `--sort-order` | 否 | 整数 | 新排序 |
| `--enabled` | 否 | 布尔 | 是否启用 |

### 示例

```bash
mao agent experience update --agent-id 1 --id 9 --enabled false
```

---

## 命令：mao agent experience delete

### 用途

删除一条经验。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--agent-id` | 是 | 数字 | Agent ID |
| `--id` | 是 | 数字 | 经验 ID |

### 示例

```bash
mao agent experience delete --agent-id 1 --id 9
```
