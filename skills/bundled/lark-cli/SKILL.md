---
name: lark-cli
description: 飞书 / Lark 官方 CLI 的接入与使用：以当前登录用户身份读写飞书文档、多维表格、电子表格、云盘、日历、任务、审批、通讯录、邮件、会议等。当用户要求创建/读取/更新飞书文档或表格、查日历与日程、发消息或处理审批、查通讯录与员工信息、导出或多维表格数据操作，或提到 lark-cli / 飞书 CLI / 飞书云文档时使用。不负责飞书群机器人消息推送（走 feishu_* 内置工具）、不负责妙搭应用开发（走 lark-apps 文档）。
---

# lark-cli

在 Mao 中以**当前用户身份**操作飞书。凭证由本地 shim 通过 ECP 会话票换取 user_access_token 注入，
Agent 直接调用 `lark-cli` 即可，**不需要 appSecret、不需要单独登录飞书**。

## 第一步永远是直接调用

```bash
lark-cli --version          # 应输出 lark-cli version x.y.z
lark-cli skills list        # 列出 28 个内置领域文档
```

上面的命令**不需要凭证**。若 `lark-cli` 报 `command not found`，说明全局安装未完成，
按 [reference/install.md](reference/install.md) 处理后再继续。

## 命令体系（三层，按需选最省事的一层）

| 层 | 形态 | 例子 | 何时用 |
| --- | --- | --- | --- |
| Shortcut | `lark-cli <域> +<动词>` | `lark-cli docs +create`、`lark-cli calendar +agenda` | 首选，参数少、有智能默认值 |
| API 命令 | `lark-cli <服务> <资源> <方法>` | `lark-cli calendar calendars list` | shortcut 覆盖不到时 |
| Raw API | `lark-cli api <METHOD> <PATH>` | `lark-cli api GET /open-apis/...` | 最后手段 |

⚠️ 高频坑：`docs` / `base` / `note` / `markdown` / `whiteboard` **只有 shortcut，没有 API 命令** ——
正确写法是 `lark-cli docs +create`，不存在 `lark-cli docs create`。

## 任务路由（先读领域文档再动手）

用 `lark-cli skills read <name>` 读取对应领域文档（内含命令细节、参数、避坑）：

| 用户想要 | 读文档 | 典型命令 |
| --- | --- | --- |
| 创建/读取/更新文档 | `lark-cli skills read lark-doc` | `docs +create`、`docs +fetch` |
| 多维表格读写 | `lark-cli skills read lark-base` | `base +record-*`、`base +table-*` |
| 电子表格读写 | `lark-cli skills read lark-sheets` | `sheets +read`、`sheets +write` |
| 云盘上传下载 | `lark-cli skills read lark-drive` | `drive +upload`、`drive +download` |
| 日历日程 | `lark-cli skills read lark-calendar` | `calendar +agenda`、`calendar +create` |
| 查人（姓名→open_id） | `lark-cli skills read lark-contact` | `contact +search-user` |
| 任务 | `lark-cli skills read lark-task` | `task +create` |
| 审批 | `lark-cli skills read lark-approval` | `approval +list` |
| 邮件 | `lark-cli skills read lark-mail` | `mail +list` |
| 会议/妙记 | `lark-cli skills read lark-meeting` / `lark-minutes` | `vc +search` |
| 知识库 | `lark-cli skills read lark-wiki` | `wiki +node-*` |
| OKR | `lark-cli skills read lark-okr` | `okr +list` |

不确定命令怎么拼时，**先自省再执行**，不要猜：

```bash
lark-cli <域> --help                    # 看该域所有 shortcut
lark-cli <域> +<动词> --help            # 看具体参数
lark-cli schema <服务>.<资源>.<方法>     # 看 API 命令的入参与 scope
```

## 身份：只有 user，没有 bot

本接入方式是「env 注入 UAT」，lark-cli 会把身份**钉死为 user**（strict mode）。
`--as bot` 会被拒绝并报 `strict mode is "user"`。这是设计如此，不要尝试绕过。

