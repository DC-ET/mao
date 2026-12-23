# 提案：CLOUD 工作区文本文件在线编辑

> 工作区文件管理已经能新建、重命名、删除、上传，后端 `POST /v1/files/workspace-write` 也支持带 `overwrite` 写回文本；但中心区 `FileViewer` 里的 Monaco 固定 `readOnly: true`。CLOUD 用户改一个配置项、补一行注释、修 Agent 写坏的路径，只能下载到本地改完再上传，或再开一轮对话让 Agent 改。本提案只补「打开文本 → 编辑 → 保存」这一条，复用现有写接口、写锁和 Agent 占用提示。

- 状态：已否决
- 日期：2026-12-23
- 提案总览见 [docs/proposals/README.md](../README.md)
- 规模：中（约 2.5-3 人日；0 迁移；desktop FileViewer 编辑态 + 保存；backend 补乐观并发字段；无 admin / android 壳专项）
- 关联：`desktop/src/composables/useMonacoViewer.ts`（`readOnly: true`）、`desktop/src/components/center/FileViewer.vue`、`desktop/src/composables/workspace-file-write.ts`、`backend-ts/src/file/workspace-write.service.ts`（`MAX_WRITE_CONTENT_BYTES = 10MB`）、`backend-ts/src/file/file.routes.ts` 的 `workspace-write`

## 1. 背景与现状

| 现状 | 问题 |
|---|---|
| 文件管理可新建空文件，`workspace-write` 可覆盖写入 | 预览器不能改已有文件内容 |
| Monaco 已用于源码预览，且支持引用选区 | 编辑能力差一个 `readOnly` 开关和保存 |
| Agent 正在写同一路径时，文件管理写操作会先提示，默认取消 | 人工保存必须走同一套占用提示，否则会和 Agent 对打 |
| 预览对超大文本只读前 N 行/截断 | 截断内容一旦可保存，会把文件尾部裁掉 |
| LOCAL 侧栏文件只读，写操作走系统文件管理器 | 本提案不改变 LOCAL 口径 |
| 经验库挂载「团队经验」只读 | 编辑入口必须继续隐藏 |

批次 17 的文件预览提案明确「不做 Office 在线编辑」。本提案只做纯文本 / 源码，与那条边界不冲突。

## 2. 目标 / 非目标

**目标**

1. CLOUD 会话（及「我的工作区」打开的 CLOUD 目录）中，对可预览的文本源码提供「编辑」：Monaco 退出只读，工具栏出现「保存」「放弃修改」。Markdown 在源码态可编辑；渲染态不直接改。
2. 保存调用现有 `workspace-write`，`overwrite: true`。继续走 `workspace-file-write.ts` 的占用确认与覆盖确认。成功后刷新预览、文件树 Git 状态按现有写后刷新口径更新。
3. 保存带乐观并发：请求增加可选 `expectedSha256`（打开或上次保存成功时的内容哈希）。服务端若发现磁盘当前哈希不一致，返回冲突，前端提示「文件已被更新，请重新加载后再改」，不静默覆盖。
4. 以下情况不提供编辑：LOCAL 会话、只读分享页、经验库挂载路径、二进制/图片/PDF/Office/压缩包预览、读取结果标记为截断的文本、无写权限的共享工作区只读成员（共享工作区落地后按写权限隐藏；落地前个人会话属主可写）。
5. 未保存离开页签、切会话、关页时提示。浏览器刷新同样提示。
6. 快捷键：`Ctrl/Cmd+S` 保存（编辑器聚焦时拦截浏览器保存页）。无可见文本的图标按钮带 `aria-label` / `title`，文案与行为一致。

**非目标**

- 不做 LOCAL 在线编辑。LOCAL 继续用系统编辑器；浏览器远程看 LOCAL 文件仍然只读。
- 不做 Office / 表格在线编辑，不做 Markdown 所见即所得。
- 不做多人实时协同编辑、不做光标同步。冲突只靠保存时哈希。
- 不做自动保存、不做本地草稿箱。未保存内容只留在当前页签内存。
- 不在管理后台会话文件浏览器里提供编辑（admin 保持只读排查）。
- 不新增独立 IDE 布局、不替换现有文件树。
- 不把编辑能力做到 mao-cli。

## 3. 方案设计

### 3.1 前端

`useMonacoViewer` 增加 `readOnly` 选项，默认 `true`，现有 Diff / 只读预览调用方行为不变。`FileViewer` 在允许编辑时：

