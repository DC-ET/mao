# 2026-12-29 逻辑 BUG 评审与测试验证

- 日期：2026-12-29
- 范围：backend-ts（shared-workspace）、desktop Electron（fileChangeDiff、localSearch）、desktop 渲染层（useGitStatus、selection-quote）、skills/mao-cli（agent、http-tool、mcp）；逐条对照相邻实现、后端契约与既有测试去重。
- 验证环境：Node `v22`；backend-ts Vitest `v3.2.7`；desktop Vitest `v4.1.10`；desktop Electron `node --test`；skills/mao-cli `node --test`。
- 结论：确认 7 个真实可复现的功能逻辑 BUG，全部补充复现用例。原评审只验证未改业务源码；**2026-12-29 复核后已按修复方向全部修复，7 组锚点均已转正为普通回归用例**（去掉 Vitest `it.fails` / node:test `{ todo: true }`），下文「修复前失败输出」仅作历史记录保留。
- 二次复核：逐条重读源码、对照同族已修实现与后端/CLI 契约并重跑复现锚点，**7 条均确认存在且具备修复价值，无移除项**。复核更正了三处表述：BUG-2 的锚点最低要求是「上下文行不混入 `matches`」，补齐 `context_before/context_after` 需同步扩断言；BUG-3 的 `status=NULL` 可达来源更正为状态接口置空/存量数据（当前 SSO/ECP 建号写 `status=1`）；BUG-5 的 `--git-allowed-domains ''` 按后端四态应为 `null`（清空/未配置）而非 `[]`（显式禁止注入），对应锚点期望已同步更正。
- 去重说明：已逐条检索 `docs/code-review` 与既有 `logic-bug-review-*` 测试；与 `2026-12-28-verified-logic-bugs.md` 及更早各轮无重复结论，同族新位置在每条的「去重说明」中写明。复核补充了同族已修实现证据（BUG-1/2 有 backend 或 agent-cli 同族已修实现对照，BUG-5 有后端四态契约与同仓 CLI `--folded-groups` 清空先例对照）。

---

## 结论摘要

| # | 模块 | 严重度 | 位置 | 问题 | 回归测试（已转正） |
|---|------|--------|------|------|----------|
| 1 | desktop Electron 文件变更 diff | 高 | `desktop/electron/fileChangeDiff.cjs:118-142` | PATCH 模式遇到“插入行”时尾部上下文用新文件行号索引旧文件行，hunk 计数与正文不符、补丁不可应用 | `desktop/electron/logic-bug-review-2026-12-29-file-change-diff.test.cjs` |
| 2 | desktop Electron 本地搜索 | 中 | `desktop/electron/localSearch.cjs:96,204-231` | rg `--context` 上下文行被误解析成命中行，内容含两个冒号时产出指向不存在文件的伪命中 | `desktop/electron/logic-bug-review-2026-12-29-local-search.test.cjs` |
| 3 | backend 共享工作区 | 中 | `backend-ts/src/shared-workspace/shared-workspace.service.ts:119`、`shared-workspace.repository.ts:164` | `user.status=NULL` 是文档化的活跃三态，却被当成停用：不能加入工作区、候选人搜索也排除 | `backend-ts/src/logic-bug-review-2026-12-29.shared-workspace-status.spec.ts` |
| 4 | desktop Git 状态 | 中 | `desktop/src/composables/useGitStatus.ts:141-143` 等 | 远端确认失败时 provider 返回 `emptyStatus`（不抛错），`applyStatus` 把已加载的本地状态与变更清单整体清空 | `desktop/src/logic-bug-review-2026-12-29.git-status.test.ts` |
| 5 | skills/mao-cli agent | 中 | `skills/mao-cli/lib/commands/agent.js:35-42,56-63`、`lib/args.js:187-193` | 覆盖型列表参数空串被 `parseCsv` 吞掉：三个绑定列表无法清空且静默不改；`--git-allowed-domains ''` 同样被吞（四态下清空应为 `null`，`[]` 是显式禁止） | `skills/mao-cli/test/logic-bug-review-2026-12-29-agent-clear-fields.test.js` |
| 6 | skills/mao-cli 启停命令 | 中 | `skills/mao-cli/lib/commands/http-tool.js:103-104`、`lib/commands/mcp.js:84-85` | `--enabled` 非严格布尔解析：`TRUE`/`yes`/`2` 被静默折算为 `false`，可能误停用工具/偏好 | `skills/mao-cli/test/logic-bug-review-2026-12-29-boolean-enabled.test.js` |
| 7 | desktop 选区引用 | 中低 | `desktop/src/utils/selection-quote.ts:49-52,149` | 引用截断与摘要按 UTF-16 码元硬切，切点落在 emoji 代理对中间时留下孤立代理，消息序列化后乱码 | `desktop/src/logic-bug-review-2026-12-29.selection-quote.test.ts` |

