# 2026-12-24 逻辑 BUG 评审与测试验证

- 日期：2026-12-24
- 范围：桌面端会话收藏与本地设备选择、信号哨兵判定
- 验证环境：Node `v24.3.0`；desktop Vitest `v4.1.10`；backend-ts Vitest `v3.2.7`
- 结论：以下 7 个问题均用临时测试复现确认。验证文件运行后已删除，本文保留最小复现用例与实际失败输出。本次未修改业务代码。
- 与已有文档的关系：不重复 `docs/code-review/2026-12-23-verified-logic-bugs.md`、`2026-12-20-verified-logic-bugs.md`，也不重复已修复的「5 段 cron 一次性判定」和「cron 日/周 OR 语义」。
- 复核：原评审 9 条，复核后保留 7 条，移除 2 条价值不高的定时任务条目（见文末「复核移除」）。

---

## 结论摘要

| # | 模块 | 严重度 | 位置 | 问题 | 验证结果 |
|---|------|--------|------|------|----------|
| 1 | desktop 收藏 | 高 | `stores/session/list.ts:923-931,1099-1108` | 只存在于过滤旁路表的会话，收藏后被残缺实体盖掉；右键菜单读不到已收藏状态 | `expected undefined to be '搜索命中的会话'`；菜单断言 `expected false to be true` |
| 2 | desktop 设备 | 高 | `stores/session/list.ts:868-877` | 设备列表请求失败被写成空列表，浏览器新建 LOCAL 会被当成「没有设备」 | `expected [] to have a length of 1` |
| 3 | desktop 设备 | 高 | `LocalDeviceWorkspacePicker.vue:133-154` | 快速切换设备时，后返回的旧设备工作区覆盖当前设备 | `expected ['/remote/b'] to deeply equal ['/remote/a2']` |
| 4 | desktop 收藏 | 中 | `stores/session/list.ts:609-631,1099-1111` | 收藏列表在途响应会把已成功的取消收藏盖回去 | `expected ['1'] to deeply equal []` |
| 5 | desktop 设备 | 高 | `composables/useChat.ts:467-494` | 已选远程设备且工作区为空时，本机选中的目录被绑到远程设备 | `expected 'dev-remote' to be 'dev-local'` |
| 6 | 信号哨兵 | 中 | `watcher.logic.ts:83-86` | JSON_FIELD 用 `JSON.stringify` 比较，对象键序变化被当成内容变化 | 两个哈希不相等 |
| 7 | 信号哨兵 | 中 | `probe-client.ts:176-181` | STATUS_CODE 模式下 302 被当成探针失败，状态变化不会触发 | `expected false to be true` |

---

## BUG-1：过滤结果里收藏会话，会用残缺实体盖掉整行

### 代码位置

- `desktop/src/stores/session/list.ts:365-375`：`ensureFilterEntities` 只把过滤命中写入旁路表 `filterEntities`，不进 `sessionEntities`
- `desktop/src/stores/session/list.ts:923-931`：`updateSession` 在主表没有该 id 时，用 `{ id }` 补一条实体
- `desktop/src/stores/session/list.ts:1099-1108`：`setSessionFavorite` 成功后调用 `updateSession(sid, { isFavorite })`
- `desktop/src/components/task/TaskIndexPanel.vue:1908-1911`：过滤行取值是 `getSessionEntity(id) ?? findFilterEntity(id)`
- `desktop/src/components/task/TaskIndexPanel.vue:936-945`：右键菜单的收藏状态只读 `getSessionEntity`

### 错误行为

列表过滤命中、但不在当前分组预览窗口里的会话，只存在 `filterEntities`。点星标收藏后，`updateSession` 写入一条只有 `id` 和 `isFavorite` 的主表实体。过滤行优先读主表，完整搜索行被替换，标题和工作区丢失。

