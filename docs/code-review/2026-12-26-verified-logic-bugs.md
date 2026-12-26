# 2026-12-26 逻辑 BUG 评审与测试验证

- 日期：2026-12-26
- 范围：backend-ts（飞书触发进度卡链路）、desktop（任务面板交互、设置页、剪贴板）、agent-cli（daemon 执行链、local 工具）、skills/mao-cli（signal-watcher、http、auth-store）、scripts/android（build-apk 清单生成），并对照 `docs/plan` 技术方案、`shared/contracts` 与既有评审文档去重。
- 验证环境：Node `v22.22.2`；backend-ts Vitest `v3.2.4`；desktop Vitest `v4.1.10`；agent-cli Vitest；skills/mao-cli `node --test`。
- 结论：以下 9 个问题全部用真实运行的复现测试证实（测试因所述缺陷按预期失败，对照组通过），并已全部修复；原复现锚点已转正为普通回归用例（vitest 去 `it.fails`、node:test 去 `{ todo: true }`），不影响 CI 通过。
- 复核：原评审 11 条，逐条重读代码与触发路径后确认问题均真实存在，移除 2 条修复价值不高的条目（原 BUG-10、BUG-11，见文末「复核移除」），保留 9 条；随后按「修复方向」逐条修复并转正回归用例，详见「修复记录」。各 BUG 条目中的「复现锚点」与 `it.fails` / `{ todo: true }` 描述为修复前证据，当前测试文件均已转正为普通回归用例。
- 与已有文档的关系：不重复 `2026-12-24-verified-logic-bugs.md`（收藏旁路实体 / fetchMyDevices / 设备工作区竞态 / 收藏在途覆盖 / 远程设备绑本机目录 / JSON_FIELD 键序 / 302）、`2026-12-23`、`2026-12-20` 三份近文，以及 2026-08 至 2026-12 各月逻辑评审；同族漏网位置在每条的「去重说明」里写明。

---

## 结论摘要

| # | 模块 | 严重度 | 位置 | 问题 | 验证结果 |
|---|------|--------|------|------|----------|
| 1 | agent-cli daemon | 高 | `local/approval.ts:120-130` | daemon（`local --serve`）仍过工作区信任门禁，空 `trustedWorkspaces` 时所有工具被拒，`--yolo` 不能豁免，违背 12-23 方案「daemon 不做信任限制」 | `expected '<<no tool_result; tool_error=["已拦截：工作…' to contain 'hi-from-daemon'` |
| 2 | backend 飞书 | 高 | `feishu/run-progress-adapter.ts:136` | 触发进度卡按钮鉴权主体写 union_id，回调按 open_id 比对，属主本人也点不了「取消任务/重试」 | `expected '仅消息发送者可操作' to be '正在取消任务'` |
| 3 | android 发布 | 中高 | `android/build-apk.sh:210` | changelog 文本未转义写进 `android-latest.json`，文案含双引号即非法 JSON；当前版本 0.0.546 已满足触发条件 | `Unexpected token g in JSON at position 4139`（对照 0.0.543 合法） |
| 4 | desktop 任务栏 | 中 | `TaskIndexPanel.vue:1404,976` | 过滤命中但仅在旁路表的会话，右键/行内「归档」「编辑标题」静默无效（0 请求、无提示） | `expected "wrap" to be called with arguments: [ '/sessions/77/archive' ]`（calls: 0）等 3 条 |
| 5 | backend 飞书 | 中 | `feishu/run-progress-adapter.ts:187-190` | 触发卡 FAILED 终态无条件删活跃映射，失败卡「重试」恒回「任务已更新，此卡片已失效」 | `expected '任务已更新，此卡片已失效' to be '已开始重试'` |
| 6 | mao-cli 哨兵 | 中 | `commands/signal-watcher.js:277` | `--probe-type SCRIPT` 把共用的 `--json-path` 当非生效侧丢弃：SCRIPT+JSON_FIELD 无法创建、update 静默不改 | `Actual message: "JSON_FIELD 模式必须填写提取路径（--json-path）"`；`expected 'data.price'` actual `undefined` |
| 7 | desktop 任务栏 | 中低 | `TaskIndexPanel.vue:1525,1351` | 全局 Esc 回退双消费两处：弹窗在场时按 Esc 取消确认框连带丢多选/退层；分组重命名输入的 Esc 顺带退出折叠页 | `expected false to be true`、`expected null not to be null`、`expected "vi.fn()" to not be called` |
| 8 | desktop 剪贴板 | 中低 | `DevicesView.vue:188`、`SignalCheckDrawer.vue:702` | 裸调 `navigator.clipboard`，http://IP 访问下复制必失败，不走全站统一的 execCommand 回退 | `expected "vi.fn()" to be called with arguments: [ 'copy' ]`（calls: 0） |
| 9 | mao-cli http | 中低 | `lib/http.js:122` | `--timeout-ms` 在响应头到达即撤销，body 读取无超时，可永久挂起 | `actual: 'pending'`（timeoutMs=150，2s 后未决） |

---

## BUG-1：daemon（`local --serve`）仍过工作区信任门禁，空 `trustedWorkspaces` 时所有工具被拒

### 代码位置

