# mao-agent 版本号规范

适用 `agent-cli/`（npm 包 `mao-agent`）。桌面 / Web / 安卓的版本走 changelog 的 `0.0.x`（`scripts/changelog-cut.sh` 分配），与这里无关。

## 唯一来源

- `agent-cli/package.json` 的 `version`，同时 `agent-cli/package-lock.json` 的根 `version` 与 `packages[""].version` 三处必须一致。
- 读它的地方：`getCliVersion()` → `mao-agent --version`、WS auth 首帧 `clientVersion`（管理后台在线设备「额外信息」的 CLI 版本）、`mao-agent update --check` / `update` 的升级判断（`compareVersions(远端 package.json, 当前)`，见 `src/commands/update.ts`）。
- 兼容性协商不靠版本号：服务端按 auth 帧 `capabilities`（`file_op_write` / `attachment_upload` / `git_op` …）分层投递；旧 CLI 未声明能力位即收到升级文案。

## 规则（0.x 阶段）

- 带用户可见变更的 CLI 改动：**同一任务**里写 `changelog/unreleased/` 的 `### 终端 CLI（mao-agent）` 碎片，并升至少 minor（`0.3.0 → 0.4.0`）。
  - 因为 `scripts/install-mao-agent.sh` 默认装 `main`、`mao-agent update` 拉 `main` 比较 `package.json` 版本，不靠 git tag / npm 版本标签，所以版本号必须跟代码一起进 main，而不是等发版切 changelog。
- 纯内部重构 / 单测 / 注释不记碎片，也不必升版本。
- 1.0 之后：破坏性变更 major、特性 minor、修复 patch。
- 一次任务里多端改动各写各的小节；只在 `终端 CLI（mao-agent）` 小节有新增条目时才需要升 CLI 版本。

## 操作

- 升版本号：`node scripts/bump-agent-cli.cjs`（默认 `minor`；可 `patch|major` 或 `--set X.Y.Z`；`--dry-run` 只打印）。脚本同步 `package.json` + `package-lock.json` 三处版本，版本不一致会报错。
- CI 护栏：`.github/workflows/ci.yml` 的 `agent-cli` job 跑 `node scripts/check-agent-cli-version.cjs`（该 job `fetch-depth: 0` 以读 tag）：三处版本一致；有未发布的 mao-agent 碎片时，版本必须高于最近 tag 里的 agent-cli 版本，否则失败并提示跑 bump（本地无 tag 只告警不拦）。
- 发布：`scripts/install-mao-agent.sh` 从 main 安装；用户侧 `mao-agent update`。旧版 CLI 不升级仍按旧能力工作。

## 踩坑

- 2026-09-03 `0.2.0` 之后 3.5 个月未升版本（期间 `file_op_write`、`attachment_upload`、`git_op` 等均已合入 main），导致 `mao-agent update --check` 一直显示「已是最新 0.2.0」、后台在线设备版本无法分辨新旧；2026-12-30 补升 `0.3.0` 并补齐 bump 脚本与 CI 护栏。