---

## BUG-1：PATCH 模式插入行时 hunk 尾部上下文错位，生成不可应用的 unified diff

### 代码位置

- `desktop/electron/fileChangeDiff.cjs:117-122`：上下文范围用旧/新文件两套行号空间计算 `oldContextEnd` / `newContextEnd`。
- `desktop/electron/fileChangeDiff.cjs:138-142`：

```js
const sharedTailStart = Math.max(prefix, Math.max(oldSuffix + 1, newSuffix + 1))
const sharedTailEnd = Math.min(oldContextEnd, oldLines.length - 1)
for (let i = sharedTailStart; i <= sharedTailEnd; i++) {
  appendBounded(parts, state, ` ${oldLines[i]}\n`)
}
```

`sharedTailStart` 取了 `newSuffix + 1`（新文件坐标），却拿去索引 `oldLines`（旧文件数组）。

### 预期与实际

- 预期：`buildUnifiedPatch` 产出的 `@@ -oldStart,oldCount +newStart,newCount @@` 必须与正文行数一致，并保留变更点后的 3 行上下文；生成的 patch 应能被 `git apply` / `patch` 使用。
- 实际：插入行时 `newSuffix + 1 > oldSuffix + 1`，尾部上下文被跳过并整体前移/错位。60000 行文本在 30000 行处插入 `NEW1`、`NEW2` 后，头部声明 `@@ -29998,6 +29998,8 @@`，正文实际只有 4 行旧内容 / 6 行新内容，尾部只输出 ` line30003`，丢失 `line30001`、`line30002`；`git apply --check` 报 `corrupt patch`（patch 不可用）。前端 `buildPatchDiffModels` 不应用补丁也不校验 hunk 计数，但会按正文顺序把 `line30003` 前移到第 30001 行号位置，大文件 diff 视图的尾部上下文仍会缺行/错位。
- 触发路径：任一文件侧超过 `SNAPSHOT_LIMIT_BYTES`（512 KiB）进入 `diff_mode='PATCH'`，且改动含新增行（`newChanged > oldChanged`）即触发。同一规模纯替换/删除形态正常，确认缺陷在插入分支。

### 复现用例

`desktop/electron/logic-bug-review-2026-12-29-file-change-diff.test.cjs`（已转正）：

- `PATCH 插入变更：hunk 计数须与正文一致，且保留尾部 3 行上下文`
- 对照：`同规模 PATCH 替换形态仍产出计数一致的 hunk`

修复前的真实失败输出（保留供追溯）：

```text
not ok 1 - PATCH 插入变更：hunk 计数须与正文一致，且保留尾部 3 行上下文
  hunk 旧行计数 6 与正文 4 不符
  6 !== 4
```

### 去重说明

`docs/code-review` 检索 `fileChangeDiff` 无命中；`desktop/electron/fileChangeDiff.test.cjs` 现有 PATCH 用例只覆盖“替换”形态，未覆盖插入行（`newChanged > oldChanged`）。与 2026-11-19 拆出实现的评审不是同一问题。复核补充：同格式实现中 `backend-ts/src/harness/tool/file-change-diff-util.ts:147` 与 `agent-cli/src/local/tools/files.ts:184` 已改成 `Math.max(prefix, oldSuffix + 1)`（带注释说明纯插入时不能取 `newSuffix + 1`），桌面 Electron 是漏改的第三处，属已证实同族漏网。

### 修复方向

尾部上下文应独立按旧/新文件各自的 `suffix + 1` 生成（公共尾部需按相同内容对齐），不能把 `newSuffix + 1` 直接用于旧数组；同时以 hunk 正文实际计数校验/回填 `oldCount` / `newCount`。

---

## BUG-2：rg `--context` 的上下文行被误解析为命中行，内容含冒号时产生伪命中

### 代码位置

- `desktop/electron/localSearch.cjs:96`：`context_lines > 0` 时向 rg 传 `--context`。
- `desktop/electron/localSearch.cjs:204-231`：`parseRgLine` 先按 `file:line:content` 找前两个冒号，只有第二段非数字时才回退 dash 分支。

```js
const firstColon = line.indexOf(':')
if (firstColon < 0) return null
const secondColon = line.indexOf(':', firstColon + 1)
...
const lineNum = parseInt(lineNumStr, 10)
if (isNaN(lineNum)) { /* dash 分支 */ }
```

### 预期与实际

