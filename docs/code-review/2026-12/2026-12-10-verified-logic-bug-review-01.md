# 逻辑 BUG 审查报告（2026-12-10，6 个确认项）

- **日期**：2026-12-10
- **状态**：已全部修复。本轮审查、复现与测试补充时**未修改产品源码**；同日复核后逐项修复，审查锚点从 `it.fails` 转为正式通过用例，独立复现脚本移入 `skills/mao-cli/test/args-empty-number.test.js` 并转正。修复内容见 `changelog/unreleased/2026-12-10-logic-bug-fixes-1210.md`。
- **审查方式**：4 个只读代理并行扫描 backend-ts、desktop、admin、agent-cli / shared；代理因模型额度中断后，其留下的线索仅作为候选，主会话逐条重新读码、写测试并实跑验证。主会话另复核了发布暂存 / 上传队列、飞书群元数据、安卓壳与 CLI 参数解析等近期改动。
- **运行环境**：本机默认 `node` 为 v14.19.0，实跑使用 `/Users/yangjiayi/.nvm/versions/node/v22.22.2/bin`（Node v22.22.2）。
- **新增测试**：
  - `backend-ts/src/logic-bug-review-2026-12-10.spec.ts`
  - `agent-cli/test/logic-bug-review-2026-12-10.spec.ts`
  - `skills/mao-cli/test/args-empty-number.test.js`

---

## 确认清单

| # | 严重度 | 位置 | 一句话 |
|---|---|---|---|
| BUG-1 | 中 | `backend-ts/src/release/release.service.ts:27,81-87,241-263,305-314`；`desktop/src/utils/client-download.ts:40-44` | `latest-linux.yml` 未纳入发布清单集合：manifest-last、sha512 / size 校验、删除引用保护都漏掉 Linux 清单 |
| BUG-2 | 中 | `backend-ts/src/release/release.service.ts:24-27,68-78,305-314` | `.deb` / `.AppImage` 不在发布服务允许扩展名内；Web 下载入口已支持 Linux，Linux 包上传 / 删除会被后端拒绝 |
| BUG-3 | 中 | `backend-ts/src/session/util/tool-result-summarizer.ts:45-53,238-241` | 工具结果摘要按 UTF-16 码元 `slice`，切点落在 emoji 代理对中间时产生孤代理 / 乱码 |
| BUG-4 | 高 | `agent-cli/src/local/deny-list.ts:22-25,54-63` | 默认拒绝清单只覆盖 `~/.ssh`、`/root/.ssh`、`/home/<user>/.ssh`，macOS 绝对路径 `/Users/<user>/.ssh` 可绕过 |
| BUG-5 | 低-中 | `agent-cli/src/args.ts:200-207,232-237,247-263` | value 型选项把未知长选项 `--bogus` 当成值吞掉，`--agent --bogus chat` 不在解析期报错，错误延后到运行期且文案误导 |
| BUG-6 | 低-中 | `skills/mao-cli/lib/args.js:103-125,221-229` | 空串 / 纯空白数字选项被 `Number('')` / `Number('   ')` 解析成 `0`，`requireNumber` 不再报“缺少必填参数” |

> BUG-1 与 BUG-2 同属 Linux 发布契约缺口：一个是清单名 / 引用保护漏配，一个是产物扩展名漏配；测试中分别用两个锚点复现。测试文件内编号为 BUG-1～BUG-5，BUG-6 对应独立 mao-cli 复现脚本；按用例名定位即可。

---

## BUG-1：`latest-linux.yml` 未被当作发布清单，manifest-last 与删除保护漏掉 Linux

**位置**：

- `backend-ts/src/release/release.service.ts:27`

  ```ts
  const MANIFEST_NAMES = new Set(['latest-mac.yml', 'latest.yml', 'android-latest.json']);
  ```