- `agent-cli/src/local/approval.ts:120-130`（`evaluateHardGates` 的信任判定）
- `agent-cli/src/local/executor.ts:455-461`（`onToolExecute` 的 deny 分支：回 `tool_approval` + `failTool`）
- `agent-cli/src/commands/local.ts:90`（`buildDaemonApprovalPolicy(cfg)` 产出的 `ApprovalPolicy` 没有任何 daemon 标记）、`:115-125`（`LocalExecutor` 以 `workspacePolicy: 'session'` 构造）
- `agent-cli/src/local/trust.ts:16-20`（`isWorkspaceTrusted` 只读 `trustedWorkspaces`）；`local/paths.ts:88-96`（`ensureDefaultWorkspace` 只建目录、不写信任表）；`addTrustedWorkspace` 唯一调用点是交互式 `--local` 的信任询问（`trust.ts:62`）

```ts
// approval.ts:121-130
if (!trust.isWorkspaceTrusted(req.workspace)) {
  return {
    action: 'deny',
    reason:
      `已拦截：工作区未信任\n` +
      `  目录: ${req.workspace ?? '(空)'}\n` +
      `  下一步: 在本目录运行 mao-agent --local 并输入 y，…--yolo 不能豁免此项。`,
    exitApproval: true,
  };
}
```

### 预期（及依据）

`docs/plan/2026-12/2026-12-23-user-local-device-management-technical-design.md`：

- §6（:255-263）「需求方定案：daemon 不做信任限制……启动时不再调用 `ensureWorkspaceTrusted`。未写入 `trustedWorkspaces` 也可以 `local --serve`」
- D10（:40）「移除 `mao-agent local --serve` 的信任机制」；:271「`--yolo` 文案里『仍不豁免工作区信任』对 daemon 不再适用」
- 验收项 10（:306）「新版 `local --serve` 在空 `trustedWorkspaces`、且 cwd 不是默认目录祖先时仍能启动，**并能执行默认目录会话的工具**」

### 实际行为

启动侧按 D10 改掉了（不再要求信任、`--workspace` 不当信任根），但**工具执行侧**的硬门禁没跟：`evaluateHardGates` 对每次 `tool_execute` 无条件读 `trustedWorkspaces`。纯 daemon 机器（从不跑交互式 `--local`）该列表永远为空——`ensureDefaultWorkspace` 只 `mkdir`，全 CLI 只有交互式信任询问会写信任表。结果是方案的核心场景（远程在 daemon 设备上新建 LOCAL 任务）在工具执行阶段整体失败：`read_file` / `shell` / MCP 启动全部回「已拦截：工作区未信任…」，且报错指引的补救动作（跑交互式 `--local` 输 y）恰好是 daemon 场景里不存在的操作。`file_op_request` 不走这条链，所以文件树能浏览、工具全失败，更难排查。

既有测试为何没抓到：`test/local-daemon.spec.ts:54` 只覆盖验收项 10 的前半（空信任表能启动）；执行用例（:88）预置了 `trustedWorkspaces: [dir]`。

### 复现锚点

`agent-cli/test/logic-bug-review-2026-12-26-daemon-trust.spec.ts`（mock WS 服务器 + 真实 `cmdLocal` + 真实 `LocalExecutor`，`os.homedir` 打桩到临时目录）：

- `it.fails('空 trustedWorkspaces（从未跑过交互式 --local 的机器）：daemon 仍应能执行会话工具')`
- 对照 `it('会话工作区已在 trustedWorkspaces 时，daemon 能执行工具并回 tool_result')`

验证期（改锚点前，普通 `it`）真实失败输出：

```text
AssertionError: expected '<<no tool_result; tool_error=["已拦截：工作…' to contain 'hi-from-daemon'
Received: "<<no tool_result; tool_error=["已拦截：工作区未信任\n  目录: /var/folders/…/mao-audit-default-ws-NtSypf\n  下一步: 在本目录运行 mao-agent --local 并输入 y，或把该路径写入 ~/.mao/agent-cli/config.json 的 trustedWorkspaces。--yolo 不能豁免此项。"]>>"
Tests  1 failed | 1 passed (2)
```

### 去重说明

grep `工作区未信任|isWorkspaceTrusted|evaluateHardGates|trustedWorkspaces|local --serve|信任根`：`2026-12-08-over-defense-review-01.md` 的 OD-26 是 `local --serve` 参数校验死代码，另一问题；`repro/2026-10-29…` README 只是测试打桩说明。daemon 信任门禁误伤执行链此前无报告。

### 修复方向

`ApprovalPolicy` 增加 daemon 模式标记（如 `workspaceTrustExempt`），`evaluateHardGates` 在该模式下跳过信任判定（默认拒绝清单保留），由 `buildDaemonApprovalPolicy` 置位；或按方案 §6 以「服务端下发的会话 workspace」为唯一边界重审该判定。

---

## BUG-2：飞书触发进度卡按钮鉴权主体是 union_id，回调按 open_id 比对，属主本人也操作不了

### 代码位置

- 写入侧：`backend-ts/src/feishu/run-progress-adapter.ts:101-103`、`:108-112`（`senderUnionId` 取自 `feishu_binding.union_id`）、`:136`（`cancelAction = { …, sender: target.senderUnionId, … }`，按钮 value 与 PATCH 卡都用它）、`:164`（以 `senderOpenId` 列名落库 `feishu_progress_card`）
- 比对侧：`backend-ts/src/feishu/card-action.service.ts:221-224`（取消）、`:253-255`（点踩）、`:292-294`（重试）、`:327-330`（提问表单）——全部 `event.operator?.open_id !== action.sender → '仅消息发送者可操作'`
- 入站对照：`backend-ts/src/feishu/event-normalizer.ts:14-15`（`senderId` 取 `sender_id.open_id`，`senderUnionId` 是另一字段）、`feishu-cards.ts:212`（入站卡 `sender: context.senderId`，即 open_id）