同一条会话若原本已收藏，右键菜单因为主表没有实体，会显示「收藏」。再点一次发出的仍是 `favorite: true`，无法从菜单取消收藏。行上的星标读的是行数据本身，所以星标和菜单会不一致。

### 正确预期

收藏只改收藏标记。过滤行继续使用旁路表里的完整会话。菜单和星标都以该会话真实的 `isFavorite` 为准。

### 最小复现

```ts
const store = useSessionStore()
store.ensureFilterEntities([makeSession('88', { title: '搜索命中的会话', isFavorite: true })])
mockPatch.mockResolvedValueOnce({ data: { isFavorite: true } })
await store.setSessionFavorite('88', true)
const row = store.getSessionEntity('88') ?? store.findFilterEntity('88')
expect(row?.title).toBe('搜索命中的会话')

// 右键菜单只读主表
expect(!!store.getSessionEntity('88')?.isFavorite).toBe(true)
```

### 实际失败输出

```text
FAIL  ... > BUG1 过滤旁路会话收藏后，主表残缺实体不得盖掉完整行
AssertionError: expected undefined to be '搜索命中的会话'

FAIL  ... > BUG1b 旁路表已收藏会话，右键菜单不得当成未收藏
AssertionError: expected false to be true
```

---

## BUG-2：设备列表请求失败会被当成「没有设备」

### 代码位置

`desktop/src/stores/session/list.ts:868-877`

```ts
async function fetchMyDevices(deviceId?: string | null): Promise<MyDevicesVo> {
  try {
    const { data } = await api.get('/users/me/devices', {
      params: deviceId ? { deviceId } : undefined,
    })
    myDevices.value = (data || { localDevices: [], onlineClients: [] }) as MyDevicesVo
  } catch {
    myDevices.value = { localDevices: [], onlineClients: [] }
  }
  return myDevices.value
}
```

调用方：

- `desktop/src/views/task/TaskView.vue:1506-1518`：进入新建任务时，浏览器且当前为 LOCAL，若 `canCreateLocalDevices().length === 0`，静默改成 CLOUD
- `desktop/src/views/settings/DevicesView.vue:176-184,247-250`：进入页面和每 10 秒轮询都走同一函数
- `desktop/src/components/chat/ChatInput.vue:1218-1221`：切到 LOCAL 时若列表为空会再拉一次，失败后提示「请先在电脑上打开桌面客户端」

### 错误行为

网络或接口失败被吞掉，并把已成功拿到的设备列表写成空数组。一次失败就会让浏览器新建本地任务回落云端，设置页已展示的设备也会被清空。这和「成功返回空列表」无法区分。

### 正确预期

请求失败应保留上一次成功结果。只有确认没有可创建本地任务的在线设备时，才回落 CLOUD。

### 最小复现

```ts
mockGet.mockResolvedValueOnce({ data: { localDevices: [device('dev-a', 'A')], onlineClients: [] } })
await store.fetchMyDevices()
mockGet.mockRejectedValueOnce(new Error('network'))
await store.fetchMyDevices()
expect(store.canCreateLocalDevices()).toHaveLength(1)
```

### 实际失败输出

```text
FAIL  ... > BUG2 设备列表请求失败不得清空上一次成功结果
AssertionError: expected [] to have a length of 1 but got +0
```

---

## BUG-3：快速切换本地设备时，工作区列表会串到另一台设备

### 代码位置

- `desktop/src/stores/session/list.ts:879-888`：`fetchDeviceLocalWorkspaces` 没有请求序号，后返回的响应直接覆盖 `deviceLocalWorkspaces`
- `desktop/src/components/chat/LocalDeviceWorkspacePicker.vue:133-154`：`chooseDevice` 用这次请求返回时 store 里的当前列表，并可能把路径写进 `modelValue`

### 错误行为

