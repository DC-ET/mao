# 2026-12-23 逻辑 BUG 评审与测试验证

- 日期：2026-12-23
- 范围：`backend-ts/src/harness/core/`、`backend-ts/src/weixin/`
- 验证环境：Node `v22.22.2`，Vitest v3.2.7
- 结论：以下 2 个问题均用临时 Vitest 用例复现确认；验证文件运行后已删除，本文保留最小复现用例与实际失败输出。本次未修改业务代码。
- 复核：原评审 5 条，复核后保留 2 条，移除 3 条（其中 2 条触发路径/前提不成立、1 条价值不高，见文末「复核移除」）。

---

## 结论摘要

| # | 模块 | 严重度 | 位置 | 问题 | 验证结果 |
|---|------|--------|------|------|----------|
| 1 | harness/核心 | 中 | `background-task-manager.ts:82-84` | `countUnfinished()` 包含已完成但未消费的任务，计数虚高 | 断言失败：`expected 1, received 2` |
| 2 | weixin | 高 | `inbound-processor.ts:263-266` | 消息含图片但所有图片下载失败时，「四空条件」全满 → 静默 return，消息被完全吞掉 | 断言失败：`expected spy to be called 1 times, but got 0 times` |

---

## BUG-1：`countUnfinished()` 把已完成但未消费的任务计入在途数

### 代码位置

`backend-ts/src/harness/core/background-task-manager.ts:82-84`

```ts
countUnfinished(): number {
  return this.tasks.size;   // ← 返回登记表总大小，含 done=true 的任务
}
```

### 问题分析

`this.tasks` Map 中同时存在两种条目：

- `done === false`：真正仍在运行的任务
- `done === true`：已完成但尚未被消费的任务（所属会话还未来取、或 30 分钟内未被回收的跨会话遗留）

方法注释说「未消费（含未完成）任务数：容器 idle 判定用」，但这里 `this.tasks.size` 把上述两类统统算进去，导致系统误认为仍有任务在跑而不空闲。

**预期行为**：只统计 `done === false` 的任务数。

```ts
countUnfinished(): number {
  let count = 0;
  for (const entry of this.tasks.values()) {
    if (!entry.done) count++;
  }
  return count;
}
```

### 复现测试

```ts
import { BackgroundTaskManager } from './background-task-manager.js';

async function flush() { for (let i = 0; i < 5; i++) await Promise.resolve(); }

it('countUnfinished 只应计 done=false 的任务', async () => {
  const mgr = new BackgroundTaskManager();
  // session=1 的任务立即完成
  mgr.submit(1, async () => JSON.stringify({ exit_code: 0, output: 'ok' }));
  // session=2 的任务永不完成
  mgr.submit(2, () => new Promise<string>(() => {}));
  await flush();   // session=1 的 Promise.then 回调运行，entry.done=true
  await mgr.consumeCompletedResults(99);  // 别的会话路过，不领任何结果
  // 实际"仍在跑"只有 1 个
  expect(mgr.countUnfinished()).toBe(1);  // 实际返回 2 → 断言失败
});
```

**实际失败输出：**
```
AssertionError: expected 2 to be 1
Expected: 1
Received: 2
```

### 影响

`countUnfinished()` 经 `container-tool-executor` 的 `unfinishedBackgroundTasks` 由容器内 `runtime-agent` 周期上报为 `pendingTasks`，宿主机 `ContainerRegistry.isBusy()` 据此判定容器忙碌（技术方案 §5.3.1）。

后果：后台任务完成后，若所属会话没有新轮次触发 `consumeCompletedResults`（例如用户发过一条 async shell 任务后不再继续对话），`done=true` 的条目会一直留在登记表里，`pendingTasks > 0` 让 `isBusy()` 恒为真：`reapExpired` 的 idle 回收（以及 `maxLifetimeHours` 过期回收）直接跳过，管理后台「重建容器」也返回 `skipped-busy`，直到有会话再次进入 agent-loop 且距提交超过 30 分钟（回收其他会话的已完成遗留）或进程重启。完成后结果已保存在宿主内存，停容器不会丢失，idle 判定只应保留 `done === false` 的任务。

---

## BUG-2：微信消息含图片但图片全部下载失败时，消息被静默吞掉

### 代码位置

`backend-ts/src/weixin/inbound-processor.ts:263-268`

```ts
const imageResult = await this.downloadImages(message);
const fileResult = await this.downloadFiles(message);
const files = [...imageResult.files, ...fileResult.files];
if ((body == null || body.trim() === '') && imageResult.files.length === 0
  && fileResult.files.length === 0 && fileResult.failedNames.length === 0) {
  console.info(`忽略空消息（无文本无图片无文件）, ...`);
  return;  // ← 消息在此被吞掉
}
```

