# 提案：系统技能版本快照与回滚

> Agent 角色提示词已经有版本列表和回滚；系统技能没有。管理后台或 `mao skill-docs upload` 覆盖上传时，`SkillDocService.uploadSkill` 直接往 `SKILLS_DIR` 写文件，旧目录不留底。一份技能往往同时挂在多个 Agent 和多个角色授权上，一次写坏会立刻进入后续会话的技能视图，且无法从产品内回到上一份。本提案只给**后台上传的系统技能**做覆盖前快照、版本列表和回滚；内置技能、个人技能不动。

- 状态：已否决
- 日期：2026-12-23
- 提案总览见 [docs/proposals/README.md](../README.md)
- 规模：中（约 3 人日；1 次迁移；backend 快照目录 + 版本表 + 回滚；admin Skills 列表版本抽屉；mao-cli `skill-docs versions` / `rollback`；desktop 无改动）
- 关联：`backend-ts/src/skill/skill-doc.service.ts`（覆盖写盘、内置技能 409）、`backend-ts/src/agent/agent-prompt-version`（提示词版本交互范本）、`admin/src/views/skill/SkillListView.vue`、`skills/mao-cli/reference/skill-docs.md`

## 1. 背景与现状

| 现状 | 问题 |
|---|---|
| 系统技能上传按目录名覆盖写入 | 旧 `SKILL.md` 与附属文件当场消失 |
| 内置技能禁止上传覆盖、禁止删除 | 上传技能没有对等的安全网 |
| Agent 提示词有 `agent_prompt_versions`，可预览、可回滚且回滚本身再记一版 | 技能作为 Agent 能力的另一半，变更不可追溯 |
| 技能视图按 (user, agent, skill) 物化，下一轮 `syncToSession` 才更新 | 坏技能不会改写进行中的这一轮，但下一轮全员新会话都会吃到 |
| 删除系统技能会摘掉 Agent 名单和角色授权 | 删错同样无法从产品内恢复目录内容 |

管理员今天的自救办法是自己留 zip 备份。实例上技能一多，这件事不会发生。

## 2. 目标 / 非目标

**目标**

1. 覆盖上传或删除**非内置**系统技能前，把当前目录整树复制到快照根 `{SKILLS_DIR}/.versions/{skillName}/{version}/`，并在 `skill_doc_version` 记一行：版本号、操作者、来源（UPLOAD / DELETE / ROLLBACK）、时间、内容指纹。
2. 每个技能保留最近 20 个版本；超出删最旧快照目录和表行。内置技能不产生版本。
3. 管理后台系统 Skills 行增加「版本」：列表展示版本号、时间、操作者、来源；可预览该版 `SKILL.md` 正文；可回滚。回滚=用该快照替换当前目录，并再记一条来源为 ROLLBACK 的新版本（当前内容先被快照）。交互对齐 Agent 提示词回滚：旧版本不删，可再滚回去。
4. 首次给存量技能补 v1：升级迁移不扫盘。某个技能在本功能上线后**第一次**被覆盖或删除时，先把当时磁盘内容记为 v1，再执行覆盖/删除。从未再被改过的技能，版本列表为空，页面说明「尚无版本，下次覆盖或删除时开始记录」。
5. 回滚与覆盖后走现有 `skillLoader.invalidateCache()`，不主动重建容器；与今天改技能后的生效时机相同。
6. `mao skill-docs versions --name`、`mao skill-docs rollback --name --version` 与后台同权（`skill:read` / `skill:write`）。

**非目标**

- 不做个人技能版本。个人技能由用户自己上传，坏了再传一次即可；且按用户分目录，版本面会乘上用户数。
- 不给内置技能做版本。它们随仓库发版，回滚走 git。
- 不做技能内容在线编辑器。继续用目录包上传。
- 不做跨技能打包回滚、不做「回滚到某时刻全库」。
- 不做版本 diff 视图（首版预览 `SKILL.md` 即可；附属脚本是否变更用版本说明里的文件数/指纹区分）。
- 不在 LOCAL 同步包里带版本历史。
- 不把 `.versions` 暴露给 Agent 文件工具或工作区文件树。

## 3. 方案设计

### 3.1 数据与磁盘

```sql
CREATE TABLE skill_doc_version (
  id            BIGINT AUTO_INCREMENT PRIMARY KEY,
  skill_name    VARCHAR(128) NOT NULL,
  version       INT NOT NULL,
  source        VARCHAR(16) NOT NULL COMMENT 'UPLOAD / DELETE / ROLLBACK / BASELINE',
  content_sha256 CHAR(64) NOT NULL,
  file_count    INT NOT NULL,
  actor_user_id BIGINT NULL,
  created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uk_skill_ver (skill_name, version),
  KEY idx_skill_ver_name_time (skill_name, created_at)
);
```

