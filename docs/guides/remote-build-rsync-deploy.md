# 异地构建 + rsync 发布对接文档（给构建机 AI Agent）

> 目标读者：**构建机上的 AI Agent / 运维脚本**。本文档描述如何在构建机上构建 mao 项目的三个组件（admin / desktop / backend），并把产物发布到目标服务器（下称「服务器」，部署目录 `/opt/mao`）。
> 服务器侧已具备发布脚本 `scripts/publish-artifacts.sh`（校验 → 原子切换 → 探测 → 失败自动回滚），构建机**只负责构建、传输、触发**，不要在服务器上跑构建。

## 1. 角色分工

| 角色 | 职责 |
| --- | --- |
| 构建机（你） | 拉取与服务器**同一 commit** 的代码 → `npm ci` → `npm run build` → 写 `manifest.json` → rsync 产物到服务器 `dist.new/` → ssh 触发发布 |
| 服务器 | 校验 manifest 的 `git_sha` 与 `/opt/mao` HEAD 一致 → 原子切换 `dist.new` → `dist`（旧版留 `dist.old`）→ 后端蓝绿重启 → 探测 → 失败自动回滚 |

流程概览：

```
构建机                                   服务器 /opt/mao
------                                   ----------------
ssh 取锚点 SHA  ──────────────────────▶  git rev-parse HEAD
git checkout <SHA>
npm ci && npm run build
写 manifest.json（git_sha=<SHA>）
rsync 产物 ───────────────────────────▶  <组件目录>/dist.new/
ssh 触发发布 ─────────────────────────▶  publish-artifacts.sh <组件>
                                         ├ 校验 git_sha 一致
                                         ├ mv 原子切换（dist.new → dist）
                                         ├ 后端：restart.sh 蓝绿重启
                                         ├ 探测（HTTP 回源 :80）
                                         └ 失败自动切回 dist.old
```

## 2. 环境要求（构建机）

- **Node.js v22.24.0**（与服务器严格对齐；`node -v` 确认。原生模块编译失败时装 `build-essential` + `python3` 供 node-gyp 使用）。
- `git`、`rsync`、`ssh` 可用；构建机能拉到与服务器 `/opt/mao` **相同 commit** 的仓库（同一 remote，如 `origin`）。
- 依赖安装一律用 **`npm ci`**（严格按 `package-lock.json`），禁止 `npm install`（可能漂移出与服务器不一致的依赖树）。
- 建议使用**最小权限专用 SSH key**：仅允许写 `/opt/mao/{admin,desktop,backend-ts}/dist.new` 与执行 `/opt/mao/scripts/publish-artifacts.sh`（可用 `authorized_keys` 的 `command=` 限制）。**凭据不要写入本文档或仓库。**

## 3. SHA 一致性锚点（最重要的一条约束）

产物必须编译自与服务器 `/opt/mao` 检出**完全相同的 commit**：

- 后端 `dist/` 编译自 commit A、而服务器上的 `db/migration/`、`skills/` 来自 commit B，会出各种诡异问题。
- 发布脚本会拒绝 `git_sha` 不一致的产物（硬门禁），所以请按下面顺序取锚点：

```bash
SERVER=user@host          # 按实际填写
GIT_URL=git@gitee.com:yangjiayi/agent-workbench-mimo.git   # 与服务器同源的仓库

# 1) 取服务器当前 HEAD 作为锚点
SHA=$(ssh "$SERVER" 'git -C /opt/mao rev-parse HEAD')
echo "锚点 SHA: $SHA"
```

若你希望**指定发布某个新 commit**（而不是跟随服务器当前 HEAD）：先通知运维在服务器执行 `git -C /opt/mao pull`（或 checkout 到该 SHA）**之后**再构建传输；`publish-artifacts.sh` 校验的是服务器 HEAD，服务器没更新到目标 SHA 时发布会被拒绝。

## 4. 标准发布流程（单组件）

以 `admin` 为例（`desktop`、`backend` 见第 5 节命令表）：

```bash
set -euo pipefail
SERVER=user@host
COMP=admin                      # admin | desktop | backend
COMP_DIR=admin                  # admin | desktop | backend-ts

# 1) 同 commit 检出
git fetch origin
git checkout --force "$SHA"     # SHA 来自第 3 节

# 2) 构建（严格 npm ci）
cd "$COMP_DIR"
npm ci
npm run build                   # 产物在 $COMP_DIR/dist/

# 3) 写 manifest.json（git_sha 必填，40 位）
node -e '
const fs = require("fs");
const sha = process.argv[1], comp = process.argv[2], dir = process.argv[3];
fs.writeFileSync(dir + "/manifest.json", JSON.stringify({
  component: comp, git_sha: sha, built_at: new Date().toISOString(), node: process.version
}, null, 2) + "\n");
' "$SHA" "$COMP" "$(pwd)/dist"

# 4) rsync 到服务器 dist.new/（源目录尾部斜杠，目标是 dist.new）
rsync -a --delete dist/ "$SERVER:/opt/mao/$COMP_DIR/dist.new/"

# 5) ssh 触发服务器侧发布（校验→切换→重启→探测→失败自动回滚）
ssh "$SERVER" "bash /opt/mao/scripts/publish-artifacts.sh $COMP"
```