`deviceLocalWorkspaces` 是单例。先选设备 A，再立刻选设备 B，若 A 的响应晚于 B 返回，列表会被 A 的工作区覆盖。此时选中设备已是 B，发送会带上 B 的 `targetDeviceId` 和 A 的路径。路径不在 B 的白名单时创建失败；若两台机器恰好有相同路径字符串，会话会绑到 B，但目录是按 A 选出来的。

### 正确预期

工作区列表和自动选中的路径必须属于当前选中的设备。过期响应应丢弃。

### 最小复现

挂载 `LocalDeviceWorkspacePicker`，设备列表返回 A、B。挂载后自动选中 A 并拿到 `/remote/a`。随后点击 B，再点回 A，并让 A 的第二次请求先返回 `/remote/a2`，B 的请求后返回 `/remote/b`。

```ts
expect(store.selectedLocalDeviceId).toBe('dev-a')
expect(store.deviceLocalWorkspaces.map((item) => item.workspace)).toEqual(['/remote/a2'])
expect(emitted.at(-1)).toBe('/remote/a2')
```

### 实际失败输出

```text
FAIL  ... > 后返回的旧设备工作区不得覆盖当前选中设备
AssertionError: expected [ '/remote/b' ] to deeply equal [ '/remote/a2' ]
```

选中设备仍是 `dev-a`，但工作区列表已被后返回的 B 覆盖成 `/remote/b`。

---

## BUG-4：收藏列表的在途请求会把刚完成的取消收藏盖回去

### 代码位置

- `desktop/src/stores/session/list.ts:609-631`：`fetchFavoriteSessions` 用序号丢弃过期拉取，但不管收藏写入
- `desktop/src/stores/session/list.ts:1099-1111`：`setSessionFavorite` 成功后改本地投影，不提升 `fetchFavoriteSeq`
- `desktop/src/components/task/TaskIndexPanel.vue` 刷新，以及 `unarchiveSession` 在 `favoritesLoaded` 时，都会静默重拉收藏列表

### 错误行为

收藏视图已加载后，刷新会发起 `GET /sessions/favorites`。若此时取消收藏已经成功，本地已把该行移出投影，但更早发出的列表响应仍带着旧数据，回来后整表覆盖。已取消收藏的会话重新出现，实体上的 `isFavorite` 也被旧快照写回 true。反过来，拉取期间新收藏的会话会被旧列表冲掉。

### 正确预期

收藏写入成功后，早于该写入发出的列表响应不得覆盖投影；或写入后使在途列表请求失效并重拉。

### 最小复现

```ts
await store.fetchFavoriteSessions() // 列表含会话 1
const inflight = store.fetchFavoriteSessions(true) // 响应挂起
await store.setSessionFavorite('1', false)
resolveList({ data: { items: [makeSession('1', { isFavorite: true })] } })
await inflight
expect(store.favoriteSessionIds).toEqual([])
expect(store.getSessionEntity('1')?.isFavorite).toBe(false)
```

### 实际失败输出

```text
FAIL  ... > BUG4 收藏列表在途响应不得盖掉已成功的取消收藏
AssertionError: expected [ '1' ] to deeply equal []
```

---

## BUG-5：桌面端选了远程设备但工作区为空时，本机选目录仍绑定远程设备

### 代码位置

- `desktop/src/composables/useChat.ts:467-494`
- `desktop/src/stores/session/list.ts:760-773`
- `desktop/src/components/chat/LocalDeviceWorkspacePicker.vue:40-46,86-88`

### 错误行为

Electron 新建 LOCAL 且 `workspace` 为空时，发送会弹出本机目录选择框。选完目录后，只要 `selectedLocalDevice()` 有值，创建请求就绑定这台已选设备，不再判断它是不是本机。

远程设备没有可用工作区、默认目录也不可用时，选择器不会写入工作区，这个条件可以成立。结果是：目录是本机刚选的，执行端却是远程设备。若该路径字符串不在远程设备白名单，创建被拒绝；若远程设备恰好有同名路径，会话会建在远程机器的同名目录上。

### 正确预期