- 预期：rg 上下文行的输出格式是 `path-line-content`（`-` 分隔），应识别为上下文而不是命中，不得产生新的 `matches` 条目。修复后建议与 Node 回退分支保持一致，把上下文归入相邻命中的 `context_before` / `context_after`（当前复现锚点只锁定「不混入 `matches`」这一最低要求，补上下文字段时需同步扩断言）。
- 实际：
  - `parseRgLine('src/a.js-13-time: 12:30', scope, '/w')` → `{ file: 'src/a.js-13-time', line: 12, content: '30' }`（不存在文件 + 错行号 + 内容截断）。
  - `parseRgLine('src/a.js-13-x:12:y', scope, '/w')` → `{ file: 'src/a.js-13-x', line: 12, content: 'y' }`。
  - rg 分支对纯上下文行解析为 `null` 后直接丢弃，`context_lines` 在 rg 路径下拿不到任何上下文；只有 Node 回退分支会填充 `context_before` / `context_after`，两条路径返回结构不一致。
  - 注入假 rg 输出（1 条命中 + 2 条上下文行），`handleGrepSearch({ pattern: 'foo', context_lines: 1 })` 实际返回 3 条 `matches`（应只有 1 条），且 `context_before` / `context_after` 未填充。
- 触发路径：环境有 `rg` 且调用方传 `context_lines > 0`；只要上下文行内容含至少两个冒号（常见如时间 `12:30`、URL、JSON）就误判。

### 复现用例

`desktop/electron/logic-bug-review-2026-12-29-local-search.test.cjs`（已转正）：

- `rg JSON 分支：上下文行（内容含两个冒号）不得混入 matches，且挂到相邻命中`
- 对照：`命中行内容与路径含冒号仍按 JSON 字段完整解析`

修复前的真实失败输出（保留供追溯，原 `parseRgLine` 文本解析锚点已随实现切换 `--json` 删除）：

```text
parseRgLine(...) 实际 { file: 'src/a.js-13-time', line: 12, content: '30' }，期望 null
实际 matches=[
  {"file":"a.txt","line":2,"content":"foo: bar"},
  {"file":"a.txt-1-before","line":10,"content":"00"},
  {"file":"a.txt-3-after","line":11,"content":"00"}
]
3 !== 1
```

### 去重说明

`docs/code-review` 中 `localSearch` 仅见 2026-12-27 深链自审的 Windows 反斜杠修正，无上下文行解析结论；现有 `localSearch.test.cjs` 只断言纯上下文行（内容无冒号）返回 null，未覆盖内容含两冒号的误解析，也未覆盖 rg 分支的 context 字段。复核补充：后端同名工具 `backend-ts/src/harness/tool/impl/grep-search-tool.ts:92-96` 已改用 `rg --json`，注释明确写明这是为了规避「按冒号切分时路径含 `:` 解析错乱、以及上下文行被误计为匹配行」；Electron 本地搜索是未同步的同族旧实现。

### 修复方向

`parseRgLine` 应先判定行首格式（rg 命中为 `path:line:content`，上下文为 `path-line-content`），或解析时按文件路径/行号结构回溯（需同时处理 Windows 盘符/路径含冒号）；rg 分支遇到上下文行应归入相邻命中，建议直接改 `rg --json` 输出解析以与后端对齐；若保留文本解析，则按 Node 回退同形填充 `context_before` / `context_after`，并同步扩充锚点断言。

---

## BUG-3：共享工作区把 `user.status=NULL` 的活跃账号当停用，成员加不进、候选人搜不到

### 代码位置

- `backend-ts/src/shared-workspace/shared-workspace.service.ts:117-121`：

```ts
const target = await this.users.findById(targetUserId);
if (target == null || target.status !== 1) {
  throw new BusinessException(ErrorCode.PARAM_INVALID, '只能添加启用中的用户');
}
```

- `backend-ts/src/shared-workspace/shared-workspace.repository.ts:161-166`（`searchCandidates`）：`WHERE deleted = 0 AND status = 1`。
- 统一三态口径依据：`backend-ts/src/user/user.service.ts:26-29` 注释写明 `0=禁用 1=启用 null=未设置`，且 `validateUserStatus` 接受 `null`；`backend-ts/src/permission/permission.service.ts:14-17`（`isActiveAccount` 为 `status !== 0`）、`backend-ts/src/auth/auth.service.ts:71,87`（只拒 `status === 0`）、`backend-ts/src/user/user.repository.ts:180-186` 的“启用”筛选显式写 `(status = 1 OR status IS NULL)`；`admin/src/views/user/UserFormDialog.vue:239-241` 也明确把 `null` 当启用处理。用户状态接口 `PUT /v1/users/:id/status` 允许写 `null`（`user.routes.ts:137-141` → `user.service.ts:170-174` 的 `status ?? null`，缺省也会落 `null`），因此该状态可达。
- 复核更正：当前 SSO/ECP 首次建号写入的是 `status = 1`（`ecp-identity.repository.ts:69`、`company-sso-identity.repository.ts:64`），原文档「SSO/ECP 默认 NULL」的说法不准确；`NULL` 实际来自状态接口置空或存量数据，但三态活跃契约明确包含 `NULL`，本条的判定依据成立。

