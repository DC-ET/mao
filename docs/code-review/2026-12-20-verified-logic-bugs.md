# 2026-12-20 逻辑 BUG 评审与测试验证

- 日期：2026-12-20
- 范围：`backend-ts`、`admin`、`desktop`、`skills/mao-cli`，并交叉核对 `shared/contracts`、发布脚本与现有测试。
- 验证环境：Node `v22.22.2`，Vitest / 本地 mock 脚本。
- 结论：以下 5 个问题均已用临时测试或 mock 脚本复现。为避免在 `main` 上留下失败用例，验证文件运行后已删除；本文保留最小复现用例、实际输出与修复建议。本次未修改业务代码。

## 结论摘要

| # | 模块 | 严重度 | 位置 | 问题 | 验证结果 |
|---|------|--------|------|------|----------|
| 1 | 后端管理分析 | 高 | `backend-ts/src/admin/analytics-range.ts:82` | “上周”窗口用上周一计算 `endOffset`，整体前移 6 天 | 临时 Vitest 用例失败，实际窗口为 `2026-10-13 ~ 2026-10-19` |
| 2 | 后端工具摘要 | 高 | `backend-ts/src/session/util/tool-result-summarizer.ts:599` | `send_image/send_file` 收到非 JSON 工具异常文本时误报“(成功)” | 实际摘要为 `发送文件: /tmp/report.pdf (成功)` |
| 3 | 管理后台工具展示 | 中 | `admin/src/views/session/utils/toolDisplay.ts:228` | 多处仍用裸 `slice` 截断，emoji 代理对被切开 | 检出孤立代理项，断言 `expected true to be false` |
| 4 | 桌面端版本检查 | 低（潜伏） | `desktop/src/composables/useVersionCheck.ts:30` | `currentVersion` 初始值直接读取 JSON 原文，未走已有解析函数 | 期望 `1.0.0`，实际为 `{"version":"1.0.0",...}` |
| 5 | mao-cli 发布 | 中 | `skills/mao-cli/lib/commands/release.js:55` | `release upload` commit 失败后不取消暂存，与文档和后端契约不一致 | mock 验证只有 stage/commit，无 `DELETE /stage/:token` |

复核中也主动排除了一些疑似项。例如 `admin` 的 `mergeLatestPage` 在“数字游标 + current 混有临时 id”时确实会过滤非数字 id，但数字游标分支的注释和调用方表明 latest 是覆盖窗口的权威状态，且会话活跃→终态切换时有强制二次拉取；该点更像窄竞态/不变量表述问题，误报风险较高，未计入下列确认 BUG。

---

## 1. 管理分析“上周”时间窗整体前移 6 天

### 代码位置

- `backend-ts/src/admin/analytics-range.ts:82-83`

```ts
case 'lastWeek':
  return { days: 7, endOffset: daysBetween(addDaysYmd(weekStartYmd(today), -7), today) };
```

下游窗口换算固定把 `endOffset` 当作“周期结束日距今天数”：

- `backend-ts/src/admin/admin-analytics.service.ts:1068-1073`

```ts
const range = buildRange(addDaysYmd(shanghaiYmd(), -safeOffset), safeDays);
const previous = buildRange(addDaysYmd(range.startYmd, -1), safeDays);
```

- `backend-ts/src/admin/admin-analytics.service.ts:1551-1559`

```ts
function buildRange(endYmd: string, days: number): AnalyticsRange {
  const startYmd = addDaysYmd(endYmd, -(days - 1));
  return { days, startYmd, endYmd, ... };
}
```

生产路由 `backend-ts/src/admin/admin.routes.ts:92-94` 会把 `range=lastWeek` 的解析结果传给分析服务，因此不是纯测试问题。

### 问题分析

以固定时钟 `2026-10-29`（周四）为例：

- 本周一：`2026-10-26`
- 上周一：`2026-10-19`
- 上周日：`2026-10-25`

当前代码用“上周一到今天”的天数作为 `endOffset`：

```text
endOffset = daysBetween(2026-10-19, 2026-10-29) = 10
```

下游反推：

```text
endYmd   = 2026-10-29 - 10 = 2026-10-19
startYmd = 2026-10-19 - 6  = 2026-10-13
```

