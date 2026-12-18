# LOCAL 会话技能目录与提示词路径

## 结论

LOCAL 会话的技能文件路径**只能由执行端提供**，服务端不能按固定模板拼：

| 执行端 | 技能目录 |
|---|---|
| 桌面 Electron | `~/.mao/runtime/<hostKey>/<sid>/skills`（`hostKey` = 服务器 hostname 或 `host_1port`，切换站点会变） |
| mao-agent CLI | `~/.mao/agent-cli/runtime/<sid>/skills` |

`hostKey` 从 2026-09-20（`4ef44732`，通用安装包支持切换服务器）起进入桌面 runtime 路径；此前服务端 `RuntimeDataResolver.formatLocalSkillsPath` 固定拼 `~/.mao/runtime/<sid>/skills`，导致 LOCAL 提示词里的技能路径全部不可读（2026-12-14 修复）。

## 当前协议（2026-12-14 起）

1. 执行端完成 `/v1/skills/sync-package` 解压后，在 `skill_sync_done` 帧里带 **`localSkillsDir`**（`~` 开头的展示路径，不含 SKILL.md）。
2. 服务端 `handleSkillSyncDone` 用 `normalizeReportedLocalSkillsDir` 校验（必须以 `~/` 开头、以 `/skills` 结尾、≤255、无反引号/控制字符/空段/`..`），成功时写入 `session.local_skills_dir`；旧客户端不报时保留上次值，不清空。
3. `HarnessService.buildContext` 把 `session.localSkillsDir` 放进 `AgentExecutionContext.localSkillsDir`；`PromptEngine.buildSkillCatalog` 在 LOCAL 分支用 `RuntimeDataResolver.formatLocalSkillsPath(localSkillsDir, skillName)` 拼 `<dir>/<name>/SKILL.md`。
4. 未上报目录时**不输出** `文件：` 行（也不能输出旧模板路径）：提示词同时去掉「读取下方文件路径」那句，避免 Agent 去读必然不存在的文件。
5. 派生 LOCAL 会话（边路任务 / 子代理 / 边路提升）在自身尚未完成本轮技能同步前，继承父会话的 `localSkillsDir`（同机、同 Agent 技能集）；子代理不做单独技能同步，系统提示词继承父会话的技能清单（2026-12-18 起不再清空），靠这一步拿到可读路径。

## 关键文件

- `backend-ts/db/migration/V229__session_local_skills_dir.sql`：`session.local_skills_dir`
- `backend-ts/src/harness/skill/local-skills-dir.ts`：上报值校验
- `backend-ts/src/session/ws/streaming-ws-handler.ts`：`handleSkillSyncDone` 接收并落库
- `backend-ts/src/harness/core/prompt-engine.ts`：LOCAL 技能目录渲染
- `desktop/electron/localSkills.cjs` + `desktop/src/composables/useStreamWS.ts`：桌面上报
- `agent-cli/src/local/executor.ts`：CLI 上报

## 排障

- 提示词里 LOCAL 技能路径仍不对：先看 `session.local_skills_dir` 是否有值；空值通常是客户端版本未上报或从未完成过技能同步（新会话首次执行前一定会同步）。
- 同一会话桌面 / CLI 都会响应技能同步（同 deviceId），最后上报者覆盖目录；两者都在同一台机器，任一目录都可读，不影响工具执行。