- 默认仍只读，避免误触改文件。
- 点「编辑」后 `readOnly=false`，记录 `baselineSha256`。
- 「保存」：取编辑器当前全文，算字节数，超过 10MB 直接提示（与后端上限一致）；否则 `writeWorkspaceFile(..., { overwrite: true, expectedSha256 })`。
- 「放弃修改」：回到 baseline 文本并重新只读。
- 截断文件工具栏不出现「编辑」，并保留现有截断说明。

脏标记画在中心 Tab 标题上（已有 Tab 效率交互可复用）。`isTypingTarget` 已包含 contenteditable / Monaco，命令面板与审批快捷键不会在编辑时误触发。

### 3.2 后端

`workspace-write` body 增加可选 `expectedSha256`：

- 未传：保持今天行为（新建或调用方自己确认覆盖）。
- 已传且目标存在：读当前文件算 sha256，不一致则业务错误（新错误码或复用冲突码），不写盘。
- 已传且目标不存在：按新建处理。

哈希在写锁内计算，避免算完到写入之间被 Agent 插入。继续走 `withUserFileLocks` 与经验库只读拦截。

读文件接口若尚未返回内容哈希，预览响应补 `sha256` 与 `truncated`；前端以服务端 `truncated=true` 为准禁用编辑，不靠前端行数猜。

### 3.3 与 Agent 并发

沿用文件管理已有口径：Agent 正在写同一路径时先提示，默认取消；用户确认 `force` 后仍要带 `expectedSha256`。若 Agent 在确认后、写入前改了文件，哈希冲突会再挡一次。

## 4. 改动面（预估）

| 层 | 改动 | 量级 |
|---|---|---|
| backend | `workspace-write` 校验 `expectedSha256`；预览响应补哈希与截断标记 | ~60 行 |
| backend 测试 | 哈希匹配写入、不匹配拒绝、未传哈希保持旧行为、截断文件仍可读 | ~80 行 |
| desktop | FileViewer 编辑态、保存/放弃、脏 Tab、离开提示、快捷键 | ~180 行 |
| desktop | `useMonacoViewer` 只读开关 | ~20 行 |
| 文档 | `desktop.md` 文件预览段补「CLOUD 可编辑文本」 | 少量 |

## 5. 验收

| 场景 | 期望 |
|---|---|
| CLOUD 打开 `config.yaml`，编辑后保存 | 磁盘内容更新；再打开是新内容；Git 变更清单出现该文件 |
| 编辑中 Agent 改了同一文件，用户再保存 | 提示冲突，不覆盖 Agent 的写入 |
| 打开被截断的大文本 | 无「编辑」按钮 |
| 打开 PDF / 图片 / xlsx | 无「编辑」按钮 |
| LOCAL 会话打开文本 | 无「编辑」按钮 |
| 经验库「团队经验」下的文档 | 无「编辑」按钮 |
| 有未保存修改时关闭页签 | 提示确认 |
| `Ctrl/Cmd+S` | 保存成功，不弹出浏览器「保存网页」 |
| 只读分享页 | 无编辑入口 |
| 回归 | `cd backend-ts && npm test`、`cd desktop && npm run build` 通过 |

## 6. 风险与回退

| 风险 | 对策 |
|---|---|
| 截断内容被保存导致文件被裁 | 编辑入口以服务端 `truncated` 为准；保存前再拒一次超预览上限的「看似全文」 |
| 与 Agent 对打写坏文件 | 占用提示 + 写锁 + `expectedSha256` 三道 |
| 用户把密钥写进工作区文件 | 与今天上传/Agent 写文件同一威胁模型，不在本提案新增扫描 |
| 移动端 Monaco 编辑体验差 | 首版仍提供编辑，窄屏工具栏按钮可点；不单做移动编辑器 |
| 回退 | 隐藏「编辑」按钮即回到只读预览；后端多收的可选字段可忽略 |

## 7. 待决策点

1. **默认只读、点「编辑」才可改，还是打开文本即进入编辑？** 现方案默认只读，避免滚轮误改。若希望接近 IDE，可改为 CLOUD 文本默认编辑。
2. **「我的工作区」里打开的非当前会话目录是否允许编辑？** 现方案允许，与该页已有的新建/删除一致。
3. **共享工作区只读成员：** 等共享工作区落地后按写权限隐藏编辑；若共享工作区尚未上线，本提案不依赖它。