- 排序：`release.service.ts:81-87`，`commitOrder()` 只把 `MANIFEST_NAMES` 中的文件放到最后。
- commit 校验：`release.service.ts:241-263`，只遍历 `MANIFEST_NAMES` 解析引用、sha512、size。
- 删除保护：`release.service.ts:305-314`，`remove()` 只遍历 `MANIFEST_NAMES` 检查安装包是否仍被清单引用。
- 前端契约已包含 Linux：`desktop/src/utils/client-download.ts:40-44`

  ```ts
  const MANIFEST_BY_PLATFORM: Record<ClientPlatform, string> = {
    mac: 'latest-mac.yml',
    win: 'latest.yml',
    linux: 'latest-linux.yml',
  }
  ```

  且 `client-download.ts:233-237` 会从 Linux 清单中选择 `.AppImage` / `.deb`。

**触发前提**：`desktop/package.json` 的 electron-builder 配置当前只有 mac（dmg/zip）与 win（nsis）目标，没有 Linux 打包目标——正常构建流程不会产出 Linux 包。但 Web 下载入口的 Linux 分支已实现（Linux 用户访问站点时会请求 `latest-linux.yml`），发布服务作为「接收任意发布产物」的通用工作台，只要往 `/opt/mao-data/uploads/releases` 手工放 Linux 包 / 清单（scp、后续 CI 补 Linux 打包等），本缺口即生效。

**触发**：发布批次包含 `latest-linux.yml`、`mao_0.0.543_amd64.deb`、`latest-mac.yml`、`Mao-0.0.543.dmg`。

**实际排序输出**（探针实跑）：

```json
["Mao-0.0.543.dmg","latest-linux.yml","mao_0.0.543_amd64.deb","latest-mac.yml"]
```

`latest-linux.yml` 被当成普通文件，且因为小写 `l` 排在 `mao_...deb` 前面，不满足“安装包先、更新清单最后”的 manifest-last 语义。删除已发布 Linux 包时，`remove()` 也不会解析 `latest-linux.yml` 的 `files[].url`，因此不会返回“仍被清单引用”。

**预期**：`latest-linux.yml` 与 `latest-mac.yml` / `latest.yml` / `android-latest.json` 同属更新清单：commit 时校验引用与哈希，落位时清单最后，删除被引用安装包时拒绝。

**验证输出**（普通 `it` 实跑，`backend-ts/src/logic-bug-review-2026-12-10.spec.ts`）：

```text
× BUG-1 latest-linux.yml 也是更新清单，必须 manifest-last 排序
  → expected 1 to be greater than 2
...
Test Files  1 failed (1)
Tests       3 failed | 2 passed (5)
```

**修复方向**：将 `latest-linux.yml` 加入 `MANIFEST_NAMES`；复用现有 YAML `files[].url/sha512/size` 解析、commit 校验、`commitOrder()` 与 `remove()` 引用检查。

---

## BUG-2：Linux 安装包扩展名不在发布服务白名单，管理后台无法上传 / 删除 Linux 产物

**位置**：`backend-ts/src/release/release.service.ts:24-27`

```ts
const ALLOWED_EXTENSIONS = new Set(['.yml', '.yaml', '.json', '.zip', '.dmg', '.exe', '.apk', '.blockmap']);
const MANIFEST_NAMES = new Set(['latest-mac.yml', 'latest.yml', 'android-latest.json']);
```

`assertSafeFileName()`（`release.service.ts:68-78`）会拒绝白名单外扩展名；`remove()`（`release.service.ts:305-317`）在检查文件是否存在、是否被清单引用之前先调用 `assertSafeFileName(name)`。

**触发**：

1. 管理后台「系统 → 客户端发布」拖入 `mao_0.0.543_amd64.deb` 或 `Mao-0.0.543.AppImage`；或
2. `/opt/mao-data/uploads/releases` 中已有手工发布的 Linux 包，管理后台文件列表能看到它，选中删除。

**实际失败输出**：