### 预期与实际

- 预期：仅 `status === 0` 视为停用；`status === 1` 与 `NULL` 都是活跃账号，应可加入共享工作区，并在成员候选人搜索中可见。
- 实际：
  1. 管理员添加 `status=NULL` 的活跃用户（经状态接口置空的账号/存量数据）时，`addMember` 抛 `BusinessException(PARAM_INVALID, '只能添加启用中的用户')`，尽管该用户能正常登录、赋权；
  2. `searchCandidates` 的 SQL 只查 `status = 1`，`NULL` 用户从候选人列表消失，管理员没有可点的入口。

### 复现用例

`backend-ts/src/logic-bug-review-2026-12-29.shared-workspace-status.spec.ts`（已转正）：

- `status=NULL 的活跃用户应可加入共享工作区`
- 对照：`status=0 的停用用户仍应被拒绝`
- `候选人搜索的 SQL 同时包含 status = 1 与 status IS NULL`

修复前的真实失败输出（保留供追溯）：

```text
FAIL ... > status=NULL 的活跃用户应可加入共享工作区
BusinessException: 只能添加启用中的用户
 ❯ SharedWorkspaceService.addMember src/shared-workspace/shared-workspace.service.ts:120:13
```

### 去重说明

`docs/code-review` 中 `status !== 1` 相关结论是 2026-10-16 的 SSO/ECP 登录校验，不是共享工作区；检索 `addMember|shared-workspace` 无命中。`backend-ts/src/logic-bug-review-*.spec.ts` 无 shared-workspace 用例；现有 `shared-workspace.service.spec.ts:121-139` 只覆盖 `status: 1` 与 `status: 0`，漏了 `NULL`。属同一三态口径修复漏掉的另一处调用点。

### 修复方向

`addMember` 改为 `target.status === 0` 才拒绝（或复用 `isActiveAccount`）；`searchCandidates` 改为 `(status = 1 OR status IS NULL)`，与 `user.repository.ts` 列表筛选和三态契约对齐。

---

## BUG-4：远端确认失败时 provider 返回 emptyStatus，useGitStatus 把本地 Git 状态清空

### 代码位置

- `desktop/src/composables/useGitStatus.ts:141-143`（`loadWithRemoteConfirmation`）：

```ts
const result = await p.refreshStatus()
if (seq !== confirmSeq) return
applyStatus(result)
```

- `desktop/src/composables/useGitStatus.ts:35-41`：`applyStatus` 无条件覆盖 `status` / `files` / `stagedFiles` / `unstagedFiles` / `stagingSupported`。
- `desktop/src/composables/workspace-git-provider.ts:212-217`（LOCAL）与 `:502-513`（CLOUD）：`refreshStatus` 自身 `catch` 后返回 `emptyStatus(message)`（`{ isGit: false, files: [], stagedFiles: [], unstagedFiles: [], stagingSupported: false, error }`），**不向调用方抛异常**。

### 预期与实际

- 预期：远端确认（fetch）失败时保留首屏本地 `getStatus()` 结果（`isGit=true`、变更清单、暂存区能力），`remoteLoading` 复位；失败原因由 `status.remoteStatusError` / `error` 承载。`useGitStatus.ts:144-147` 的 catch 注释与 `useGitStatus.test.ts:114-124` 均明确要求“远端确认失败保留本地状态，不清空变更清单”。
- 实际：真实 provider 把失败吞成 `emptyStatus`，正常分支执行 `applyStatus(result)` 覆盖本地状态：`isGit` 变 false、`files` / `stagedFiles` / `unstagedFiles` 清空、`stagingSupported` 变 false、`error` 反被赋为“刷新 Git 远端状态失败”。`catch` 分支只在 provider 抛异常时命中，真实请求路径永远不进。
- 触发路径：Git 管理器大 Tab 首屏加载成功 → 进入 `loadWithRemoteConfirmation()` → 本地 `refresh()` 读到 `isGit=true` 与变更清单 → `refreshStatus()` 发起 fetch 时网络/远端/接口失败 → provider 返回 `emptyStatus` → 状态被清空；页面表现成“工作区不是 Git 仓库”，与注释期望相反。

### 复现用例

`desktop/src/logic-bug-review-2026-12-29.git-status.test.ts`（已转正），使用真实 `createCloudGitProvider('1')` + mock `api.get` 成功、`api.post` reject：

- `refreshStatus 返回 emptyStatus 时保留本地 isGit 与变更清单，并展示失败原因`

修复前的真实失败输出（保留供追溯）：

