# 2026-12-28 逻辑 BUG 评审与测试验证（复核裁剪版）

- 日期：2026-12-28
- 复核结论：原评审共列 8 个候选。逐条复核后，代码层均可复现，但按「当前是否存在真实可达缺陷 + 是否值得修复」裁剪为 4 项保留、4 项移除（见文末「已移除项」）。保留的 4 项已于 2026-12-28 全部修复，对应复现锚点已转正为普通回归用例并通过。
- 范围：backend-ts（客户端发布服务）、admin（用量分析自定义周期）、desktop（Fork 预览）、skills/mao-cli（model 列表筛选）。
- 验证环境：Node `v22`；backend-ts Vitest `v3.2.7`；admin Vitest `v4.1.12`；desktop Vitest `v4.1.10`；skills/mao-cli `node --test`。
- 与已有文档的关系：不重复近期 `2026-12-26-verified-logic-bugs.md`、`2026-12-27-session-deep-link-self-review.md`、`2026-12-24/23/20` 等；保留项中，BUG-1 与 `2026-12/2026-12-10-verified-logic-bug-review-01.md` BUG-2、BUG-2 与 `2026-11/2026-11-13-logic-bug-review-01.md` BUG-3 属「同族已修/已排除但漏了另一处或前提被推翻」的关系，逐条在「去重说明」中写明。

---

## 结论摘要

| # | 模块 | 严重度 | 位置 | 问题 | 修复前验证结果 |
|---|------|--------|------|------|----------|
| 1 | 客户端发布 | 中低 | `backend-ts/src/release/release.service.ts:26,76-77` | 白名单写了 `.tar.gz`，但 `extname()` 只取 `.gz`，Linux tar.gz 包永远被拒 | `BusinessException: 不支持的文件类型: .gz` |
| 2 | admin 用量分析 | 中 | `admin/src/views/analytics/composables/useAnalyticsPeriod.ts:105-107` | `isValidYmd` 靠 `Date.parse`，`2026-02-30` 归一化成 03-02 被接受，算出 0 天窗口、发非法日期 | `expected true to be false`、`expected +0 to be 90` 等 5 条 |
| 3 | desktop Fork 预览 | 中 | `desktop/src/composables/useForkPreview.ts:80-105` | `loadOlder` 在途时切点变化 → generation 变更 → finally 跳过复位，`loadingOlder` 永久卡 true | `expected true to be false`（loadingOlder） |
| 4 | mao-cli model list | 低 | `skills/mao-cli/lib/commands/model.js:19,147-148` | HELP 把 `--supports-vision` / `--is-default` 写成裸开关，handler 用 `getNumber` 把裸 `true` 当未提供丢弃 | 实际请求 `/api/v1/models`（无 query） |

---

## BUG-1：release 白名单里的 `.tar.gz` 是死条目，Linux tar.gz 包永远上传/删除失败

### 代码位置

- `backend-ts/src/release/release.service.ts:26`：`ALLOWED_EXTENSIONS` 明列 `.tar.gz`
- `backend-ts/src/release/release.service.ts:76-77`：

```ts
const ext = extname(name).toLowerCase();
if (!ALLOWED_EXTENSIONS.has(ext)) fail(`不支持的文件类型: ${ext || name}`);
```

- 调用点：`stageFile` 入口、`commit` 清单引用校验、`remove` 删除前校验都先走 `assertSafeFileName`。

### 预期与依据

`ALLOWED_EXTENSIONS` 显式声明支持 `.tar.gz`（`2026-12-10-verified-logic-bug-review-01.md` BUG-2 曾要求补齐 Linux 扩展名）。node `path.extname('Mao-0.0.546-linux-x64.tar.gz')` 只取最后一个后缀 `.gz`，与复合后缀 `.tar.gz` 永远匹配不上。预期 `assertSafeFileName('Mao-0.0.546-linux-x64.tar.gz')` 原样返回；普通 `.gz` 仍应被拒（不能简单放开 `.gz`）。