```ts
// run-progress-adapter.ts:136
const cancelAction = { sessionId: ctx.sessionId, sender: target.senderUnionId, botId: target.botId };
// card-action.service.ts:221-223
const operatorOpenId = event.operator?.open_id;
if (operatorOpenId == null || operatorOpenId !== action.sender) {
  return { toast: { type: 'error', content: '仅消息发送者可操作' } };
}
```

### 触发链

飞书会话挂定时任务 / 信号哨兵 / 子代理结果回传 → `FeishuRunProgressAdapter.create` 发触发进度卡，按钮 `value.sender = 属主 union_id`（`on_…`）→ 属主在飞书点「取消任务」→ `card.action.trigger` 回调 `operator.open_id`（`ou_…`）与 `sender` 比对 → 两套 ID 空间永不相等 → 恒回「仅消息发送者可操作」，`cancelRunning` 不会执行。「取消任务」是该卡唯一的停止入口，只能改用 `/stop` 文本命令。

### 预期（及依据）

方案 `docs/plan/2026-12/2026-12-19-channel-triggered-progress-card-technical-design.md` §6.2（:210）「触发卡的 `senderOpenId` 从原绑定用户解析」；`card-action.service.ts:79` 注释「按钮仅原发送者可操作（open_id 比对）」。即属主本人必须能点。

提交考古：`12a0efe8`（2026-12-19「触发进度卡评审修复」）把 sender 从空补成 union_id，只解决了「按钮不渲染」，没有核对比对侧的 ID 类型——从「点击无回执」变成了「恒被拒」。

### 复现锚点

`backend-ts/src/logic-bug-review-2026-12-26-feishu-card-auth.spec.ts`（真实 `FeishuRunProgressAdapter` 建卡 → 抓按钮 value → 真实 `FeishuCardActionService.handle`）：

- `it.fails('触发卡：属主本人在飞书点「取消任务」应可取消（实际被判「仅消息发送者可操作」）')`
- 对照 `it('按钮 sender 为属主 open_id（入站卡口径）时，属主可取消')`

验证期真实失败输出：

```text
AssertionError: expected '仅消息发送者可操作' to be '正在取消任务' // Object.is equality
Expected: "正在取消任务"
Received: "仅消息发送者可操作"
Test Files  1 failed (1)   Tests  1 failed | 1 passed (2)
```

### 去重说明

grep `触发进度卡|触发卡|run-progress-adapter|senderUnionId` 于 docs/code-review：0 命中（`senderUnionId` 的既有命中是 2026-08 私聊 projectKey，根因不同）。`仅消息发送者可操作` 唯一命中是 2026-09-28 的需求描述，非缺陷报告。

### 修复方向

按钮 value 与 `feishu_progress_card.sender_open_id` 落库都应使用属主的 **open_id**（绑定查询只给了 union_id，需要按 user_id 解析 open_id，或在回调侧做 union→open 换算）；同链路的钉钉触发卡（`dingtalk/run-progress-adapter.ts`）按 `dingtalk_binding.userid` 解析，比对侧用的是 userid，口径本身一致，但建议同测。

---

## BUG-3：`build-apk.sh` 把 changelog 未转义写进 `android-latest.json`，当前版本即产出非法 JSON

### 代码位置

- `android/build-apk.sh:202`（`CHANGELOG=$("$CHANGELOG_EXTRACT" apk-ota-text "$VERSION_NAME" "$CHANGELOG_FILE")`）、`:205-214`（heredoc `"changelog": "$CHANGELOG"`）
- 文本来源：`scripts/changelog-extract.sh apk-ota-text`（无「安卓原生」小节时回退全部前端条目，原样拼接）
- 消费方：`desktop/src/composables/useVersionCheck.ts:324`（`resp.json()`，安卓 OTA 检查）；`backend-ts/src/release/release.service.ts:107-112`（`parseManifest` 的 `JSON.parse`）与 `:347`（`remove` 的引用检查）

```bash
cat > "$RELEASES_DIR/android-latest.json" <<ENDJSON
{
  "versionCode": $VERSION_CODE,
  ...
  "changelog": "$CHANGELOG",
  ...
}
ENDJSON
```

### 触发链与现状

OTA 文案含 ASCII 双引号 / 反斜杠即非法 JSON。当前 HEAD 的最新版本 **0.0.546 的回退文案含 4 个双引号**（`role="group"`、`aria-label="执行位置"`），此刻跑 `build-apk.sh` 即触发；对照版本 0.0.543（有「安卓原生」小节、无引号）产出合法 JSON。后果：该版本安卓端 OTA 检查进 catch 恒为 `error`（用户收不到更新提示）；发布服务的 `parseManifest` 吞掉解析异常返回空 refs，删除保护对 APK 的清单引用失明。

### 复现锚点

`backend-ts/src/logic-bug-review-2026-12-26-build-apk-manifest.spec.ts`（按内容定位抽出脚本真实 heredoc 块，在临时目录执行，changelog 文本经桩脚本注入；不构建 APK、不碰发布目录；Windows 无 bash 自动跳过）：

- `it.fails('BUG：changelog 含 ASCII 双引号 / 反斜杠时也必须产出合法 JSON…')`
- 对照 `it('不含引号 / 反斜杠的 changelog 产出合法 JSON')`

放在 backend-ts 套件的原因：CI 跑 backend-ts build+test，android/ 无测试工程。

验证期等价复现（对脚本 202-214 行原样抽取执行）的真实输出：