```text
FAIL ... > refreshStatus 返回 emptyStatus 时保留本地 isGit 与变更清单
AssertionError: expected false to be true // Object.is equality
 ❯ src/logic-bug-review-2026-12-29.git-status.test.ts:50:35  // expect(s.status.value?.isGit).toBe(true)
```

### 去重说明

`docs/code-review` 中 `useGitStatus` 命中项均为竞态/重复刷新/切仓旧文件树/`remoteStatusError` 展示问题，没有“provider 返回 emptyStatus 清空本地状态”的结论；现有 `useGitStatus.test.ts:114-124` 只模拟 `refreshStatus` 直接抛异常，漏了真实 provider 的 `catch → emptyStatus` 契约。

### 修复方向

`loadWithRemoteConfirmation` 在 `result.error` 时不要整体 `applyStatus`（保留本地状态、把远端确认错误合入 `remoteStatusError` / `error`），或让 provider 在远端确认失败时抛错由现有 catch 兜住；两条路径统一成“失败不覆盖本地清单”的契约。

---

## BUG-5：`mao agent update` 覆盖型列表参数传空串被 `parseCsv` 吞掉，三个绑定列表无法清空、git 域四态无法表达

### 代码位置

- `skills/mao-cli/lib/commands/agent.js:35-42,56-63`：

```js
const skillNames = parseCsv(optionalString(flags, 'skill-names'));
const mcpServerIds = parseCsv(optionalString(flags, 'mcp-server-ids'));
const httpToolIds = parseCsv(optionalString(flags, 'http-tool-ids'));
const gitAllowedDomains = parseCsv(optionalString(flags, 'git-allowed-domains'));
...
if (skillNames !== undefined) body.skillNames = skillNames;
```

- `skills/mao-cli/lib/args.js:187-193`：

```js
function parseCsv(value) {
  if (value === undefined || value === null || value === '') return undefined;
  ...
}
```

- 对照同文件 `parseVisibleRoleIds`（`agent.js:72-79`）：显式处理空串返回 `[]`；文档 `skills/mao-cli/reference/agent.md:176,220` 写 `--visible-role-ids ''` = 恢复全员可见，且 `--skill-names` / `--mcp-server-ids` / `--git-allowed-domains` 均声明为「覆盖」。后端 `backend-ts/src/agent/agent.service.ts:223-231,243-246` 已支持三项绑定用空数组清空（`skillNames.length === 0 ? null : JSON.stringify(...)`）；`gitAllowedDomains` 是四态（`agent.routes.ts:105-109` 注释：`undefined`=不修改、`null`=清空/未配置、`[]`=显式禁止注入、非空=白名单），清空应下发 `null`，`[]` 反而会禁止注入。
- 同仓已有空串清空的同类处理先例：`pref.js:145-163` 为 `--folded-groups ''` 单独拆分 `parseCsv`（注释写明 `parseCsv` 空串返回 `undefined` 表达不了清空）。

### 预期与实际

- 预期：PATCH 覆盖语义下，`--skill-names ''` / `--mcp-server-ids ''` / `--http-tool-ids ''` 应下发空数组（服务端存 NULL 清空绑定）；`--git-allowed-domains ''` 按四态应下发 `null`（清空/未配置，跟随全局策略）而不是 `[]`；至少都不能静默忽略。
- 实际：
  - `mao agent update --id 1 --skill-names '' --description 'x'` 请求体只有 `{"description":"x"}`，`skillNames` 被静默跳过，已绑定技能保持原样；
  - 只传 `--skill-names ''` 时抛 `请至少提供一个更新字段`；
  - `--mcp-server-ids ''`、`--http-tool-ids ''` 同样失效；`--git-allowed-domains ''` 也被吞，无法下发 `null` 清空（`parseCsv(',')` 能旁路产出 `[]`，但那是显式禁止注入且未文档化）。
- 触发路径：用户按 CLI「显式空串=清空」约定清空列表字段 → `optionalString` 得到 `''` → `parseCsv('')` 返回 `undefined` → body 不设该键 → PUT 请求原值不变。

### 复现用例

`skills/mao-cli/test/logic-bug-review-2026-12-29-agent-clear-fields.test.js`（已转正，stub `global.fetch` 抓请求体；复核已把 `gitAllowedDomains` 的期望由 `[]` 更正为 `null`）：

- `agent update：三个绑定列表空串应下发空数组，git-allowed-domains 空串应下发 null`
- `agent update：仅传 --skill-names 空串应可清空，而非报“请至少提供一个更新字段”`
- 对照：显式非空列表仍正常解析并发送

修复前的真实失败输出（保留供追溯）：

```text
not ok 1 - agent update：三个绑定列表空串应下发空数组，git-allowed-domains 空串应下发 null
  --skill-names '' 未进入请求体 body={"description":"x"}
not ok 2 - agent update：仅传 --skill-names 空串应可清空...
  请至少提供一个更新字段
```