实际窗口变成 `2026-10-13（周二） ~ 2026-10-19（周一）`，而不是上周一到上周日 `2026-10-19 ~ 2026-10-25`。

周日 `2026-11-01` 同样错误：当前得到 `endOffset=13`，窗口仍是 `2026-10-13 ~ 2026-10-19`；正确应为 `endOffset=7`，窗口 `2026-10-19 ~ 2026-10-25`。

现有测试 `backend-ts/src/admin/analytics-range.spec.ts:37-42` 的注释写着“窗口 = 10-19 ~ 10-25”，但断言却是错误实现的 `endOffset: 10 / 13`；`76-92` 的“窗口自洽”用例也只断言 `days/endOffset` 范围，没有真正反推起止日期。

### 复现测试

```ts
import { describe, expect, it } from 'vitest';
import { resolveAnalyticsRange } from './admin/analytics-range.js';

it('lastWeek 应解析为上周一到上周日（周四视角）', () => {
  const today = '2026-10-29';
  const window = resolveAnalyticsRange('lastWeek', undefined, today)!;

  const end = new Date(`${today}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() - window.endOffset);

  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - (window.days - 1));

  const ymd = (d: Date) => d.toISOString().slice(0, 10);

  expect({ window, startYmd: ymd(start), endYmd: ymd(end) }).toEqual({
    window: { days: 7, endOffset: 4 },
    startYmd: '2026-10-19',
    endYmd: '2026-10-25',
  });
});
```

实际失败输出：

```text
- Expected
+ Received

  {
-   "endYmd": "2026-10-25",
-   "startYmd": "2026-10-19",
+   "endYmd": "2026-10-19",
+   "startYmd": "2026-10-13",
    "window": {
      "days": 7,
-     "endOffset": 4,
+     "endOffset": 10,
    },
  }
```

### 影响与建议

- 影响：管理后台“上周”总览、趋势、排行及环比窗口几乎全部取错日期，只在边界周一重叠一天。
- 建议：锚定上周日而不是上周一：

```ts
case 'lastWeek': {
  const lastSunday = addDaysYmd(weekStartYmd(today), -1);
  return { days: 7, endOffset: daysBetween(lastSunday, today) };
}
```

同时把 `analytics-range.spec.ts` 中 `10/13` 的错误期望改为 `4/7`，并让“窗口自洽”用例真正反推 `startYmd/endYmd`。

---

## 2. `send_image/send_file` 非 JSON 错误结果被摘要为“(成功)”

### 代码位置

- `backend-ts/src/session/util/tool-result-summarizer.ts:590-608`

```ts
const node = parseJsonObjectSafe(result);
const hasError = has(node, 'error');
const failed = node?.success === false || (!has(node, 'success') && hasError);
const name = extractJsonString(result, 'filename') || argName || '';
if (failed) {
  const reason = hasError && node != null ? String(node.error) : '';
  return reason ? `${label}: ${name} (失败: ${reason})` : `${label}: ${name} (失败)`;
}
if (hasError && node != null) return `${label}: ${name} (部分成功: ${String(node.error)})`;
return `${label}: ${name} (成功)`;
```

`parseJsonObjectSafe` 对非法 JSON、数组、标量和 `null` 都返回 `null`：

- `backend-ts/src/common/safe-json.ts:33-37`

```ts
export function parseJsonObjectSafe(text: string | null | undefined): Record<string, unknown> | null {
  if (text == null) return null;
  const parsed = parseJsonSafe(text);
  return parsed.ok && isPlainObject(parsed.value) ? parsed.value : null;
}
```

工具分发异常和工具不允许执行时会产生纯文本错误结果：

- `backend-ts/src/harness/tool/tool-dispatcher.ts:266-274`：`content: 'Tool execution failed: ' + message`
- `backend-ts/src/harness/core/agent-loop.ts:1126-1132`：工具不在允许集合时返回 `Tool execution failed: ...`
- `backend-ts/src/harness/core/agent-loop.ts:1044-1046` 与 `1064-1066`：该 `content` 会传给 `ToolResultSummarizer.summarize`

同文件的微信图片/文件摘要在 `node == null` 时都有安全兜底，例如 `summarizeSendWechatImage` 的 `if (!node) return label;`；统一发送媒体函数缺少这一分支。

### 复现测试

```ts
import { describe, expect, it } from 'vitest';
import { ToolResultSummarizer } from './tool-result-summarizer.js';