```text
× BUG-2 Linux 安装包扩展名与 latest-linux.yml 删除保护应纳入发布工作台
  → expected [Function] to not throw an error but 'BusinessException: 不支持的文件类型: .deb' was thrown
```

`ReleasePublishView.vue` 的列表 / 批量删除对所有 `service.list()` 返回文件开放，但后端删除接口对 `.deb` / `.AppImage` 直接抛业务错误，前端最终提示“部分文件删除失败”。上传阶段同样会被 `assertSafeFileName()` 拒绝。

**预期**：若 Web 下载入口支持 Linux（`client-download.ts` 与未发布 changelog `2026-12-07-web-client-download-entry.md` 已明确包含 Linux），发布工作台应接受 `.deb` / `.AppImage`（以及实际打包会产出的 `.rpm` / `.tar.gz` 等，按发布口径补齐），并允许列表删除与清单引用保护；若当前不打算支持 Linux 发布工作台，则前端应隐藏 / 禁用对应管理操作，而不是列出文件后让删除请求必失败。当前 electron-builder 未配 Linux 目标（见 BUG-1 触发前提），故近期风险集中在「手工放置的 Linux 包能被列表看到却删不掉」。

**修复方向**：与 BUG-1 同一批对齐 Linux 发布契约：补扩展名白名单、补 `latest-linux.yml` 清单解析；或明确产品边界并在 admin UI 与 API 层给出一致的“不支持”语义。

---

## BUG-3：工具结果摘要按码元硬切，emoji 切点产生孤代理

**位置**：`backend-ts/src/session/util/tool-result-summarizer.ts:45-53`

```ts
function truncate(text: string | null | undefined, max: number): string {
  if (text == null) return '';
  if (text.length <= max) return text;
  return `${text.slice(0, max)}...`;
}
```

Shell 命令摘要在 `tool-result-summarizer.ts:238-241` 调用 `truncate(command, 50)`；同文件还有 URL、错误消息、stdin、搜索词等多处复用。`String.prototype.slice` 按 UTF-16 码元切，不识别代理对。

**触发输入**：

```ts
const command = 'x'.repeat(49) + '🎉'; // 长度 51，🎉 占第 50、51 个码元
summarize('shell', JSON.stringify({ command }), null);
```

`max=50` 时切点落在 emoji 高代理之后、低代理之前。探针实跑摘要为：

```text
"执行 xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\ud83c..."
HAS_LONE= true
```

**影响**：摘要会进入运行轨迹 / 审计 / 可能的 IM 展示链路；孤代理在 JSON 序列化时可能保留为 `\ud83c`，客户端还原后变成 U+FFFD 乱码。这与前几轮在偏好别名、会话预览、signal 片段等位置修过的码元截断是同一类问题，`common/utf8.ts` 已有 `clipByCodePoints()` 正确实现。

**验证输出**：

```text
× BUG-3 工具摘要截断不得在 emoji 代理对中间 slice 出孤代理
  → expected true to be false // Object.is equality
...
Tests  3 failed | 2 passed (5)
```

对照组：ASCII 长命令截断正常，既有 mac 清单排序对照用例通过。

**修复方向**：`truncate()` 改用 `clipByCodePoints(text, max)`，或在截断后回退末尾不完整代理对；省略号长度可维持现状。

---

## BUG-4：macOS 绝对路径 `/Users/<user>/.ssh` 绕过默认拒绝清单

**位置**：`agent-cli/src/local/deny-list.ts:22-25`

```ts
const SENSITIVE_PATH_PATTERNS = [
  { id: 'ssh-write', re: /(^|[^\w])(~|\$HOME|\/root|\/home\/[^/\s]+)\/\.ssh\b/, reason: '禁止操作 ~/.ssh' },
  { id: 'etc-shadow', re: /\/etc\/(passwd|shadow|sudoers)\b/, reason: '禁止改写系统认证文件' },
];
```