### 去重说明

`2026-11-27-mao-cli-api-coverage-audit.md` 只记录这些参数曾“缺失，已补齐”，未涉及空串清空语义；`2026-11-22-logic-bug-review-01.md` 的 `parseCsv` 命中是桌面端另一处拖尾空行问题，与 CLI `agent update` 无关。复核未发现重复项。

### 修复方向

为 PATCH 覆盖型列表参数单独解析（参考 `parseVisibleRoleIds` 与 `pref.js:145-163`）：显式传入空串时，三个绑定字段得到 `[]`、`gitAllowedDomains` 得到 `null`；未传保持 `undefined`（不改）；`parseCsv` 保持查询/筛选语境原语义，或增加 `parseCsvPreserveEmpty` 选项。若还需支持「显式禁止注入 `[]`」，需为 `--git-allowed-domains` 定义独立语法并同步文档。

---

## BUG-6：`--enabled` 非严格布尔解析，`TRUE` / `yes` / `2` 被静默变成 `false`

### 代码位置

- `skills/mao-cli/lib/commands/http-tool.js:101-104`：

```js
const enabledRaw = requireFlag(flags, 'enabled', 'enabled');
const enabled = enabledRaw === 'true' || enabledRaw === '1' || enabledRaw === true;
```

- `skills/mao-cli/lib/commands/mcp.js:82-86`（`preferences-set`）：同一写法。
- 帮助文案 `http-tool.js:25` / `mcp.md:40` 声明 `--enabled true|false`；同仓 `args.js:167-173` 的 `optionalBoolean` 只接受 `true/false/1/0`，非法值抛 `参数 --enabled 必须是 true/false`。

### 预期与实际

- 预期：非法布尔输入应按统一参数校验明确报错（或按大小写不敏感接受为 true），绝不能静默折算成关闭状态执行破坏性写操作。
- 实际：`enabledRaw` 是 `requireFlag` 返回的字符串，`=== true` 永远为假；`TRUE` / `yes` / `2` 全部落入 `false`：
  - `mao http-tool set-enabled --id 7 --enabled TRUE` → `PUT /admin/http-tools/7/enabled {"enabled":false}`，静默停用工具；
  - `mao mcp preferences-set --server-id 3 --enabled YES` → `PUT /mcp-servers/preferences {"items":[{"serverId":3,"enabled":false}]}`，静默关闭偏好。
- 触发路径：用户按 shell 习惯输大写 `TRUE` 或 `yes`，命令成功返回、状态却朝相反方向改变。

### 复现用例

`skills/mao-cli/test/logic-bug-review-2026-12-29-boolean-enabled.test.js`（已转正，stub fetch）：

- `http-tool set-enabled：--enabled TRUE/yes/2 不得静默变成 false`
- `mcp preferences-set：--enabled TRUE/YES/2 不得静默变成 false`
- 对照：`true/1/false/0` 四种合法输入仍按布尔值发送

修复前的真实失败输出（保留供追溯）：

```text
not ok 1 - http-tool set-enabled：--enabled TRUE/yes/2 不得静默变成 false
  http-tool(TRUE) 把非法输入静默折算成了 enabled=false
not ok 2 - mcp preferences-set：--enabled TRUE/YES/2 不得静默变成 false
  mcp(TRUE) 把非法输入静默折算成了 enabled=false
```

### 去重说明

`docs/code-review` / `docs/issues` 检索 `preferences-set|set-enabled|enabledRaw` 无命中；既有 `agent-cli/test/mao-cli-global-bool-flags.bugcheck.spec.ts` 针对全局 `--raw/--json` 的 `Boolean('false')` 问题（已修），代码路径与这两处命令不同。

### 修复方向

两处改用 `optionalBoolean(flags, 'enabled')`（缺失时给出中文必填错误），与 `args.js` 统一口径：只接受 `true/false/1/0`，其它输入抛错；若要宽松兼容，则仅接受大小写 `true/false`，不得把未知值当 false。

---

## BUG-7：选区引用截断/摘要按 UTF-16 码元硬切，拆开 emoji 代理对产生孤立代理

### 代码位置

- `desktop/src/utils/selection-quote.ts:46-52`（`capReplyQuote`）：

```ts
const slice = normalized.slice(0, REPLY_QUOTE_MAX_CHARS)
const newlineAt = slice.lastIndexOf('\n')
const cut = newlineAt > 0 ? slice.slice(0, newlineAt).replace(/\n+$/, '') : slice
```

- `desktop/src/utils/selection-quote.ts:146-149`（`summarizeQuote`）：`flat.slice(0, max)`。
- 仓库已有 `clipByCodePoints`（`desktop/src/utils/clip.ts` / `utf8.ts` 口径）并在同仓多处修复同类问题，此处未使用。