```text
对照 0.0.543：exit=0  RESULT: android-latest.json 是合法 JSON
当前 0.0.546：exit=3  RESULT: android-latest.json 不是合法 JSON -> Unexpected token g in JSON at position 4139
```

### 去重说明

`2026-12-10-verified-logic-bug-review-01.md` BUG-1/2 是 `latest-linux.yml` 不在清单白名单与 Linux 扩展名，根因不同；grep `build-apk|android-latest|apk-ota-text` 无其它命中。

### 修复方向

heredoc 改用 node 生成 JSON（`node -e 'console.log(JSON.stringify({...}))'`）或对 `$CHANGELOG` 做 JSON 转义后再插值；同时在 `release.service.parseManifest` 给解析失败一个显式告警（当前吞异常），避免下次静默。

---

## BUG-4：过滤命中但仅在旁路表的会话，归档与改名静默无效

### 代码位置

- 缺陷点 1：`desktop/src/components/task/TaskIndexPanel.vue:1404-1406`（`doArchive`，右键「归档」与行内「确认归档」`confirmArchive:2498-2502` 都走它）
- 缺陷点 2：`:976-982`（`menuEditTitle`）
- 数据根因：`desktop/src/stores/session/list.ts:378`（`ensureFilterEntities` 只写 `filterEntities` 旁路表）、`:396`（`getSessionEntity` 只读主实体表）
- 组件内既有同口径（预期依据）：`menuSessionEntity:1016-1018` 与 `menuToggleFavorite:1027-1034` 均为 `getSessionEntity(id) ?? findFilterEntity(id)`，归档/改名两处漏掉同一兜底

```ts
async function doArchive(id: string) {
  const entity = sessionStore.getSessionEntity(String(id))
  if (!entity) return            // ← 旁路表会话：静默 return，0 请求、无提示
  ...
  await sessionStore.archiveSession(id)
}
function menuEditTitle() {
  const id = contextMenu.sessionId
  closeContextMenu()
  if (!id) return
  const session = sessionStore.getSessionEntity(id)
  if (session) startEdit(new MouseEvent('click'), session)   // ← 同类静默
}
```

### 触发链

某工作区会话数超过分组预览窗口 → 进入第二层在搜索框输入关键词 → `/sessions/filter` 命中预览窗口之外的会话，只进旁路表 → 过滤结果行正常渲染（行取值带旁路兜底）→ 右键该行点「归档」（或行内「归档→确认归档」「编辑标题」）→ 主表取不到实体 → 静默无效。界面有入口、点击有响应，但请求不发出、无任何提示，用户只会觉得「任务丢了」。

### 复现锚点

`desktop/src/logic-bug-review-2026-12-26.filter-rows.test.ts`（真实 session store + 真实组件挂载；3 个 `it.fails` + 1 个对照）。验证期真实失败输出：

```text
AssertionError: expected "wrap" to be called with arguments: [ '/sessions/77/archive' ]   // calls: 0 ×2（右键归档、行内确认归档）
AssertionError: expected null to be truthy   // 右键「编辑标题」后行内输入框未出现
Tests  3 failed | 1 passed (4)
```

### 去重说明

同族已知项只有 `2026-12-24-verified-logic-bugs.md` BUG-1（旁路表族）：它覆盖的是「收藏写入后 `{id}` 残缺实体盖掉过滤行」与「右键菜单收藏状态读不到」；grep `doArchive|menuEditTitle|filterEntities|findFilterEntity` 全部 `*.md` 未提及归档/改名。本条是同族第二、三个漏网动作，位置与用户行为均不同。

### 修复方向

`doArchive` / `menuEditTitle` 改用组件既有 `menuSessionEntity(id)`（带旁路兜底）取实体；顺带核对「运行中确认归档」的 `entity.phase` 判断同样吃到兜底。

---

## BUG-5：飞书触发卡 FAILED 终态删掉活跃映射，失败卡「重试」恒回「卡片已失效」

### 代码位置

- 删除点：`backend-ts/src/feishu/run-progress-adapter.ts:187-190`（句柄 `dispose` 无条件 `deleteProgressCard`）
- 触发删除：`backend-ts/src/session/channel-run-progress.ts:485`（`terminal()` 对 COMPLETED/FAILED/CANCELLED 一律 `disposeHandle`，`disposeHandle:456-465` 调 `handle.dispose`）
- 后果点：`backend-ts/src/feishu/card-action.service.ts:298-301`（重试旧卡防护 `isCurrentActiveCard`）+ 装配层 `app-feishu-handler.ts:590-593`（`retryFailed` 查无映射返回 `NO_PROGRESS`）
- 入站对照：`backend-ts/src/app-feishu-handler.ts:429-431`——`onExecutionFinished` 对 `FAILED` 直接 `return`，**保留映射**供失败卡重试；钉钉对照 `dingtalk/run-progress-adapter.ts:161` 的 `dispose` 是空操作（映射保留）

```ts
// feishu/run-progress-adapter.ts:187-190
dispose: () => {
  // 映射清理在终态分支统一做；这里只兜底回收（恢复/异常路径漏清时避免悬挂映射）。
  void this.deps.deleteProgressCard(ctx.sessionId).catch(() => undefined);
},
```

注释自称「终态分支统一做」，但 dispose 是触发卡路径唯一的删除点，且对 FAILED 同样执行。

### 触发链