### 问题分析

条件判断的设计意图：「真正的空消息（无文本、无图片、无文件）」→ 忽略。

但对于「含图片但图片全部下载失败」的场景：

- `body` = `''`（消息无文本）
- `imageResult.files` = `[]`（图片下载全部返回 `null`，无成功条目）
- `imageResult.failedNames` **不存在**（`downloadImages` 只返回 `{ media, files, fileNames }`，**没有 failedNames 字段**）
- `fileResult.files` = `[]`，`fileResult.failedNames` = `[]`

四个条件全满 → 进入 `return`，消息被吞掉，`inboundHandler.onMessage` 不会被调用。

相比之下，`downloadFiles` 的返回值含 `failedNames`（第 418 行），因此文件下载失败会被判断出来、不会走到忽略分支。图片下载失败时却没有类似的失败计数，导致「含图片但图片服务暂时不可达」的消息无声丢失，用户不会收到任何错误提示。

```ts
// downloadFiles 有 failedNames：
private async downloadFiles(...): Promise<{ files: InboundFile[]; failedNames: string[] }>

// downloadImages 没有 failedNames：
private async downloadImages(...): Promise<{ media: DownloadedMedia[]; files: InboundFile[]; fileNames: string[] }>
```

**预期行为**：图片下载失败时维护 `imageFailedNames`，让条件对图片失败同样感知，不将「含图片但下载失败」的消息误判为空消息：

```ts
// downloadImages 返回值增加 failedNames:
const imageResult = await this.downloadImages(message);
// 条件加入图片失败检查：
if (... && imageResult.failedNames.length === 0 && fileResult.failedNames.length === 0) {
```

### 复现测试

```ts
it('含图片的消息在所有图片下载失败时仍应交给 handler 处理', async () => {
  const onMessage = vi.fn(async () => null);
  const mediaService = {
    downloadImage: vi.fn(async () => null),  // 图片全部下载失败
    downloadFile: vi.fn(async () => null),
  };
  const processor = new InboundProcessor(handler, contextTokenRepo, sendService, mediaService, voiceReplyService);
  const message = {
    from_user_id: 'user-1',
    context_token: 'ctx-1',
    item_list: [{ type: 2 /* ITEM_TYPE_IMAGE */, image_item: { media_id: 'img-123' } }],
  };
  await processor.processClaimed('acc-1', message);
  expect(onMessage).toHaveBeenCalledTimes(1);  // 实际 0 → 断言失败，消息被吞
});
```

**实际失败输出：**
```
stdout: 忽略空消息（无文本无图片无文件）, accountId=acc-1, fromUserId=user-1
AssertionError: expected "spy" to be called 1 times, but got 0 times
```

### 影响

**严重度：高**。微信图片消息在图片服务暂时不可达（CDN 限速、微信媒体 API 超时）时整条消息无声丢失，`markDone` 结束后无法重放，用户的信息不可恢复。触发条件是图片下载失败，在网络抖动或微信侧限流时可复现。

---

## 验证记录与清理

验证使用临时测试文件 `backend-ts/src/zz-bugverify-2026-12-23.spec.ts` 和 `backend-ts/src/zz-bugverify-2026-12-23b.spec.ts` 复现；保留项的实际失败输出见各 BUG 章节。

临时验证文件已在验证后删除，本文档为唯一保留记录。本次评审未修改业务代码，修复建议见各 BUG 章节。

## 复核移除

复核时逐条重新核对代码与调用路径。以下 3 条已从清单移除：

- `consumeCompletedResults` catch 分支不删任务：`normalizeResult` 内 `parseObject` 自带 try/catch，之后只对 `JSON.parse` 产物做裁剪与逐级降级，当前实现不存在可抛出的路径；该 catch 属于不可达的防御分支，不构成可触发的逻辑 BUG。
- `ecp-token-provider` 对 disabled 结果也写 60s 缓存：只影响「当前用户 ECP Token」凭证的解析；ECP 登录与配置查询走 `ecpAuth.isEnabled()`，不受该缓存影响。开关切换最长 60s 生效属可接受的缓存 TTL，影响极小。
- `RecordingLlmAdapter.stream` 重试后成功仍记 `success=false`：前提不成立。现有 OpenAI / Anthropic / Responses 适配器的 `onError` 只在终态失败时回调，重试只走 `onRetry`，不存在 `onError → onRetry → 成功` 的顺序；`llm-chat.client.ts` 是 `LlmChatClient`，不经过 `RecordingLlmAdapter`，也没有重试逻辑。

前次评审已排除的 `compareVersions` 预发布版本候选结论不变：`Number.parseInt('1-alpha', 10)` 返回 `1`（前缀数字解析），实际比较 `1 > 0` 结果正确，不构成误报。