### 预期与实际

- 预期：截断文本不得包含孤立代理项（lone surrogate），切点应按码点回退 1 个码元；序列化进消息文本后不应出现 U+FFFD 乱码。
- 实际：
  - `capReplyQuote('a'.repeat(1999) + '🎉' + 'b'.repeat(10))` 的 `slice(0, 2000)` 保留高代理、丢掉低代理，返回 `truncated: true` 且文本末尾是孤立高代理；随后 `serializeReplyQuotes` 写入待发送消息。
  - `summarizeQuote('a'.repeat(79) + '🎉', 80)` 同样在 80 码元边界切出孤立高代理，气泡/队列摘要显示乱码。
- 触发路径：用户选中包含 emoji 的长回复（>2000 码元）或长引用摘要（>80 码元），且 emoji 恰好跨过截断边界即触发。

### 复现用例

`desktop/src/logic-bug-review-2026-12-29.selection-quote.test.ts`（已转正）：

- `capReplyQuote 在 2000 码元边界切到 emoji 时不产生孤立代理`
- `summarizeQuote 在 80 码元边界切到 emoji 时不产生孤立代理`
- 对照：纯 ASCII 截断仍按原上限工作

修复前的真实失败输出（保留供追溯）：

```text
FAIL ... > capReplyQuote 在 2000 码元边界切到 emoji 时不产生孤立代理
AssertionError: expected true to be false // Object.is equality
 ❯ src/logic-bug-review-2026-12-29.selection-quote.test.ts:20:43
FAIL ... > summarizeQuote 在 80 码元边界切到 emoji 时不产生孤立代理
AssertionError: expected true to be false // Object.is equality
 ❯ src/logic-bug-review-2026-12-29.selection-quote.test.ts:25:42
```

### 去重说明

`docs/code-review` 仅命中 2026-11-25 文档对 p2p 引用段落切分的旁述；与 2026-12-06 BUG-10 / 2026-12-20 BUG-3 的码元硬切同族但指向 `subagentList.ts`、`sidebarVisual.ts`、admin `toolDisplay.ts`，本文件 `selection-quote.ts:49-52,149` 是未被覆盖的新位置；现有 `selection-quote.test.ts` 只用纯 ASCII 2000/2001 字符串，未覆盖 emoji 边界。

### 修复方向

两处改用已有按码点（UTF-16 代理对安全）截断工具，或对 `slice` 结果检查 `charCodeAt(end - 1)` 落在高代理区时回退 1 个码元；`summarizeQuote` 截断后保持追加 `…` 的行为。

---

## 二次复核结论（2026-12-29）

逐条重读源码、对照同族已修实现与后端/CLI 契约并重跑 7 组复现锚点。**7 条均真实存在且具备修复价值，全部保留，无移除项**；不存在「代码路径不成立」或「触发条件苛刻/影响有限到不值得修」的条目，因此未删除任何锚点文件。逐条判定：

- BUG-1 保留（高）：同格式的 backend / agent-cli 两处已按 `oldSuffix + 1` 修复并写明注释，Electron 是漏改的第三处，插入分支可稳定复现。
- BUG-2 保留（中）：backend 同名工具已改 `rg --json` 并在注释点明同类问题，Electron 的文本解析对含冒号上下文行必然误判；rg 分支还完全丢弃上下文，`context_lines` 能力与 Node 回退不等价，修复时应补齐上下文字段并扩锚点。原「返回结构必须含上下文」表述已收窄为锚点最低契约 + 修复方向。
- BUG-3 保留（中）：状态接口允许写 `null`（缺省也落 `null`），且有 `user.repository` 启用筛选、`isActiveAccount`、admin 用户表单一致的活跃口径；`addMember`/`searchCandidates` 漏掉 `NULL`。原「SSO/ECP 默认 NULL」依据已更正为当前可达来源（状态接口置空/存量）。
- BUG-4 保留（中）：真实 provider 以 `emptyStatus` 吞掉请求失败，与 `useGitStatus` 注释/既有测试的「失败保留本地状态」契约相反，触发路径为 Git 管理器 Tab 首屏确认失败。
- BUG-5 保留（中）：三项绑定列表空串清空被 `parseCsv` 吞掉，`--git-allowed-domains ''` 连四态中的 `null` 清空都无法表达；复核更正了 `gitAllowedDomains` 期望（`null` 而非 `[]`）并同步锚点。
- BUG-6 保留（中）：`requireFlag` 返回字符串使 `=== true` 恒假，`TRUE` / `yes` / `2` 等非法输入被静默折算为 `false` 执行反向写操作，同仓 `optionalBoolean` 已有一致校验。
- BUG-7 保留（中低）：引用截断与摘要直接 `slice`，emoji 跨边界时在气泡/队列摘要及待发送消息文本中留下孤立代理；同仓已有 `clipByCodePoints` 可直接复用，修复成本极低。