飞书定时任务 / 哨兵执行失败 → `finishTriggerCard(FAILED)` → `terminal()` → `disposeHandle` → 活跃映射被删 → 失败卡仍渲染「重试」按钮（`buildFeishuProgressCard` 终态透传 `cancelAction`）→ 属主点「重试」→ `isCurrentActiveCard` 查无映射 → 「任务已更新，此卡片已失效」。方案 §9.2（:310）「失败卡重试…通过 active 映射/账本核对」——入站路径的 FAILED 保留映射正是该语义，触发路径漏了。

注意：今天该缺陷被 BUG-2 挡在鉴权之前，线上表现同为「仅消息发送者可操作」；修复 BUG-2 后即暴露。锚点用例把点击者取按钮 `sender`，单独钉住本条。

### 复现锚点

`backend-ts/src/logic-bug-review-2026-12-26-feishu-card-retry.spec.ts`（真实 `ChannelRunProgressService` + 真实 `FeishuRunProgressAdapter` 跑到 FAILED/COMPLETED，内存版映射仓储）：`it.fails('触发卡 FAILED 终态后映射应保留：属主点失败卡「重试」应进入重试流程')` + 对照（COMPLETED 清映射）。验证期真实失败输出：

```text
AssertionError: expected '任务已更新，此卡片已失效' to be '已开始重试'
Expected: "已开始重试"
Received: "任务已更新，此卡片已失效"
```

把映射断言单独跑时：`expected undefined to be 'omd_trigger_card_failed'`（FAILED 后映射确已被删）。

### 去重说明

最近的是 `2026-09-24-dingtalk-channel-review-01.md`（钉钉入站 `afterDelivery('COMPLETED')` 删映射致重试定位不到）——另一处代码、另一场景；grep `deleteProgressCard|disposeHandle|isCurrentActiveCard|handleProgressRetry|feishu_progress_card` 无其它命中。

### 修复方向

对齐入站口径：`terminal()` 对 FAILED 不调 `disposeHandle`（或 `dispose` 不删映射），FAILED 映射由下一次 `begin`/旧卡防护自然覆盖；同时确认点踩按钮在 FAILED 卡上的行为一致。

---

## BUG-6：`mao signal-watcher` 显式 `--probe-type SCRIPT` 时把共用的 `--json-path` 丢弃

### 代码位置

- `skills/mao-cli/lib/commands/signal-watcher.js:275-279`（`isScript` 时 `drop('--json-path')`）、`:434-439`（丢弃后本地校验反而报「必须填写提取路径」）、`:540-541` / `:571-579`（create / update）
- 依据：`skills/mao-cli/reference/signal-watcher.md:72`「共用可选 `--compare-mode`（默认 HASH；SCRIPT 仅 HASH / JSON_FIELD）」、`:177`「脚本契约：…JSON_FIELD=按提取路径取值」；后端 `signal/types.ts:122` `SCRIPT_COMPARE_MODES = ['HASH','JSON_FIELD']`、`watcher.service.ts:1471`「SCRIPT 忽略 url/method/headers/body」（`jsonPath` 不在忽略列表）。引入提交 `7bf69a6c`（2026-11-10 脚本探针参数）。

```js
const jsonPath = optionalString(flags, 'json-path');
if (jsonPath !== undefined) {
  if (isScript) drop('--json-path');   // ← json-path 是两种探针共用字段
  else patch.jsonPath = jsonPath;
}
```

### 实际行为

- create：`mao signal-watcher create … --probe-type SCRIPT --compare-mode JSON_FIELD --json-path data.price` → 字段被丢 → 本地校验 `JSON_FIELD 模式必须填写提取路径（--json-path）`，请求不发，SCRIPT+JSON_FIELD 哨兵无法经 CLI 创建。
- update：`mao signal-watcher update --id 12 --probe-type SCRIPT --json-path data.price` → PUT 体无 `jsonPath` → 后端按「未下发」沿用库值 → 命令成功退出但什么都没改。

### 复现锚点

`skills/mao-cli/test/logic-bug-review-2026-12-26-signal-json-path.test.js`（2 个 `{ todo: true }` + 1 对照；update 用例起本地 HTTP 桩断言 PUT 体）。验证期真实输出：

```text
not ok 2 - create：SCRIPT + JSON_FIELD + --json-path 应带 jsonPath（脚本 stdout 按路径取值）
  Actual message: "JSON_FIELD 模式必须填写提取路径（--json-path）"
not ok 3 - update：--probe-type SCRIPT --json-path 应随 PUT 下发
  expected: 'data.price'   actual: undefined
```

### 去重说明

grep `json-path|jsonPath` 命中的全是后端 / 桌面条目（2026-10-11、10-14、12-24），无 CLI 位置；`drop()` 互斥逻辑本身是 reference 文档承诺的行为（HTTP 侧字段丢弃），错的只是把共用字段也丢了。

### 修复方向

`--json-path` 与 `--compare-mode` 一样按「共用字段」处理（SCRIPT 且显式传值时照常下发）；互斥丢弃仅保留 url / method / headers / body 四个真 HTTP 侧字段。

---

## BUG-7：任务栏全局 Esc 回退双消费（两处同族）

### 代码位置

