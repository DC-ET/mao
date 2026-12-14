# open-computer-use 同步手册

本文件面向维护者，**不在技能目录内**（`skills/bundled/open-computer-use/` 会被整包复制进每个会话副本并挂进 CLOUD 容器，维护者手册不随之下发）。

## 源

- 仓库：`https://github.com/iFurySt/open-computer-use`（MIT）
- 路径：`skills/open-computer-use/`（`SKILL.md` + `references/{installation,usage,troubleshooting}.md` + `agents/openai.yaml`）
- 收编基线：commit `9cd68cdb86abdf65b547783f0c4255f154ea5d45`（2026-12-12，上游版本 1.1.7）

## 目录约定

| 文件 | 来源 | 同步方式 |
|---|---|---|
| `SKILL.md` | 上游 | 覆盖拷贝 + 重放补丁 P1 |
| `references/*.md` | 上游 | 覆盖拷贝，逐字节一致 |
| `agents/openai.yaml` | 上游 | 覆盖拷贝，逐字节一致（Mao 不消费，保留以降低同步成本） |
| `mao-runtime.md` | Mao | **不要覆盖**（rsync 排除） |
| `LICENSE` | 上游根目录 `LICENSE` | 首次收编时拷入；**不要覆盖**（rsync 排除） |

## 步骤

以下命令都在**仓库根**执行。

```sh
# 1. 取上游最新（浅克隆即可；已存在则更新）
rm -rf /tmp/ocu-upstream
git clone --depth 1 https://github.com/iFurySt/open-computer-use.git /tmp/ocu-upstream
git -C /tmp/ocu-upstream log -1 --format='%H %ad %s'

# 2. 覆盖拷贝（保留 mao-runtime.md 与 LICENSE）
rsync -a --delete \
  --exclude mao-runtime.md --exclude LICENSE \
  /tmp/ocu-upstream/skills/open-computer-use/ \
  skills/bundled/open-computer-use/

# 3. 重放补丁 P1（见下节，锚点：# Open Computer Use 标题之后、## Overview 之前）

# 4. 校验
grep -q 'mao-runtime.md' skills/bundled/open-computer-use/SKILL.md && echo "P1 ok"
grep -q '^# Open Computer Use' skills/bundled/open-computer-use/SKILL.md && echo "anchor ok"

# 5. 解析真实文件（不是临时目录用例）：frontmatter 非法会让后端起不来
cd backend-ts && npm test -- skill-deps.service && cd ..
```

`npm test -- builtin-skill-catalog` 只覆盖目录扫描逻辑（临时目录用例），**不解析真实的 bundled 文件**；`skill-deps.service.spec.ts` 里有一条用例会 `locateBuiltinRoot()` + `BuiltinSkillCatalog().load()` 加载仓库真实内置技能（`backend-ts/src/skill-deps/skill-deps.service.spec.ts`），所以第 5 步用它，是 CI 里已有的守卫。发布前再在 dev 环境起一次后端——`BuiltinSkillCatalog` 在启动时解析 bundled 技能，frontmatter 非法会让进程直接抛错退出（不是「技能不可用」而是「服务不可用」）。

## 补丁 P1（原文存档，重放时原样粘贴）

位置：`# Open Computer Use` 一级标题之后、`## Overview` 之前。

```markdown
> **当前运行时（Mao）**：默认按 CLI 方式操作；Mao 也支持把 `ocu mcp` 注册为 MCP server（LOCAL 由桌面主进程代理，stdio 须填绝对路径），属可选通道。**Mao 的模型看不到截图**：`ocu call` 默认会把截图 base64 打进 stdout 并冲掉 AX 树，观察请用 `ocu snapshot` 或显式 `include_screenshot:false`。首次执行 GUI 任务前先阅读 [mao-runtime.md](mao-runtime.md)——其中包含 Mao 运行时事实、环境短路、`doctor --json` 静默自检、跨调用 `element_index` 限制、持久 REPL 用法与 Mao 附加安全规则；与本文冲突时以该文件为准。不要执行上游文档里的 `install-*-mcp` / `npx skills add`（那是给其它宿主的安装器，会改用户机器上其它工具的配置）。
```

## 同步后检查清单

1. `mao-runtime.md` 的「已验证版本」是否需要更新（上游版本 / 工具面变化时）。
2. 上游是否新增 / 改名 / 删除 references 文件：`SKILL.md` 的 References 段会自带链接，确认 P1 锚点仍在。
3. 上游工具面是否变化（新工具 / 参数 / 默认值）：实测后更新 `mao-runtime.md` 的「观察语义」与「不要做的事」；特别确认 `get_app_state` 的 `include_screenshot` 默认值是否仍为 `true`（若是，截图洪泛风险仍在）。
4. 上游文档是否新增会改用户机器的安装命令（`install-*-mcp`、`npx skills add`、Homebrew 等），有则在覆盖层补一条禁止。
5. `agents/openai.yaml` 是否仍只是展示元数据（无脚本、无 URL 调用）。
6. 红线：目录内无二进制、无 `node_modules`；`LICENSE` 未被 `--delete` 冲掉。
7. 逐字节校验（`SKILL.md` 因 P1 排除）：

```sh
diff -r --exclude SKILL.md --exclude mao-runtime.md --exclude LICENSE \
  /tmp/ocu-upstream/skills/open-computer-use/ skills/bundled/open-computer-use/
```

## 回滚

```sh
git checkout -- skills/bundled/open-computer-use
git clean -fd skills/bundled/open-computer-use   # 清掉本次同步新增的未跟踪文件
# 重启后端
```

## 同步日志

| 日期 | 上游 commit | 上游版本 | 摘要 |
|---|---|---|---|
| 2026-12-14 | `9cd68cd` | 1.1.7 | 首次收编：SKILL.md + P1、references、agents/openai.yaml、LICENSE；覆盖层 `mao-runtime.md` |