---

## 修复记录（2026-12-29）

7 条均已按「修复方向」落地，复现锚点全部去掉 expected-failure 标记并转正：

- BUG-1 `desktop/electron/fileChangeDiff.cjs`：尾部上下文起点改为 `Math.max(prefix, oldSuffix + 1)`，与 backend / agent-cli 已修实现对齐。
- BUG-2 `desktop/electron/localSearch.cjs`：rg 分支改用 `--json` 解析（`parseRgJsonOutput`），按事件区分 match / context，并把上下文归入相邻命中的 `context_before` / `context_after`；删除歧义的文本行解析 `parseRgLine` 并更新既有单测。
- BUG-3 `backend-ts/src/shared-workspace/shared-workspace.service.ts` / `shared-workspace.repository.ts`：`addMember` 改用 `isActiveAccount`（仅 `status===0` 停用），候选人查询改为 `(status = 1 OR status IS NULL)`。
- BUG-4 `desktop/src/composables/useGitStatus.ts`：远端确认返回 `error` 或抛错时保留本地状态，仅把失败原因写入 `status.remoteStatusError` 并复位 `remoteLoading`。
- BUG-5 `skills/mao-cli/lib/commands/agent.js`：覆盖型列表参数显式空串不再被 `parseCsv` 吞掉——三个绑定字段下发 `[]`，`gitAllowedDomains` 下发 `null`；裸 flag 明确报错。
- BUG-6 `skills/mao-cli/lib/commands/http-tool.js` / `mcp.js`：`set-enabled` 与 `preferences-set` 改用 `optionalBoolean`，非法布尔值明确报错，缺失 `--enabled` 按必填报错。
- BUG-7 `desktop/src/utils/selection-quote.ts`：`capReplyQuote` / `summarizeQuote` 改用已有 `clipByCodePoints`，不再拆开代理对。

## 验证与回归记录

修复后回归命令与结果（全部通过，退出码 0）：

```text
cd desktop && node --test electron/logic-bug-review-2026-12-29-file-change-diff.test.cjs electron/logic-bug-review-2026-12-29-local-search.test.cjs
# tests 4 / # pass 4 / # fail 0 / # todo 0

cd skills/mao-cli && node --test test/logic-bug-review-2026-12-29-agent-clear-fields.test.js
# tests 3 / # pass 3 / # fail 0 / # todo 0

cd skills/mao-cli && node --test test/logic-bug-review-2026-12-29-boolean-enabled.test.js
# tests 3 / # pass 3 / # fail 0 / # todo 0

cd backend-ts && npx vitest run src/logic-bug-review-2026-12-29.shared-workspace-status.spec.ts
# Test Files 1 passed (1), Tests 3 passed (3)

cd desktop && npx vitest run src/logic-bug-review-2026-12-29.git-status.test.ts src/logic-bug-review-2026-12-29.selection-quote.test.ts
# Test Files 2 passed (2), Tests 4 passed (4)
```

广覆盖验证：

```text
desktop/electron 全量 node --test electron/*.test.cjs → # tests 455 / # pass 452 / # fail 0 / # skipped 3
skills/mao-cli 全量 npm test → # tests 75 / # pass 75 / # fail 0
desktop 定向 vitest（新锚点 + useGitStatus.test.ts + selection-quote.test.ts）→ Test Files 4 passed (4), Tests 41 passed (41)
backend-ts npm run build → exit 0
desktop npm run build（vue-tsc -b + vite build + main chunk / dynamic import 校验）→ exit 0
```

## 覆盖度与边界

- 已确认并补齐回归用例：Electron 文件变更 diff、Electron 本地搜索 rg 上下文、backend 共享工作区三态、desktop Git 状态远端确认、mao-cli agent 清空参数、mao-cli/http-tool/mcp 布尔参数、desktop 引用截断代理对。二次复核确认 7 条均保留、无移除项；复核更正了 BUG-2/3/5 的表述并同步了 BUG-5 锚点期望（`gitAllowedDomains` 空串应为 `null`）。
- 7 条已全部修复，原锚点去掉 `it.fails` / `{ todo: true }` 后全部通过并转为普通回归用例；上文各条「修复前真实失败输出」仅保留作历史证据。
- 其他已巡检但未保留为缺陷的区域（供后续轮次参考）：`desktop/electron/localWorkspaceWrite.cjs`、`shared/contracts` 大部分纯函数、`sdk/embed`、`android` 配置归一化与既有测试覆盖较密模块；`signal/watcher.service.ts` 退避公式与设计文案存在口径歧义，未作为确证 BUG 列入。