- 公共链：`desktop/src/components/task/TaskIndexPanel.vue:1525-1528`（`onGlobalKeydown`：document 级 keydown，只要是 Esc 就 `stepBackWithinPanel()`）、`:1541`（挂载）、`:1476-1523`（回退链：多选 → 右键菜单 → 过滤词 → 行内编辑 → 分组详情 → 折叠区 → 聚焦）
- 缺陷 A（弹窗在场）：`doArchive:1407-1418` 的「运行中归档确认」与 `confirmBatchArchive:736-747` 的批量归档确认都弹真实 `ElMessageBox`；Element Plus 关闭弹窗不阻断 Esc 冒泡，同一次 keydown 被面板再消费：批量归档场景 `selecting.value` 还在 → `exitSelectMode()` 勾选全丢；分组第二层场景 `leaveGroup()` 退回工作区列表。与点「取消」按钮（两态都保留）不一致。
- 缺陷 B（重命名输入）：`onGroupRenameKeydown:1351-1359` 的 Esc 只有 `preventDefault`、没有 `stopPropagation`；`cancelGroupRename()` 同步清空 `renamingGroupKey` 后事件冒泡到 document，回退链各层已空 → `:1510-1513` folded 分支 → `leaveFolded():906` 整个折叠页被退出。同组件 `onEditKeydown:2571-2581` 对会话标题重命名的 Esc 明确 `stopPropagation`（注释「重命名输入的 Esc 不冒泡成全局回退」），两条重命名入口口径不一致。

```ts
function onGlobalKeydown(e: KeyboardEvent) {
  if (e.key !== 'Escape') return
  stepBackWithinPanel()      // ← 不区分弹窗/行内编辑是否正在消费这次 Esc
}
```

### 复现锚点

- `desktop/src/logic-bug-review-2026-12-26.esc-message-box.test.ts`（真实 Element Plus，2 个 `it.fails` + 2 个「点取消按钮」对照）
- `desktop/src/logic-bug-review-2026-12-26.group-rename-esc.test.ts`（1 个 `it.fails` + 1 个「标准列表不退层」对照）

验证期真实失败输出：

```text
AssertionError: expected false to be true        // Esc 取消归档确认后 is-detail 丢失（退出了分组第二层）
AssertionError: expected null not to be null     // Esc 取消批量归档确认后 .select-action-bar 消失（勾选全丢）
AssertionError: expected "vi.fn()" to not be called at all, but actually been called 1 times
    Array [ "standard" ]                          // 折叠页里 Esc 取消重命名，listMode 被改成 standard
```

### 去重说明

grep `stepBackWithinPanel|onGlobalKeydown|全局回退|逐层回退` 0 命中；`2026-09-26-task-group-rename-review-*` 覆盖重命名输入框的 focus/Enter/blur，未涉及 Esc 冒泡；`2026-10-26-session-list-navigation-review*` 只验证无弹窗时的 Esc 逐层回退。

### 修复方向

`onGlobalKeydown` 先探测弹窗在场（`document.querySelector('.el-message-box, .el-overlay')` 或 Element Plus 的实例注册）直接 return；`onGroupRenameKeydown` 的 Esc 补 `stopPropagation()`（与 `onEditKeydown` 同口径）。

---

## BUG-8：设置页复制按钮裸调 `navigator.clipboard`，http://IP 访问必失败

### 代码位置

- `desktop/src/views/settings/DevicesView.vue:186-194`（`copyDeviceId`）
- `desktop/src/views/settings/SignalCheckDrawer.vue:700-711`（组件内私有 `copyText`，`:145/219/290/308/341` 五处复制按钮都走它）
- 统一口径（预期依据）：`desktop/src/utils/clipboard.ts:1-11` ——「`navigator.clipboard` 仅在安全上下文（HTTPS / localhost / file）可用，通过 http://IP:端口 访问时不可用，这里回退到 `document.execCommand('copy')`」，全站 25+ 组件在用；同口径注释另见 `OpenApiView.vue:600`、`TerminalPanel.vue:626`
- 同族未测位置（读码确认，同一根因）：`views/docs/DocsView.vue:220`、`components/center/RunTraceRecordJsonText.vue:95` 与 `RunTraceCallPrompt.vue:120`（后两处用 `?.`，非安全上下文下点击**静默无任何反应**）

```ts
async function copyDeviceId(id: string) {
  try {
    await navigator.clipboard.writeText(id)   // ← 非安全上下文 navigator.clipboard 为 undefined
    ...
  } catch {
    ElMessage.error('复制失败，请手动选中设备 ID')
  }
}
```

### 复现锚点

`desktop/src/logic-bug-review-2026-12-26.clipboard.test.ts`（2 个 `it.fails` + 2 个安全上下文对照）。验证期真实失败输出：

```text
AssertionError: expected "vi.fn()" to be called with arguments: [ 'copy' ]   // Number of calls: 0 ×2
```

（期望行为 = 走 `document.execCommand('copy')` 完成复制且不弹失败提示，与全站其它复制按钮一致。）

### 去重说明

grep `navigator.clipboard|execCommand|剪贴板`：`2026-10-12-file-manager-tab-*` 是文件管理器内部剪切板（cut/paste 状态机），`2026-10-25-frontend-review-01` 是粘贴混排内容丢文字，均不同根因；桌面端「裸 clipboard 无回退」无既有报告。

### 修复方向

两处（建议连同 DocsView / RunTrace 两处一并）改调 `utils/clipboard.ts` 的 `copyText`。

---

## BUG-9：mao-cli `--timeout-ms` 只覆盖到响应头，body 读取可永久挂起

### 代码位置

- `skills/mao-cli/lib/http.js:105`（`setTimeout(abort)`）、`:122`（`finally { clearTimeout(timer) }`——响应头一到就撤）、`:146`（`await response.text()` 无超时）、`:138`（`await response.arrayBuffer()`，下载路径同样无超时）
- 同仓基线（预期依据）：`agent-cli/src/rest/rest-client.ts:157-159` 注释「定时器不在响应头到达时就清除：signal 必须同时覆盖 body 读取……text() 却可能永不返回，整轮任务/收尾随之卡死」；帮助承诺 `lib/cli.js`「`--timeout-ms <n>` 请求超时毫秒，默认 30000」