发布成功的标志：远端命令输出 `发布完成：.../dist/` 且退出码为 0。若退出码非 0，按第 8 节失败处理。

## 5. 三组件构建命令与路径对照

| 组件（publish 参数） | 目录 | 构建命令 | 产物目录 | rsync 目标 |
| --- | --- | --- | --- | --- |
| `admin` | `admin/` | `npm ci && npm run build`（`vue-tsc -b && vite build`） | `admin/dist/` | `$SERVER:/opt/mao/admin/dist.new/` |
| `desktop` | `desktop/` | `npm ci && npm run build`（含 prebuild 同步 embed 产物、构建后校验 check-main-chunk / check-dynamic-imports，失败即中止） | `desktop/dist/` | `$SERVER:/opt/mao/desktop/dist.new/` |
| `backend` | `backend-ts/` | `npm ci && npm run build`（tsc + emit-container-runtime-build） | `backend-ts/dist/` | `$SERVER:/opt/mao/backend-ts/dist.new/` |

注意：

- desktop 的 `version.json` 由构建时 vite 插件自动生成，**不要手改** `desktop/package.json` 版本号（由 `scripts/changelog-extract.sh sync-desktop` 同步）。
- backend 构建产物含 `dist/harness/container/runtime-build.json`，`npm run build` 会自动生成，无需单独处理。
- 三组件相互独立，可并行构建；发布顺序建议 **backend → admin → desktop**（后端先行，前端依赖的 API 行为更稳）。

## 6. manifest.json 契约

每个组件产物根目录必须带一个 `manifest.json`（随产物一起 rsync），发布脚本只读 `git_sha` 字段做门禁：

```json
{
  "component": "admin",
  "git_sha": "0123456789abcdef0123456789abcdef01234567",
  "built_at": "2026-12-29T12:00:00.000Z",
  "node": "v22.24.0"
}
```

- `git_sha`：**必填**，40 位 commit SHA，必须等于服务器 `/opt/mao` 的 `git rev-parse HEAD`，否则发布被拒绝。
- `component` / `built_at` / `node`：记录用，便于排查。

## 7. 传输与发布命令细则

```bash
# rsync：源目录尾部必须带 "/"（同步目录内容），--delete 保证 dist.new 是干净的本次产物
rsync -a --delete admin/dist/    "$SERVER:/opt/mao/admin/dist.new/"
rsync -a --delete desktop/dist/  "$SERVER:/opt/mao/desktop/dist.new/"
rsync -a --delete backend-ts/dist/ "$SERVER:/opt/mao/backend-ts/dist.new/"

# 触发发布（服务器侧：校验 → 原子切换 → （后端）蓝绿重启 → 探测）
ssh "$SERVER" "bash /opt/mao/scripts/publish-artifacts.sh admin"
ssh "$SERVER" "bash /opt/mao/scripts/publish-artifacts.sh desktop"
ssh "$SERVER" "bash /opt/mao/scripts/publish-artifacts.sh backend"
```

服务器侧发布脚本行为（了解即可，不要在服务器另行手工操作）：

- 入口固定为组件目录下 `dist.new/`，其中必须有 `manifest.json`；校验不过会**拒绝切换**，线上保持旧版。
- 切换是两次 `mv` 原子操作：旧版保留为 `dist.old/`（回滚窗口，下次发布时清理）；切换中断会自愈（下次运行自动恢复旧版）。
- 探测走本机回源：`curl -H 'Host: mao.etarch.cn' http://127.0.0.1/...`（admin 用 Host `mao.etarch.cn` 的 `/admin/` 路径）。探测失败脚本会**自动切回旧版**并以非 0 退出。

## 8. 后端专项注意

- 发布 `backend` = 切换 dist + `bash /opt/mao/backend-ts/restart.sh` **蓝绿重启**（9080↔9081，旧实例 60s 排水不断流），属常规运维操作，直接执行即可。
- **Flyway 迁移**随 `restart.sh` 启动自动执行，无需单独跑迁移。
- 服务器上的 `backend-ts/node_modules` **留在服务器**：当本次 commit 变更了 `backend-ts/package-lock.json` 时，须先让服务器同步依赖再发布后端：

  ```bash
  ssh "$SERVER" "cd /opt/mao/backend-ts && npm ci"
  ```

  判断方法：`git diff --name-only <上次发布SHA> "$SHA" -- backend-ts/package-lock.json` 非空即需要同步。

## 9. 回滚

旧版保留在组件目录的 `dist.old/`（保留到下一次发布为止）：