> 背景说明：Linux 目前不是桌面端打包发布目标，但发布工作台白名单与 2026-12-10 的 Linux 契约补齐已明确声明支持该产物，现状是声明的类型被永久拒绝，属实现与白名单不一致。

### 实际行为与触发路径

管理后台「系统 → 客户端发布」上传任意 `*.tar.gz`（或删除已有 tar.gz）→ `assertSafeFileName` 抛 `BusinessException(RELEASE_PUBLISH_FAILED, '不支持的文件类型: .gz')`，Linux tar.gz 产物完全无法通过发布服务。当前线上常见 Linux 包名即 `Mao-<ver>-linux-x64.tar.gz`。

### 回归用例（已转正）

`backend-ts/src/logic-bug-review-2026-12-28-release-targz.spec.ts`：

- `it('应接受 Linux tar.gz 发布包')`
- 对照 `it('仍拒绝普通 .gz（不能简单放开 .gz）')`

修复前真实失败输出（修复后已转为通过）：

```text
FAIL src/logic-bug-review-2026-12-28-release-targz.spec.ts > ... > 应接受 Linux tar.gz 发布包
BusinessException: 不支持的文件类型: .gz
 ❯ assertSafeFileName src/release/release.service.ts:77:37
```

### 去重说明

`2026-12-10-verified-logic-bug-review-01.md` BUG-2 是「白名单缺 Linux 扩展名」并已补上 `.deb/.appimage/.rpm/.tar.gz`，未指出 `extname` 取不到复合后缀；`release.spec.ts` 也只测 `.dmg`。本处是补丁后的残缺陷，非重复。

### 修复方式

已在 `assertSafeFileName` 单后缀校验前先整体识别 `.tar.gz`（其余走 `extname`），并补 `tar.gz` 通过 + 普通 `.gz` 拒绝回归。

---

## BUG-2：admin 用量分析 `isValidYmd` 接受不存在的日历日，自定义区间算出 0 天

### 代码位置

- `admin/src/views/analytics/composables/useAnalyticsPeriod.ts:105-107`：

```ts
export function isValidYmd(value: unknown): value is string {
  return typeof value === 'string' && YMD_PATTERN.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
}
```

- 消费点：`periodDays`（`:134`）、`customRangeFromQuery`（`:192`）、`periodFromQueryValue`（`:213`）、`buildAnalyticsQuery`（`:228`）。

### 预期与实际

`Date.parse('2026-02-30T00:00:00Z')` 在 V8 归一化为 `2026-03-02`，不是 `NaN`，于是：

- `isValidYmd('2026-02-30')` → 实际 `true`（预期 `false`）；`2025-02-29` 平年同日同样实际 `true`。
- `customRangeFromQuery('2026-02-30', '2026-03-01', THU)` → 实际 `{start:'2026-02-30', end:'2026-03-01'}`，未回落默认 7 天（预期 `{start:'2026-10-23', end:'2026-10-29'}`）。
- `periodFromQueryValue('custom', ...)` → 实际 `'custom'`（预期非法回落 `'today'`）。
- `periodDays('custom', {start:'2026-02-30', end:'2026-03-01'}, THU)` → `daysBetweenYmd` 按 UTC 归一化得 -1，`+1` 后实际 `0`（预期非法区间按 `MAX_CUSTOM_DAYS = 90` 兜底）。

### 触发路径

手改/外部链接带 `?period=custom&start=2026-02-30&end=2026-03-01`（或选择器输入的非法日期）→ `customRangeFromQuery` / `periodFromQueryValue` 接受 → 页面标签显示 `2026-02-30 ~ 2026-03-01`、`periodDays = 0` 使 `defaultTrendGrain` 判成小时粒度（<7 天）；`buildAnalyticsQuery` 把 `start=2026-02-30` 发给后端，后端 `resolveAnalyticsRange` 用 `daysBetween < 0` 判非法返回 null，路由回落 `raw.days ?? 30`，最终展示的是近 30 天数据，与界面日期完全不符。

### 回归用例（已转正）