执行文本与路径字段分别在 `deny-list.ts:54-63` 的 `checkToolDeny()` 中扫描：`command` / `input` 走 `matchDenyList()`，`path` / `file` / `filePath` / `workdir` 等走 `matchSensitivePath()`。

**实跑探针**：

```text
DENY_PATH= null
DENY_CMD= null
```

即：

```ts
checkToolDeny({ path: '/Users/alice/.ssh/id_rsa', content: 'x' })?.id
matchDenyList('cat /Users/alice/.ssh/id_rsa')?.id
```

当前都返回 `null`。同机对照：`~/.ssh/authorized_keys` 与 `/home/alice/.ssh/id_rsa` 能命中 `ssh-write`。

**为什么是真实防护缺口**：LOCAL 文件工具已改为宽松路径解析（`agent-cli/src/local/sandbox.ts:69-80`，`resolvePathLenient()` 允许工作区外绝对路径），写文件不再由工作区沙箱兜底；`assertNotSymlink()` 只拒绝符号链接。默认拒绝清单是 `.ssh` 等敏感路径的硬门禁，且 `--yolo` 也不能豁免（只能由显式 `--i-know-what-im-doing` 豁免）。macOS 是 agent-cli / Electron 本地执行的主要平台之一，`/Users/<name>/.ssh` 是标准绝对路径。

**验证输出**（普通 `it` 实跑，`agent-cli/test/logic-bug-review-2026-12-10.spec.ts`）：

```text
× BUG-4 macOS 绝对路径 ~/.ssh 等价目录必须被默认拒绝清单拦截
  → expected undefined to be 'ssh-write' // Object.is equality
...
Tests  2 failed | 2 passed (4)
```

对照组：`~/.ssh` 与 `/home/alice/.ssh` 仍被拦截。

**修复方向**：正则补 macOS 用户目录，例如 `/Users\/[^/\s]+`；如需要可同时评估 Windows `C:\Users\...\.ssh` / Git Bash `/c/Users/.../.ssh` 形态，并补对应回归用例。

---

## BUG-5：未知长选项被 value 型选项吞成值，参数错误被静默带入运行

**位置**：`agent-cli/src/args.ts:200-207`

```ts
function looksLikeFlag(token: string | undefined): boolean {
  if (token === undefined) return true;
  if (token === '--') return true;
  if (!token.startsWith('-') || token === '-') return false;
  const bare = token.replace(/^--?/, '').split('=')[0];
  return SPEC_BY_NAME.has(bare) || (token.startsWith('-') && !token.startsWith('--') && SPEC_BY_ALIAS.has(bare));
}
```

value 型选项缺值检查在 `args.ts:232-237`：只有 `looksLikeFlag(next)` 为 true 才抛“缺少值”。长选项解析在 `args.ts:247-254`，未知选项本应进入 `unknownFlag()`，但如果它被前一个 value 选项当成 `next` 消费，解析循环根本不会再看到它。

**实跑探针**：

```text
PARSED= {"positionals":["chat"],"flags":{"agent":"--bogus"},"repeated":{}}
```

即 `parseRawArgs(['--agent', '--bogus', 'chat'])` 不抛错，反而把 `--bogus` 当成 agent 名称。已知选项（如 `--agent --model x`）会正确抛“缺少值”，因为 `SPEC_BY_NAME.has('model')` 为 true；未知选项恰好漏网。

**影响（复核后收窄）**：不是完全静默——下游 `resolveAgent()`（`agent-cli/src/session/session-runner.ts:824-841`）会把 `--bogus` 当 Agent 名查询，最终抛「找不到名为「--bogus」的 Agent」。所以实际后果是**错误延后 + 文案误导**：用户本来该在解析期得到「选项 --agent 缺少值」或「未知选项 --bogus（是否想用 …？）」这种指明拼写错误的提示，现在却先白跑一次 agents 列表请求，再收到一条让人以为是 Agent 名写错的报错。对非 value 型选项或被吞后恰好在后端有语义的值，仍存在静默带错入跑的风险面，但主路径有兜底。修复仍是值得的（一行正则改动、解析期就能拦住），只是严重度从「中」降为「低-中」。