本机目录选择只应绑定本机。已选远程设备时，工作区必须来自该设备的工作区列表或默认目录，不能把本机选中的路径绑到远程设备。

### 最小复现

```ts
store.selectLocalDevice('dev-remote') // current: false
chat.workspace.value = ''
// selectDirectory 返回 /Users/me/local-picked
await chat.sendMessage('hi')
expect(payload.workspace).toBe('/Users/me/local-picked')
expect(payload.targetDeviceId).toBe('dev-local')
```

### 实际失败输出

```text
FAIL  ... > 本机目录选择不得绑到已选的远程设备
AssertionError: expected 'dev-remote' to be 'dev-local'
Expected: "dev-local"
Received: "dev-remote"
```

用例同时断言了 `payload.workspace` 已是本机刚选的路径，说明创建请求确实把本机目录和远程设备绑在了一起。

---

## BUG-6：JSON_FIELD 用 `JSON.stringify` 比较，键序变化会被当成内容变化

### 代码位置

`backend-ts/src/signal/watcher.logic.ts:83-86`

```ts
export function normalizeExtractedValue(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value) ?? '';
}
```

`computeValueHash` 和 diff 文本都走这个函数。`runCheck` 用哈希是否变化决定是否触发 Agent。

### 错误行为

提取值是对象或数组时，哈希取决于 `JSON.parse` 后的键插入顺序。内容不变、仅键序变化时：

```text
{"b":1,"a":2}  →  {"b":1,"a":2}
{"a":2,"b":1}  →  {"a":2,"b":1}
```

两串不相等，哈希不同，哨兵判定「变化」并触发会话。很多接口、网关、序列化库不保证对象键序。

### 正确预期

比较前做稳定序列化：对象键排序，数组保持顺序。哈希和 diff 文本必须用同一套规范化。

### 最小复现

```ts
const a = computeValueHash({
  compareMode: 'JSON_FIELD', httpStatus: 200,
  body: '{"data":{"b":1,"a":2}}', bodyBytes: Buffer.from('{"data":{"b":1,"a":2}}'),
  jsonPath: 'data',
})
const b = computeValueHash({
  compareMode: 'JSON_FIELD', httpStatus: 200,
  body: '{"data":{"a":2,"b":1}}', bodyBytes: Buffer.from('{"data":{"a":2,"b":1}}'),
  jsonPath: 'data',
})
expect(a).toBe(b)
```

### 实际失败输出

```text
FAIL  ... > JSON_FIELD 对象键序变化不得当成内容变化
AssertionError: expected 'a1d46c3cdb4e5795c8d637f80daeb578ebb1a…' to be 'd3626ac30a87e6f7a6428233b3c6829997686…'
Expected: "d3626ac30a87e6f7a6428233b3c68299976865fa5508e4267c5415c76af7a772"
Received: "a1d46c3cdb4e5795c8d637f80daeb578ebb1a9a65dc1ed5f11f51794c3c89f3a"
```

---

## BUG-7：STATUS_CODE 模式下，302 被当成探针失败，状态变化不会触发

### 代码位置

- `backend-ts/src/signal/probe-client.ts:8-11`：注释写「任何完成响应的状态码都是合法判定输入（ok=true），只有网络错误 / 超时 / 超大小上限 / 重定向才算失败」
- 同文件 `:176-181`：`status >= 300 && status < 400` 时 `ok: false`，错误为「重定向未跟随」
- `backend-ts/src/signal/watcher.service.ts:688-691`：`!result.ok` 直接 `recordFailure`，不进入 `computeValueHash`
- 方案 `docs/plan/2026-10/2026-10-11-signal-watcher-technical-design.md` 口径自相矛盾：§1.2 决策 10 写「`STATUS_CODE` 模式下任何完成响应的状态码都是合法输入」，§5.2 实现约束 1 / §5.6 分支 a / §9 验收又把 3xx 重定向列为探针失败；实现按后一处口径落成