`admin/src/logic-bug-review-2026-12-28.analytics-period.spec.ts`（5 个回归用例 + `2026-02-28` 合法日期对照）。修复前真实失败输出（修复后已转为通过）：

```text
AssertionError: expected true to be false        // isValidYmd('2026-02-30') / ('2025-02-29')
AssertionError: expected { start: '2026-02-30', … } to deeply equal { start: '2026-10-23', … }
AssertionError: expected 'custom' to be 'today'
AssertionError: expected +0 to be 90
```

### 去重说明

`2026-11-13-logic-bug-review-01.md` BUG-3 是后端 `backend-ts/src/admin/analytics-range.ts` 不校验日历日，当时以「admin 前端 `customRangeFromQuery` 已用 `isValidYmd` 守住」为由移出修复清单；本次证实那个前端 `isValidYmd` 本身就是漏洞（正是本 BUG 的位置），该排除前提不成立。后端 `analytics-range.ts` 已同步改用 `common/json.ts` 的 `isValidYmd`，既有 `backend-ts/src/logic-bug-review-2026-11-13.spec.ts` 的 BUG-3 锚点也已转正（不重复计数）。

### 修复方式

`isValidYmd` 已改为「格式 + `Date.UTC` 回读年月日完全一致」判定；后端 `resolveAnalyticsRange` 已同步改用 `common/json.ts` 的 `isValidYmd` 校验真实日历日。

---

## BUG-3：Fork 预览 `loadOlder` 在途时切点变化会把 `loadingOlder` 永久卡在 true

### 代码位置

- `desktop/src/composables/useForkPreview.ts:80-105`：

```ts
const gen = generation
loadingOlder.value = true
try {
  ...
  if (gen !== generation) return false
  ...
} catch {
  return false
} finally {
  if (gen === generation) loadingOlder.value = false
}
```

- `generation` 在 `load()`（`:48` `const gen = ++generation`）与 `clear()`（`:110`）递增；`loadOlder` 入口 `:82` 用 `loadingOlder.value` 短路。

### 预期与实际

切点 `forkFromMessageId` 变化会触发 watcher 调 `load()` 并递增 `generation`；旧 `loadOlder` 返回后 `finally` 因 `gen !== generation` 跳过复位。此时没有任何新请求接管 `loadingOlder`，该 ref 永久为 `true`，用户此后点「加载更早」在 `:82` 直接 return false，不再发请求，直到关闭/切走预览触发 `clear()`。

预期：无论请求期间是否被新代次作废，`loadingOlder` 都必须复位（可像 `load()` 一样按代次归属，但新代次并不设置 `loadingOlder`，因此应无条件复位或由新 load 显式复位）。

### 触发路径

Fork 预览面板点「加载更早」（请求未返回）→ 用户改切点/Fork 来源 / 父流程重新 `load()`（generation++）→ 旧请求返回 → `loadingOlder` 卡 `true` → 无法继续翻更早历史。

### 回归用例（已转正）

`desktop/src/logic-bug-review-2026-12-28.fork-preview.test.ts`（1 个回归用例，用 deferred promise 构造在途 + 切点变化）。修复前真实失败输出（修复后已转为通过）：

```text
AssertionError: expected true to be false // Object.is equality
 ❯ src/logic-bug-review-2026-12-28.fork-preview.test.ts:67:40  // expect(preview.loadingOlder.value).toBe(false)
```

### 去重说明

`docs/code-review/2026-10/2026-10-09-core-logic-bug-review-02.md` 提过 `useForkPreview.ts:99` 前插不去重（旧响应重放重复），是不同问题；`loadingOlder` 永久卡住此前无报告。既有 `useForkPreview.test.ts` 覆盖了切点变化重拉与正常翻页，但未交叉覆盖「翻页在途 + 切点变化」。

### 修复方式

`load()` 递增 generation 时立即复位 `loadingOlder.value = false`（`clear()` 已会复位），`loadOlder` 入口同时拦截 `loading.value`；旧请求仍由 `gen !== generation` 丢弃，不会卡住翻页或清掉新代次状态。