it('send_file 收到非 JSON 工具异常文本时不能摘要为成功', () => {
  const summary = ToolResultSummarizer.summarize(
    'send_file',
    JSON.stringify({ file: '/tmp/report.pdf' }),
    'Tool execution failed: boom',
  );

  expect(summary).not.toContain('(成功)');
  expect(summary).toContain('失败');
});
```

实际失败输出：

```text
AssertionError: expected '发送文件: /tmp/report.pdf (成功)' not to contain '(成功)'

Expected: "(成功)"
Received: "发送文件: /tmp/report.pdf (成功)"
```

现有 `tool-result-summarizer.spec.ts:133-145` 只覆盖 JSON 成功、部分成功、失败和 `result=null` 执行中，没有覆盖非空纯文本异常。

### 影响与建议

- 影响：工具被拒绝、分发器捕获异常等纯文本错误会在 WS 工具卡、飞书/钉钉进度卡和运行轨迹中显示为“(成功)”，误导用户和排障。
- 建议：为 `node == null` 增加兜底；至少不能走到末尾的成功返回。若要保留失败语义，可识别 `Tool execution failed:` 前缀并返回 `(失败)` / `(失败: 原因)`，或与微信发送工具对齐先返回不带成功标识的 label。

---

## 3. 管理后台工具预览裸 `slice` 截断 emoji，产生孤立代理项

### 代码位置

管理后台文件已经定义了码点安全截断函数：

- `admin/src/views/session/utils/toolDisplay.ts:3-8`

```ts
function clipByCodePoint(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.charCodeAt(max - 1)
  return text.slice(0, cut >= 0xd800 && cut <= 0xdbff ? max - 1 : max)
}
```

但多个通用分支仍使用裸 `String.slice`：

- `admin/src/views/session/utils/toolDisplay.ts:228`：`http_call` 参数摘要
- `admin/src/views/session/utils/toolDisplay.ts:278`：`page_fill`
- `admin/src/views/session/utils/toolDisplay.ts:300`：通用 `command`
- `admin/src/views/session/utils/toolDisplay.ts:307`：通用 `pattern`
- `admin/src/views/session/utils/toolDisplay.ts:325`：`delegate` 摘要

桌面端对应实现 `desktop/src/utils/toolDisplay.ts` 在这些位置已使用 `clipByCodePoint`，管理后台这份同口径副本漏同步。

### 复现测试

```ts
import { describe, expect, it } from 'vitest';
import { getToolInputPreview } from './toolDisplay';

function hasUnpairedSurrogate(text: string): boolean {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
}

it('http_call 参数截断不能把 emoji 切成孤立代理项', () => {
  const value = `a${'😀'.repeat(15)}`; // length = 1 + 15 * 2 = 31
  const preview = getToolInputPreview('http_call', {
    tool: 'search',
    arguments: { q: value },
  });

  expect(preview).toContain('search(');
  expect(hasUnpairedSurrogate(preview)).toBe(false);
});
```

实际失败输出：

```text
× http_call 参数截断不能把 emoji 切成孤立代理项
AssertionError: expected true to be false // Object.is equality

- Expected
+ Received