```bash
ssh "$SERVER" "bash /opt/mao/scripts/publish-artifacts.sh admin --rollback"     # 前端回滚
ssh "$SERVER" "bash /opt/mao/scripts/publish-artifacts.sh backend --rollback"   # 后端回滚（含蓝绿重启）
```

回滚同样带探测；`dist.old/` 不存在时命令报错退出（说明无可回滚版本）。

## 10. 失败处理与禁忌

| 现象 | 处理 |
| --- | --- |
| 发布报 `产物 git_sha=... 与本机 HEAD=... 不一致` | 服务器先 `git -C /opt/mao pull`（或 checkout 到目标 SHA），然后**重跑发布命令即可，产物无需重传** |
| 发布报 `manifest.json 缺失` / `产物不完整` | 重新构建/传输对应组件后再触发发布 |
| 探测失败（脚本已自动切回旧版） | 线上无损。在构建机核对构建日志与产物，修复后重新走第 4 节流程 |
| ssh / rsync 中断 | 直接重跑对应步骤（rsync 幂等；发布脚本有切换中断自愈） |
| 后端发布后 health 非 UP | 脚本已自动回滚；如需排查，看服务器 `/opt/mao/backend-ts/` 下启动日志 |

**禁忌（违反会破坏线上）：**

- ❌ 不要在服务器跑 `deploy-admin.sh` / `deploy-desktop.sh` / `npm run build`——那是在服务器本地构建，会覆盖 rsync 来的产物。
- ❌ 不要手工 `mv` 切换 `dist` / `dist.new` / `dist.old`，一律走 `publish-artifacts.sh`。
- ❌ 不要让服务器 `/opt/mao` 的 git 状态落后于产物 SHA（否则门禁拒绝，且迁移/技能与代码不一致）。
- ❌ 不要把 SSH key、token 等凭据写入本文档、仓库或产物。

## 11. 完整骨架脚本（构建机端，可直接改参数使用）

```bash
#!/bin/bash
set -euo pipefail

SERVER=user@host                    # TODO: 改成实际的服务器 SSH 目标
GIT_URL=git@gitee.com:yangjiayi/agent-workbench-mimo.git
COMP=${1:-all}                      # admin | desktop | backend | all

git fetch origin
SHA=$(ssh "$SERVER" 'git -C /opt/mao rev-parse HEAD')
echo "==> 锚点 SHA: $SHA"
git checkout --force "$SHA"

build_and_push() {
  local comp="$1" dir="$2"
  echo "==== 构建 $comp（$dir）===="
  ( cd "$dir" && npm ci && npm run build )
  node -e '
  const fs = require("fs");
  const [sha, comp, dir] = process.argv.slice(1);
  fs.writeFileSync(dir + "/manifest.json", JSON.stringify({
    component: comp, git_sha: sha, built_at: new Date().toISOString(), node: process.version
  }, null, 2) + "\n");
  ' "$SHA" "$comp" "$(pwd)/$dir/dist"
  rsync -a --delete "$dir/dist/" "$SERVER:/opt/mao/$dir/dist.new/"
  ssh "$SERVER" "bash /opt/mao/scripts/publish-artifacts.sh $comp"
  echo "==== $comp 发布完成 ===="
}

case "$COMP" in
  admin)    build_and_push admin admin ;;
  desktop)  build_and_push desktop desktop ;;
  backend)  build_and_push backend backend-ts ;;
  all)      build_and_push backend backend-ts
            build_and_push admin admin
            build_and_push desktop desktop ;;
  *) echo "用法: $0 [admin|desktop|backend|all]" >&2; exit 2 ;;
esac
```

## 12. 完成后自检清单

- [ ] 构建机 `node -v` = v22.24.0，构建用 `npm ci`。
- [ ] 构建 checkout 的 SHA = 服务器 `/opt/mao` HEAD（`ssh $SERVER 'git -C /opt/mao rev-parse HEAD'` 比对）。
- [ ] 每个产物目录根含 `manifest.json`，`git_sha` 正确。
- [ ] rsync 源尾部带 `/`，目标是 `dist.new/`。
- [ ] `ssh ... publish-artifacts.sh <comp>` 输出 `发布完成` 且退出码 0。
- [ ] 旧版在 `dist.old/`、`dist.new/` 已被消费（不再存在）。
- [ ] 后端：`GET /api/v1/health` 返回 `"status":"UP"`（`curl -s -H 'Host: mao.etarch.cn' http://127.0.0.1/api/v1/health`）。
- [ ] 前端：线上入口资源已更新（`curl -s -H 'Host: mao.etarch.cn' http://127.0.0.1/`（desktop）或 `/admin/`（admin）里 `assets/index-*.js` 与产物 `dist/index.html` 引用一致）。
- [ ] `package-lock.json` 有变更的组件，服务器已执行过对应 `npm ci`。