---

## BUG-4：`mao model list` 帮助里承诺的裸 `--supports-vision` / `--is-default` 被静默忽略

### 代码位置

- `skills/mao-cli/lib/commands/model.js:19` HELP：

```text
mao model list [--page] [--size] ... [--supports-vision] [--is-default] [--client-visible 0|1]
```

（两个筛选写成裸开关，与 `--client-visible 0|1` 区分；同一文件 create/update 的 `--supports-vision`/`--is-default` 走 `getBool01`，裸 flag 解析为 `true` → 1，见 `:70-71,92-93`。）

- `skills/mao-cli/lib/commands/model.js:147-148` list handler：

```js
supportsVision: getNumber(flags, 'supports-vision'),
isDefault: getNumber(flags, 'is-default'),
```

- `skills/mao-cli/lib/args.js:226-234`：`getNumber` 对 `v === true` 直接 `return fallback`（undefined），随后 `pickDefined` 把 undefined 键删掉。

### 预期与实际

- `mao model list --supports-vision`：预期 query 带 `supportsVision=1`；实际发出的 URL 仅 `/api/v1/models`，无任何 query，筛选静默失效。
- `mao model list --is-default`：同理预期 `isDefault=1`，实际无 query。
- 对照 `mao model list --supports-vision 1` 时 query 正常带 `supportsVision=1`，证明只有裸开关路径失效。

### 触发路径

用户按 `mao model --help`（第 19 行）敲裸开关 → argv 解析 `flags['supports-vision'] = true` → `getNumber` 返回 undefined → 请求退回无筛选全量列表；用户看到的是全部模型，误以为筛选条件已生效。

### 回归用例（已转正）

`skills/mao-cli/test/logic-bug-review-2026-12-28-model-list-flags.test.js`（2 个裸开关回归用例 + 显式传值对照）：

```js
test('model list --supports-vision 裸开关应发出 supportsVision=1 筛选', ...)
test('model list --is-default 裸开关应发出 isDefault=1 筛选', ...)
test('对照：显式传 --supports-vision 1 才会生效（现状）', ...)
```

修复前定向运行失败输出（修复后 3 项全部通过）：

```text
not ok 1 - model list --supports-vision 裸开关应发出 supportsVision=1 筛选 # TODO
  The input did not match the regular expression /supportsVision=1/. Input: '/api/v1/models'
not ok 2 - model list --is-default 裸开关应发出 isDefault=1 筛选 # TODO
ok 3 - 对照：显式传 --supports-vision 1 才会生效（现状）
# tests 3 / # pass 1 / # fail 0 / # todo 2
```

### 去重说明

`2026-11-27-mao-cli-api-coverage-audit.md` 只记 `model list` 缺 `--model-type`（已补），未提这两个开关；grep `supports-vision` 于 docs/code-review 无命中。

### 修复方式

list 分支已改用与 create/update 一致的 `getBool01(flags, 'supports-vision')` / `getBool01(flags, 'is-default')`（裸 flag 与 `1` 都为 1，`0` 为 0），并同步更新 `skills/mao-cli/reference/model.md` 的 list 参数说明。

---

## 已移除项（代码层复核存在，但当前不可达或修复价值不足）