快照目录对技能加载器不可见：`SkillLoader` 继续只扫 `SKILLS_DIR` 下一层技能目录，忽略 `.versions`。删除技能时：先打快照（来源 DELETE），再删工作目录；版本行保留，直到该技能名再次上传后仍按 20 条裁剪。技能名再次上传视为同一技能的后续版本，不新开序号空间。

内容指纹：对快照内相对路径排序后，把 `path + sha256(file)` 再哈希。回滚前若目标指纹与当前工作目录相同，直接成功、不写新版本。

### 3.2 写入顺序

覆盖上传（已有目录时）：

1. 若该技能尚无版本行，先把当前目录记为 BASELINE v1。
2. 将上传内容写到暂存目录并校验 `SKILL.md`（沿用现有校验）。
3. 暂存目录原子替换工作目录（现有 stage/swap 口径能复用则复用；今天 `uploadSkill` 仍是逐文件覆盖，本提案借机改成按技能目录替换，避免半新半旧）。
4. 记 UPLOAD 新版本（内容是替换后的新树）。
5. 裁剪超过 20 的旧版本。

删除：BASELINE（若需要）→ DELETE 快照 → 删工作目录 → 摘 Agent 名单与角色授权（现有逻辑）。

回滚：把当前树记为 ROLLBACK 前的快照 → 用目标版本目录替换工作目录 → 再记一条 ROLLBACK，来源版本号写入备注字段或 `source` 旁的 `restored_from_version`。

### 3.3 接口

| 方法 | 路径 | 权限 |
|---|---|---|
| GET | `/v1/skill-docs/:name/versions` | `skill:read` |
| GET | `/v1/skill-docs/:name/versions/:version` | `skill:read`（返回该版 SKILL.md 与文件清单） |
| POST | `/v1/skill-docs/:name/versions/:version/rollback` | `skill:write` |

内置技能调这些接口返回 409，与删除口径一致。

### 3.4 管理后台

系统 Skills 行操作增加「版本」。抽屉内表格 + 预览 +「回滚到此版本」确认框，确认文案写明：将立即替换当前技能目录，已开会话下一轮才会用到新内容。

## 4. 改动面（预估）

| 层 | 改动 | 量级 |
|---|---|---|
| backend DB | 新迁移 | ~20 行 SQL |
| backend | 快照/裁剪/回滚服务；`uploadSkill` 改为先快照再按目录替换；删除路径挂钩 | ~250 行 |
| backend 测试 | 覆盖产生版本、内置拒绝、回滚可再滚、裁剪 20、删除后仍能看到版本、指纹相同短路 | ~180 行 |
| admin | 版本抽屉 | ~120 行 |
| mao-cli | versions / rollback 命令与文档 | ~80 行 |

## 5. 验收

| 场景 | 期望 |
|---|---|
| 覆盖上传已有系统技能 | 版本列表出现新版本；可预览上一版 `SKILL.md`；磁盘 `.versions` 有对应目录 |
| 回滚到上一版 | 工作目录内容回到该版；再多一条 ROLLBACK 版本；Agent 下一轮会话读到回滚后的正文 |
| 连续回滚两次 | 能回到更早版本，历史不被删 |
| 上传内置技能同名包 | 仍 409，不产生版本 |
| 删除上传技能后再用同名重新上传 | 版本号继续递增，旧快照仍可回滚 |
| 第 21 次变更 | 最旧版本目录与表行被删，最近 20 条仍在 |
| 功能上线后从未改过的旧技能 | 版本列表为空；第一次覆盖时先出现 BASELINE |
| 回归 | `cd backend-ts && npm test`、`cd admin && npm run build` 通过 |

## 6. 风险与回退

| 风险 | 对策 |
|---|---|
| 快照占盘 | 每技能 20 版上限；单技能上传本身已有 500 文件 / 50MB 限制，快照总量可控。超限裁剪失败只告警，不阻断本次上传 |
| 覆盖改成目录替换时半新半旧 | 暂存目录校验通过后再 rename 交换；失败保留旧目录 |
| `.versions` 被技能扫描误当成技能 | 加载器忽略点目录；单测锁「列表不出现 .versions」 |
| 回滚后角色授权/Agent 名单已摘掉 | 删除导致的回滚只恢复目录，不自动恢复授权；确认框写明需重新勾选 Agent / 角色。覆盖回滚不碰授权 |
| 回退 | 停止写快照即可；已有版本表与目录不影响加载 |

## 7. 待决策点

1. **删除后是否允许从版本把技能「恢复出来」？** 现方案允许：版本抽屉在技能已删除时仍能从 Skills 页「已删除但仍有版本」入口恢复目录；Agent 名单不自动恢复。若不想做恢复入口，删除后的版本只留档、要恢复只能重新上传。
2. **保留版本数 20 是否要做成系统设置？** 现方案写死 20，避免再加配置项。
3. **覆盖上传是否改为整目录替换？** 现方案借机改掉逐文件覆盖。若评审希望零行为变化，可只在覆盖前快照，写盘路径保持今天的逐文件写入。