命令输出信封里的 `identity` 字段可确认身份（恒为 `user`）。

## 输出契约（写脚本/解析结果时必守）

```bash
lark-cli <命令> --format json    # 默认；成功信封写 stdout
lark-cli <命令> --format table   # 人类可读
```

- 成功：`{"ok":true,"identity":"user","data":{...},"meta":{...}}`，退出码 0
- 失败：`{"ok":false,"error":{"type","subtype","message","hint"}}` 写 **stderr**，退出码非 0
- **判断成败看 `ok == true` 或退出码，不要看 `code == 0`**（成功信封里没有 `code` 字段）

退出码：`0` 成功 / `1` API 或通用 / `2` 参数错 / `3` 认证授权 / `4` 网络 / `6` 内容安全 / `10` 高风险待 `--yes`。

## 写操作前先 dry-run

任何有副作用的命令，先加 `--dry-run` 预览请求，确认无误再去掉：

```bash
lark-cli im +messages-send --chat-id oc_xxx --text "hi" --dry-run
lark-cli docs +create --doc-format markdown --content "..." --dry-run
```

高风险写操作需要 `--yes` 确认（否则退出码 10）；**必须先向用户确认意图**再执行。

## 分页与提取

```bash
--page-all --page-limit 5 --page-delay 500    # 自动翻页
--jq '.data.items[].name'                      # 内置 jq，省掉渠道处理
```

## 常用示例

```bash
# 查今天日程
lark-cli calendar +agenda

# 按姓名查 open_id（后续发消息/排会要用）
lark-cli contact +search-user --query "张三"

# 读文档正文
lark-cli docs +fetch --doc <document_id>

# 新建多维表格记录
lark-cli base +record-create --app-token <token> --table-id <tid> --fields '{...}'

# 读表格区域
lark-cli sheets +read --spreadsheet-token <token> --range "Sheet1!A1:D10"
```

## 排错

| 现象 | 原因与处理 |
| --- | --- |
| `command not found: lark-cli` | 未完成全局安装，读 [reference/install.md](reference/install.md) |
| stderr 有 shim warning + `未找到 ECP 会话票` | 用户未完成 ECP 飞书登录，让用户在 Mao 中重新登录 |
| `ECP 换取 UAT 失败（HTTP 404）` | shim 的换票路径与 ECP 实际接口不一致；对齐 `public/protocols/oauth2/apps/token`（详见 reference/auth.md） |
| `ECP 换取 UAT 失败（HTTP 400）` + `application does not exist` | `ECP_APP_CODE` 不对，Mao 默认 `EK6301` |
| `error.type=api` 且 `code=20005`（invalid access token） | UAT 失效。多数情况是 ECP 会话过期；确认用户登录态有效后重试 |
| `strict mode is "user"` | 命令用了 `--as bot`；本接入不支持 bot 身份 |
| `error.type=permission`（缺 scope） | 该飞书应用未申请对应权限，需在开放平台补权限并重新授权 |
| `blocked by env: ... APP_ID is set but no app secret` | shim 未注入 UAT，检查 ECP 会话票是否有效 |
| `lark-cli sheets +cells-set` / `+csv-put` 写旧版文档内嵌电子表格报 `50502 Internal Server Error` | 飞书 `sheet_ai` 写入接口（`/open-apis/sheet_ai/v2/.../tools/invoke_write`）对该类旧表不兼容（同一张表读接口正常、稳定 v2 写接口正常）。旧版 wiki/doc 内嵌表的 token 若是 `<spreadsheetToken>_<sheetId>` 形式，先拆出 spreadsheet token 与 sheet_id，改用稳定 v2 接口写：`lark-cli api POST /open-apis/sheets/v2/spreadsheets/<spreadsheetToken>/values_batch_update --data '{"valueRange":{"range":"<sheetId>!A1:F57","values":[[...]]}}'` |

详细机制、缓存策略与边界条件见 [reference/auth.md](reference/auth.md)。