**验证输出**：

```text
× BUG-5 未知长选项不能被 value 型选项当成值吞掉
  → expected [Function] to throw an error
...
Tests  2 failed | 2 passed (4)
```

**修复方向**：`looksLikeFlag()` 对未知长选项 / 短选项也应识别为“看起来像 flag”，同时保留负数（如 `-1`）和单独 `-` 作为值的例外；这样缺值时抛“选项缺少值”，未被消费的未知选项仍由 `unknownFlag()` 给建议。

---

## BUG-6：mao-cli 空串 / 纯空白数字选项变成 `0`，必填数字参数不报缺参

**位置**：`skills/mao-cli/lib/args.js:103-125`

```js
function optionalString(flags, name) {
  const value = getFlag(flags, name);
  if (value === undefined || value === true) return undefined;
  return String(value);
}

function optionalNumber(flags, name) {
  const value = optionalString(flags, name);
  if (value === undefined) return undefined;
  const num = Number(value);
  if (!Number.isFinite(num)) {
    throw createCliError(`参数 --${name} 必须是数字`);
  }
  return num;
}

function requireNumber(flags, name, label) {
  const value = optionalNumber(flags, name);
  if (value === undefined) {
    throw createCliError(`缺少必填参数 --${name}${label ? `（${label}）` : ''}`);
  }
  return value;
}
```

`optionalString()` 不 trim、不把空串视为未提供；`Number('')` 与 `Number('   ')` 都是 `0`。同文件的 `getNumber()`（`args.js:221-229`）至少对 `v === ''` 回落 fallback，但 `optionalNumber()` / `requireNumber()` 这条链没有同步该口径，也没有处理纯空白。

**实跑探针**：

```text
"" optional= 0
"" require= 0
"   " optional= 0
"   " require= 0
```

复现测试：`docs/code-review/repro/2026-12-10-mao-cli-empty-number/args-empty-number.repro.test.js`

```text
not ok 1 - 空串/纯空白数字选项应视为未提供，必填数字参数应报缺参
  optionalNumber("") 应返回 undefined
  actual: 0
# tests 1
# pass 0
# fail 1
```

**影响**：shell 中 `--id="$EMPTY"`、`--timeout-ms=` 或未设置变量展开为空时，可选分页 / 过滤参数变成 `0`，必填 id 也不会在 CLI 边界报“缺少必填参数”，而是带着 `0` 请求后端，错误延后且文案偏离真实原因。`requireNumber` / `optionalNumber` 在 `skills/mao-cli/lib/commands/` 下约 200 处调用（budget、approval-rule、scheduled-task、role 等几乎所有按 id 操作的命令都走这条链），其中 `timeoutMs` 会直接进入 `http.js` 的 `setTimeout`——`--timeout-ms=` 空值会把超时静默变成 0ms，请求立即 abort。agent-cli 的 `optionalText()` / `positiveInt()` 已修过同类空串口径，mao-cli 这套 CommonJS 参数助手仍漏。

**修复方向**：`optionalString()` 或 `optionalNumber()` 中 trim，并将空串 / 纯空白按 `undefined` 处理；`requireNumber()` 即可自然走缺参错误。注意保留合法 `0`（如状态、布尔 0/1）不能被当成缺失——这里只应处理空白字符串，不应把数字 `0` 或非空 `"0"` 转成 undefined。

---

## 测试与回归基线（审查期，修复前）

> 以下为修复前的实跑记录，供追溯；修复后基线见文末「复核结论」。

### 后端锚点

```bash
cd backend-ts
npx vitest run src/logic-bug-review-2026-12-10.spec.ts
```

普通 `it` 首轮实跑：

```text
× BUG-1 ... expected 1 to be greater than 2
× BUG-2 ... BusinessException: 不支持的文件类型: .deb
× BUG-3 ... expected true to be false
Test Files  1 failed (1)
Tests       3 failed | 2 passed (5)
```