### 实际行为

服务端（或反代）发完响应头后 body 挂死 / 慢速 trickle 时，任何 `mao` 命令（含 `release download` 等下载路径）永久 pending，`--timeout-ms` 形同虚设。2026-11-19 的 BUG-3 只修了 agent-cli 的 `rest-client.ts`，`skills/mao-cli/lib/http.js` 这份独立实现未跟进。

### 复现锚点

`skills/mao-cli/test/logic-bug-review-2026-12-26-http-timeout.test.js`（本地 HTTP 桩；2 个 `{ todo: true }` + 「连响应头都不发时超时生效」对照）。验证期真实输出：

```text
not ok 2 - 服务端发完响应头后 body 永久 stall：--timeout-ms 同样应生效并报「请求超时」
  actual: 'pending'   // timeoutMs=150，2s 后仍未决
not ok 3 - 下载路径（expectBinary：arrayBuffer）同样只覆盖到响应头
  actual: 'pending'
```

### 修复方向

照 `rest-client.ts` 的契约：`clearTimeout` 挪到 `text()` / `arrayBuffer()` 之后（AbortSignal 覆盖 body 读取），超时错误文案不变。

---

## 候选未确认（机制成立、缺完整实证，留档不下结论）

- **BACKGROUND_REVIEW 兜底双发**：`session/channel-run-progress.ts:429-439` 的 `recover()` 到期扫描不区分 `trigger_kind`，对子代理回传（BACKGROUND_REVIEW）行也会经 `setFallbackSender`（`create-app.ts:1383-1384` = `pushFinalReplyIfApplicableBypassingProgressDedup`）再推一次「最近一条 ASSISTANT 回复」；若终态卡 PATCH 失败且首次 `deliverIm` 也失败，同一回复会被 `retryDeliveries`（`session-dispatch-coordinator.ts:243` 每 30s）与恢复扫描各发一遍，违背方案 §5.3.6「明确禁止双发」。已用测试钉住「recover 会对 BACKGROUND_REVIEW 行调用兜底发送」这一半（`SCHEDULED` 对照组通过、`BACKGROUND_REVIEW` 组断言失败）；另一半（`retryDeliveries` 重投成功且不回写账本）是读码结论，故不入正式清单。
- `stores/session/list.ts` 的 `fetchDeviceLocalWorkspaces` 请求失败返回 `[]` → `LocalDeviceWorkspacePicker.chooseDevice` 把失败当「设备无工作区」清掉已选工作区——与 2026-12-24 BUG-2 同族另一位置，未实证。

## 复核移除

逐条复核后，以下问题在代码中确实存在，但触发条件苛刻、实际影响有限，修复价值不高，已从清单移除（对应复现锚点文件一并删除）：

- **原 BUG-10：`mao-cli auth-store` 损坏文件复活 legacy 凭据 + 非原子写**：需同时满足「`~/.mao/auth.json` 写盘中断留下截断 JSON」与「机器上存在旧版 `~/.mao-cli/auth.json`」两个条件，后果是 legacy token 复活后请求 401。另原描述「桌面端共享的凭据文件被换掉」不准确——桌面 Electron 用的是 `userData/auth.json`，与此文件共用的是 `mao-agent`。`agent-cli/src/auth/auth-store.ts` 已有同口径修复可照搬，属小体量一致性补丁，不单列为评审 BUG。
- **原 BUG-11：LOCAL `grep_search` 不校验负数 `max_output_chars` / `context_lines`**：需模型生成负整数参数才触发；`context_lines < 0` 被夹到 0，在 rg 与 Node 两条路径下都无功能损害，仅缺参数错误回执；`max_output_chars < 1` 虽会返回「0 命中 + truncated」，但已带 `truncated: true`。2026-11-04 评审已把云端同类问题定级为低，本地这层口径分叉顺带补齐即可，不单列。
- **候选未确认中的 2 条 UI / 一致性项**：共享工作区 MEMBER 右键与批量归档无 `canManageLifecycle` 门控（后端会 403 拦截，无数据损害，仅菜单一致性）；`SessionScheduledTasks.vue` 的 `runBadge` 用本地时区解析上海墙钟（仅宿主时区 ≠ +08:00 时影响单个「待重试」角标）。两者代码机制属实但影响面很小，从留档候选中一并移除。

## 修复记录

9 条已逐条修复，用户/运维可见改动另记 `changelog/unreleased/2026-12-26-logic-bug-fixes.md`：