### 错误行为

HTTP 哨兵允许 STATUS_CODE。目标从 200 变成 302 时：

- 期望：判定值从 `200` 变为 `302`，触发一次
- 实际：本轮记失败、连败 +1、退避；状态码根本不参与比较。若配置了自动停用阈值，连续 3xx 会把哨兵打成 DISABLED

4xx/5xx 仍是 `ok: true`，所以「200 → 503」能触发，「200 → 302」不能。禁止跟随重定向可以保留，但 3xx 本身应作为已完成响应交给 STATUS_CODE 比较（方案两处口径需同步修正）。现有 `probe-client.spec.ts` 把「302 失败」锁成了探针层预期，没有覆盖 STATUS_CODE 模式。

### 正确预期

STATUS_CODE 模式：拿到状态码即成功取样，3xx 与 2xx/4xx/5xx 一样参与比较。HASH / JSON_FIELD 仍可不把重定向响应当判定正文。

### 最小复现

本地 HTTP 服务回 302 和 `Location`，调用 `executeProbe`：

```ts
const result = await executeProbe({ url: `http://127.0.0.1:${port}`, method: 'GET', headers: {}, body: null })
expect(result.httpStatus).toBe(302)
expect(result.ok).toBe(true)
```

`runCheck` 在 `!result.ok` 时直接失败返回，因此探针把 302 标成失败，就足以证明 STATUS_CODE 比较走不到。

### 实际失败输出

```text
FAIL  ... > STATUS_CODE 模式拿到 302 应作为判定输入，而不是探针失败
AssertionError: expected false to be true
 ❯ src/logic-bug-repro-2026-12-24.spec.ts:84:25
     83|       expect(result.httpStatus).toBe(302);
     84|       expect(result.ok).toBe(true);
```

状态码断言已通过，失败点是 `ok === false`。

---

## 验证命令

```bash
cd desktop && npx vitest run \
  src/stores/session/logic-bug-repro-2026-12-23.test.ts \
  src/components/chat/LocalDeviceWorkspacePicker.race.test.ts \
  src/composables/useChat.remote-device-dir.test.ts
# Test Files  3 failed (3)
# Tests  6 failed (6)

cd backend-ts && npx vitest run src/logic-bug-repro-2026-12-24.spec.ts
# Test Files  1 failed (1)
# Tests  4 failed (4)
```

桌面端 6 条失败对应 BUG-1 的两个断言，以及 BUG-2 到 BUG-5。后端 4 条失败覆盖英文月份、`once` 类型、JSON_FIELD 键序、302 四条复现：复核后保留 JSON_FIELD 键序（BUG-6）与 302（BUG-7），另两条已移除。

## 未列入

- 通知开关 `notifyWhenOnline`：主路径在 insert 之后把标记写在内存对象上，再交给 `resolveWebSocket`。当前调用链能对上「在线也推」，没有用测试钉出功能错误。
- 记忆抽取的邮箱兜底：方案 §4.5 的正则表只列手机号、身份证、token、连接串，并写明不追求完整 PII。
- `RESULT_WAKE` 租约过期写成 `FAILED` 时不刷新 `last_activity_at`：读码上与用量分析的失败窗口口径冲突，但本次没有用测试复现，不写入确认清单。

## 复核移除

复核时逐条重新核对代码与触发路径。以下 2 条问题确实存在，但触发条件苛刻、影响有限，修复价值不高，已从清单移除：

- 月份写成英文名（`AUG`）时一次性任务不被识别：需要用户在自由文本 cron 里写英文月份名才会触发；预览会显示 `oneShot=false` 和后续年份的触发点，保存前可见，改写数字月份即可规避。
- 更新接口不校验 `once` 类型：桌面端与 CLI 都传原生布尔，只有直接调 API 且把布尔序列化成字符串（如 `"false"`）才触发，属边界入参校验一致性问题，实际命中概率低。