- false
+ true
```

该输入长度为 31，`text.slice(0, 20)` 会在第 10 个 emoji 的高代理项处切开，留下无法与低代理项配对的孤立高代理；界面渲染时可能出现 `�`。

### 影响与建议

- 影响：管理后台会话回放/工具详情中，含 emoji 或其他 BMP 外字符的命令、搜索词、填写值、delegate 摘要可能出现乱码。
- 建议：将上述裸 `slice` 全部替换为已有的 `clipByCodePoint`，并补一条代理对边界回归用例。

---

## 4. 桌面端 `currentVersion` 初始值读取未解析的 JSON 基线

### 代码位置

- `desktop/src/composables/useVersionCheck.ts:30`

```ts
const currentVersion = ref<string | null>(localStorage.getItem(STORAGE_KEY))
```

写入侧使用 JSON：

- `desktop/src/composables/useVersionCheck.ts:80-82`

```ts
function writeStoredVersion(info: StoredVersion) {
  safeSetItem(STORAGE_KEY, JSON.stringify(info))
}
```

读取侧已有兼容旧纯字符串和新 JSON 的解析函数：

- `desktop/src/composables/useVersionCheck.ts:66-78`

```ts
function readStoredVersion(): StoredVersion | null {
  const raw = localStorage.getItem(STORAGE_KEY)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed.version === 'string') {
      return { version: parsed.version, buildTime: parsed.buildTime || undefined }
    }
  } catch {
    // 旧格式：纯版本字符串，无 buildTime
  }
  return { version: raw }
}
```

`currentVersion` 也在 composable 返回值中暴露：`useVersionCheck.ts:420-423`。

### 复现测试

沿用 `desktop/src/composables/useVersionCheck.local-baseline.test.ts` 的 `localStorage/window/fetch` stub，在动态导入模块前写入 JSON 基线：

```ts
beforeEach(() => {
  vi.resetModules()
  installBrowserGlobals() // 现有测试中的 localStorage/window stub
  store.set('app_version', JSON.stringify({ version: '1.0.0', buildTime: 'build-0' }))
})

it('currentVersion 初始化应解析 JSON 格式的本地版本基线', async () => {
  const { useVersionCheck } = await import('./useVersionCheck')
  const vc = useVersionCheck()

  expect(vc.currentVersion.value).toBe('1.0.0')
})
```

实际失败输出：

```text
AssertionError: expected '{"version":"1.0.0","buildTime":"build…' to be '1.0.0'

Expected: "1.0.0"
Received: "{"version":"1.0.0","buildTime":"build-0"}"
```

首次轮询成功后 baseline 分支会把 `currentVersion` 覆盖为远端版本号；但在首屏到首次轮询完成之间，或 `fetch` 失败/响应非 `ok` 时，该 ref 会保留 JSON 字符串。本次检索未发现现有组件解构消费 `currentVersion`，因此当前更像潜伏缺陷；一旦关于页、设置页或调试面板读取该状态，就会显示整段 JSON。

### 影响与建议

- 影响：版本基线从纯字符串迁移到 JSON 后，初始化点漏改；当前用户可见面较窄，但状态值与 `ref<string | null>` 的语义不一致。
- 建议：初始化改为：

```ts
const currentVersion = ref<string | null>(readStoredVersion()?.version ?? null)
```

并保留旧纯字符串格式的兼容测试。

---

## 5. `mao release upload` commit 失败后不取消暂存

### 代码位置

- `skills/mao-cli/lib/commands/release.js:55-78`

```js
let token = null;
for (const file of files) {
  const staged = await uploadMultipart({ ...common, method: 'POST', path: '/admin/releases/stage', ... });
  token = staged && staged.data && staged.data.token;
  if (!token) throw createCliError('服务端未返回暂存令牌，请检查服务端日志');
}

log('校验清单并发布...');
const committed = await request({
  ...common,
  method: 'POST',
  path: '/admin/releases/commit',
  body: { token },
});
outputResult(committed, globals);
```

这里没有 `try/catch`，也没有调用取消暂存端点。

文档明确承诺失败后会取消：

- `skills/mao-cli/reference/release.md:92`

```text
暂存会话超过 6 小时未提交会由服务端自动清理；发布失败（stage 成功但 commit 失败）时 CLI 会尝试取消暂存。
```

后端也提供了对应端点：

- `backend-ts/src/release/release.routes.ts:66-70`

```ts
app.delete('/v1/admin/releases/stage/:token', async (req, reply) => {
  await requireRequestPermission(deps.permissionService, req, PERMISSION);
  deps.release.cancelStage((req.params as { token: string }).token ?? '');
  sendOk(reply, { canceled: true });
});
```

### 复现测试

以下为等价最小 mock 脚本（实际临时验证通过 `require.cache` 注入 `http.js` mock，不访问真实网络；运行前创建空文件 `/tmp/fake-release.apk`）：

```js
'use strict';
const assert = require('node:assert');