| # | 修复实现 |
|---|----------|
| 1 | `ApprovalPolicy` 新增 `workspaceTrustExempt`，由 `buildDaemonApprovalPolicy` 置位；`evaluateHardGates` 仅在 daemon 模式跳过信任判定，默认拒绝清单与交互式 `--local` 门禁不变 |
| 2 | 新增 `feishu/union-open-id.ts`，`FeishuRunProgressAdapter.resolveTarget` 经通讯录把绑定 `union_id` 解析成 `open_id` 写按钮与 `feishu_progress_card.sender_open_id`；`FeishuCardActionService` 增加 `resolveSenderUnionId` 兼容存量 union_id 卡 |
| 3 | `android/build-apk.sh` 改用 `node` + `JSON.stringify` 生成 `android-latest.json`；`release.service.remove` 对清单解析异常输出告警 |
| 4 | `TaskIndexPanel.vue` 的 `doArchive` / `menuEditTitle` 改用 `menuSessionEntity(id)`（主表 + 过滤旁路表兜底） |
| 5 | `FeishuRunProgressAdapter` 映射清理改为终态区分：`complete`/`cancel` 成功后清映射，`fail` 与 `dispose` 保留映射供失败卡重试 |
| 6 | `signal-watcher.js` 把 `--json-path` 作为 HTTP / 脚本探针共用字段，不再按 `SCRIPT` 丢弃 |
| 7 | `onGlobalKeydown` 在弹窗在场时直接返回；`onGroupRenameKeydown` 的 Esc 补 `stopPropagation()` |
| 8 | `DevicesView` / `SignalCheckDrawer` / `RunTraceRecordJsonText` / `RunTraceCallPrompt` 统一调用 `utils/clipboard.ts` 的 `copyText` |
| 9 | `skills/mao-cli/lib/http.js` 把 `clearTimeout` 移到 `text()` / `arrayBuffer()` 之后，AbortSignal 覆盖 body 读取并在 `AbortError` 时抛「请求超时」 |

## 验证与回归记录

回归用例文件（10 个；原 `it.fails` / `{ todo: true }` 锚点均已转正，业务代码已按上表修复）：

| 文件 | 用例 | 固化方式 |
|---|---|---|
| `agent-cli/test/logic-bug-review-2026-12-26-daemon-trust.spec.ts` | BUG-1 主证 1 + 对照 1 | `it` |
| `backend-ts/src/logic-bug-review-2026-12-26-feishu-card-auth.spec.ts` | BUG-2 主证 1 + 对照 1 | `it` |
| `backend-ts/src/logic-bug-review-2026-12-26-build-apk-manifest.spec.ts` | BUG-3 主证 1 + 对照 1 | `it`（win32 跳过） |
| `desktop/src/logic-bug-review-2026-12-26.filter-rows.test.ts` | BUG-4 主证 3 + 对照 1 | `it` |
| `backend-ts/src/logic-bug-review-2026-12-26-feishu-card-retry.spec.ts` | BUG-5 主证 1 + 对照 1 | `it` |
| `skills/mao-cli/test/logic-bug-review-2026-12-26-signal-json-path.test.js` | BUG-6 主证 2 + 对照 1 | `node:test` |
| `desktop/src/logic-bug-review-2026-12-26.esc-message-box.test.ts` | BUG-7A 主证 2 + 对照 2 | `it` |
| `desktop/src/logic-bug-review-2026-12-26.group-rename-esc.test.ts` | BUG-7B 主证 1 + 对照 1 | `it` |
| `desktop/src/logic-bug-review-2026-12-26.clipboard.test.ts` | BUG-8 主证 2 + 对照 2 | `it` |
| `skills/mao-cli/test/logic-bug-review-2026-12-26-http-timeout.test.js` | BUG-9 主证 2 + 对照 1 | `node:test` |

回归用例运行（全部退出码 0）：

```text
backend-ts  npx vitest run src/logic-bug-review-2026-12-26-*.spec.ts
            → Test Files 3 passed (3)，Tests 6 passed (6)
agent-cli   npx vitest run test/logic-bug-review-2026-12-26-*.spec.ts
            → Test Files 1 passed (1)，Tests 2 passed (2)
skills/mao-cli  npm test（全量）
            → # pass 52 / # fail 0 / # todo 0
desktop     npx vitest run src/logic-bug-review-2026-12-26.*.test.ts
            → Test Files 4 passed (4)，Tests 14 passed (14)
```

全量构建与测试（修复后复跑）：

```text
backend-ts  npm run build  exit 0
            npm test       → Test Files 630 passed | 1 skipped (631)，Tests 8527 passed | 15 skipped
agent-cli   npm run build  exit 0
            npm test       → Test Files 75 passed (75)，Tests 812 passed | 1 skipped
desktop     npm run build  exit 0
            npm run test:unit → Test Files 335 passed (335)，Tests 3664 passed；electron # pass 391 / # fail 0
skills/mao-cli  npm test   → # pass 52 / # fail 0 / # todo 0
```

## 覆盖度与边界

- 本轮深读并实证的区域：backend-ts 飞书触发进度卡全链路（适配器 / 卡片回调 / 触发账本 / 兜底恢复）与相关入站对照；agent-cli daemon 执行链（approval / trust / executor / local 命令）与 local 工具（search）；skills/mao-cli 的 signal-watcher、http、auth-store；desktop 的 TaskIndexPanel 交互面、DevicesView、SignalCheckDrawer 与剪贴板工具；scripts/android 的 build-apk 清单生成与 changelog-extract（apk-ota-text 分支）。
- 未覆盖（本轮分区审计因账号并发/用量限制中断，未产出候选）：backend-ts harness 引擎、session/ws 其余部分、memory / signal / scheduled-task / inbox / user / usage / model / release 等业务域、IM 三渠道其余部分、desktop stores / composables / electron、admin 全部、sdk/embed。这些区域的近期评审见 `docs/code-review/2026-10~12` 各文档（最近一轮完整清单见 `2026-12-06-logic-bug-review-01.md` 附录）。
- 复核方式：每条均经主评审亲自读代码核对根因、生产可达性与文档去重，并重跑复现测试确认「断言因所述原因失败」；desktop 4 条由分区审计产出复现用例，主评审在代码层独立复核（含组件内同口径对照）后采纳。本次复核另逐条重读代码与锚点测试，确认 11 条均真实存在，仅按修复价值筛除 2 条；随后完成 9 条修复并将全部锚点转正为回归用例。