| 原编号 | 位置 | 复核结论 | 移除原因 |
|--------|------|----------|----------|
| 原 BUG-2 | `admin/src/views/session/utils/file-format.ts:2-12` | 可复现：`1023.5~1024 KB` 显示 `1024 KB` | 仅在单档四舍五入进位前的极窄窗口（0.5 单位宽）内出现，读数仍近似正确、不影响功能；展示边界问题，价值低 |
| 原 BUG-5 | `desktop/src/utils/mergeRequestUrl.ts:199-203,268` | 可复现：`kind:"toString"` 通过 `in` 校验并在构造 URL 时抛 TypeError | 正常保存路径只会写入枚举内 `kind` 或 `template`，触发依赖手工篡改/损坏的 localStorage；属边界防御加固而非可达逻辑缺陷，价值低 |
| 原 BUG-6 | `shared/contracts/src/signal.ts:61-62` | 函数单测可复现孤立高代理 | 当前唯一生产消费方（admin 哨兵列表）拿到的 old/new 片段已由后端 `truncateSnippet` 经 `clipByCodePoints` 落库，切点已安全，所述「响应体超 500 字直接经共享截断」的触发路径不存在；且只影响极端展示边界 |
| 原 BUG-7 | `desktop/src/utils/queue-view.ts:50-55` | 可复现：标签长度恰好等于剩余预算 60 时被丢弃 | 仅在长度恰好等于预算的极窄条件下误丢标签，只影响队列行摘要展示，价值低 |

对应 4 个复现锚点文件（`admin/src/logic-bug-review-2026-12-28.file-format.spec.ts`、`desktop/src/logic-bug-review-2026-12-28.merge-request-url.test.ts`、`desktop/src/logic-bug-review-2026-12-28.signal-truncate.test.ts`、`desktop/src/logic-bug-review-2026-12-28.queue-view.test.ts`）已随问题一并移除，避免留下无对应问题的 expected-failure 用例。

---

## 验证与回归记录

本次修复后，4 个锚点均已从 expected-failure 转正为普通回归用例并通过：

| 文件 | 用例构成 | 运行结果 |
|---|---|---|
| `backend-ts/src/logic-bug-review-2026-12-28-release-targz.spec.ts` | 回归 `it` 2 | `Test Files 1 passed (1)`, `Tests 2 passed (2)` |
| `admin/src/logic-bug-review-2026-12-28.analytics-period.spec.ts` | 回归 `it` 6 | 与既有 `useAnalyticsPeriod.spec.ts` 合并：`Test Files 2 passed (2)`, `Tests 26 passed (26)` |
| `desktop/src/logic-bug-review-2026-12-28.fork-preview.test.ts` | 回归 `it` 1 | 与既有 `useForkPreview.test.ts` 合并：`Test Files 2 passed (2)`, `Tests 7 passed (7)` |
| `skills/mao-cli/test/logic-bug-review-2026-12-28-model-list-flags.test.js` | 回归 3 | 与 `model.test.js` 合并：`# tests 7 / # pass 7 / # fail 0 / # todo 0` |

后端同步校验回归：`backend-ts/src/logic-bug-review-2026-11-13.spec.ts` 的 BUG-3 用例已转正，连同 `analytics-range.spec.ts` 实跑：`Test Files 3 passed (3)`, `Tests 18 passed | 2 skipped (20)`（2 skipped 为既有 root/平台权限跳过）。

定向运行命令（均在对应子目录执行）：

```text
backend-ts  npx vitest run src/logic-bug-review-2026-12-28-release-targz.spec.ts src/logic-bug-review-2026-11-13.spec.ts src/admin/analytics-range.spec.ts
admin       npx vitest run src/logic-bug-review-2026-12-28.analytics-period.spec.ts src/views/analytics/composables/useAnalyticsPeriod.spec.ts
desktop     npx vitest run src/logic-bug-review-2026-12-28.fork-preview.test.ts src/composables/useForkPreview.test.ts
skills/mao-cli  node --test test/logic-bug-review-2026-12-28-model-list-flags.test.js test/model.test.js
```

## 覆盖度与边界

- 已修复并验证：release 发布文件名白名单；admin 用量分析周期解析（含后端 `resolveAnalyticsRange` 同步校验）；desktop Fork 预览翻页竞态；skills/mao-cli model list 参数。
- 未覆盖区域（留给后续轮次）：backend-ts harness 引擎与 shell、session/ws、IM 三渠道其余链路、memory/signal/budget 剩余服务、desktop stores/electron、admin views 其余部分、agent-cli、scripts 运维脚本。既有评审文档已记录其中大部分近期结论（见 `docs/code-review/2026-11`、`2026-12` 各月文档）。