const httpPath = '/Users/yangjiayi/AiProjects/mao/skills/mao-cli/lib/http.js';
const releasePath = '/Users/yangjiayi/AiProjects/mao/skills/mao-cli/lib/commands/release.js';
const requests = [];

require.cache[httpPath] = {
  id: httpPath,
  filename: httpPath,
  loaded: true,
  paths: [],
  exports: {
    uploadMultipart: async (opts) => {
      requests.push({ method: opts.method, path: opts.path });
      return { code: 0, data: { token: 'tok-123' } };
    },
    request: async (opts) => {
      requests.push({ method: opts.method, path: opts.path });
      if (opts.method === 'POST' && opts.path === '/admin/releases/commit') {
        throw Object.assign(new Error('sha512 mismatch'), { code: 3064 });
      }
      return { code: 0, data: {} };
    },
  },
};

const release = require(releasePath);

(async () => {
  await assert.rejects(
    release.handle({
      subcommand: 'upload',
      rest: ['/tmp/fake-release.apk'],
      flags: {},
      globals: { json: true, baseUrl: 'http://example.invalid', token: 't', timeoutMs: 1000 },
    }),
    /sha512 mismatch/,
  );

  assert.deepEqual(requests, [
    { method: 'POST', path: '/admin/releases/stage' },
    { method: 'POST', path: '/admin/releases/commit' },
  ]);

  // 文档承诺：commit 失败后尽力取消暂存。
  assert.ok(
    requests.some((r) => r.method === 'DELETE' && r.path === '/admin/releases/stage/tok-123'),
    'expected DELETE /admin/releases/stage/tok-123',
  );
})();
```

实际运行输出：

```json
{
  "caught": "sha512 mismatch",
  "requests": [
    { "method": "POST", "path": "/admin/releases/stage" },
    { "method": "POST", "path": "/admin/releases/commit" }
  ],
  "canceledStage": false
}
BUG_REPRODUCED: commit 失败后未调用 DELETE /admin/releases/stage/:token
```

进程退出码为 `1`。

### 影响与建议

- 影响：stage 成功但 commit 因 sha512、清单 JSON、大小校验等业务错误失败时，暂存目录不会主动释放，只能等服务端 6 小时 TTL；同时 CLI 行为与 `reference/release.md` 和后端端点契约不一致。该问题不会造成错误发布。
- 建议：在 commit 外包 `try/catch`，对明确的 commit 业务失败 best-effort 调用 `DELETE /admin/releases/stage/${encodeURIComponent(token)}`，取消请求本身失败只记录 debug/warning，不覆盖原始发布错误；随后重新抛出原错误。网络超时/5xx 是否自动取消可再按“commit 可能已在服务端成功”的语义细化，但当前文档承诺的取消路径完全缺失。

---

## 验证记录与清理

临时验证用例/脚本运行结果：

- 后端临时 Vitest：`2 failed`，分别复现“上周窗口”和“非 JSON 错误摘要为成功”。
- 管理后台临时 Vitest：emoji 截断用例失败，输出 `expected true to be false`。
- 桌面端临时 Vitest：`1 failed`，复现 `currentVersion` 初始值为 JSON 原文。
- release mock 脚本：退出码 `1`，`canceledStage: false`。

复现用临时文件在确认问题后已删除；随后已按上述建议完成修复，并把回归断言补入既有测试文件。发版说明见 `changelog/unreleased/2026-12-20-review-bugfixes.md`。

修复后验证：

```text
backend-ts 全量测试：首次 8300 passed / 1 failed；唯一失败是 admin.routes.spec 固化了旧的 lastWeek=[7,10]，已同步改为 [7,4]
backend-ts 受影响定向测试：Test Files 3 passed (3)，Tests 67 passed (67)
backend-ts npm run build：exit 0
admin npm run build：exit 0；toolDisplay.spec.ts：54 passed
desktop npm run build：exit 0；useVersionCheck.local-baseline.test.ts：3 passed
skills/mao-cli npm test：36 passed
```

本文档保留为评审与复现记录；修复代码、永久回归测试和 changelog 碎片随本次提交一起推送，未执行部署或发布脚本。