转 `it.fails` 固化后：

```text
✓ src/logic-bug-review-2026-12-10.spec.ts (5 tests)
Test Files  1 passed (1)
Tests       5 passed (5)
```

既有发布模块回归：`npx vitest run src/release/release.spec.ts` → `14 passed`。

### agent-cli 锚点

```bash
cd agent-cli
npx vitest run test/logic-bug-review-2026-12-10.spec.ts
```

普通 `it` 首轮实跑：

```text
× BUG-4 ... expected undefined to be 'ssh-write'
× BUG-5 ... expected [Function] to throw an error
Tests  2 failed | 2 passed (4)
```

转 `it.fails` 固化后：

```text
✓ test/logic-bug-review-2026-12-10.spec.ts (4 tests)
Test Files  1 passed (1)
Tests       4 passed (4)
```

既有执行器 / 拒绝清单回归：`npx vitest run test/local-executor.spec.ts` → `37 passed`。

### mao-cli 独立复现

> 审查期曾放 `docs/code-review/repro/2026-12-10-mao-cli-empty-number/`，修复 BUG-6 后已移入
> `skills/mao-cli/test/args-empty-number.test.js` 转为普通通过用例（原复现目录已删除）。转正后：

```bash
cd skills/mao-cli && npm test
# tests 22 / pass 22 / fail 0（原 19 + 新转正 3）
```

---

## 复核结论（2026-12-10 当日，已修复）

逐条重读源码 + 实跑全部锚点后的最终裁定，及修复落点：

| # | 是否存在 | 修复落点 | 验证 |
|---|---|---|---|
| BUG-1 | ✅ 存在 | `MANIFEST_NAMES` 补 `latest-linux.yml`（release.service.ts:27），manifest-last / commit 校验 / 删除引用保护自动生效 | 锚点转正 + BUG-2b commit sha512/size 拦截用例 |
| BUG-2 | ✅ 存在 | `ALLOWED_EXTENSIONS` 补 `.deb` / `.appimage` / `.rpm` / `.tar.gz`（白名单按 `extname().toLowerCase()` 口径全小写） | 锚点转正（上传 + 删除引用保护） |
| BUG-3 | ✅ 存在 | `truncate()` 内部改用 `common/utf8.ts` 现成的 `clipByCodePoints()` | 锚点转正 + ASCII 对照组 |
| BUG-4 | ✅ 存在 | 正则补 `/Users/<user>`、`C:\Users\<user>`（反斜杠）与 Git Bash `/c/Users/<user>`，`.ssh` 前分隔符兼容 `[/\\]` | 锚点转正 + BUG-4b Windows 用例 |
| BUG-5 | ✅ 存在 | `looksLikeFlag()`：长选项一律视为 flag；短选项已知别名视为 flag，未知单字母沿用旧口径（负数 `-1`、单独 `-` 仍可作值） | 锚点转正 + BUG-5b 负数例外用例 |
| BUG-6 | ✅ 存在 | `optionalNumber()` 内 trim 后空串 / 纯空白按未提供处理；**只动数字链**，`optionalString` 全局语义不动（PATCH 型 `--description=` 空串仍有既有含义） | 转正用例 3 条（空串报缺参 / 合法 0 保留 / 非数字仍报错） |

无移除项：6 项均在源码与实跑探针中直接复现，不存在「问题不存在」的误报；严重度调整仅 BUG-5（中 → 低-中）。

修复后回归基线（Node v22.22.2 实跑）：

```text
backend-ts   npm test      → 578 passed | 1 skipped（含锚点 6 例）
agent-cli    npm test      → 74 files, 807 passed | 1 skipped（含锚点 6 例）
mao-cli      npm test      → tests 22 / pass 22 / fail 0（含新转正 3 例）
backend-ts / agent-cli npm run build（tsc）→ 全部通过
```
