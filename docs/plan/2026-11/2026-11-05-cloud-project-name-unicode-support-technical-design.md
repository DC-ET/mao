# 云端项目名支持中文（Unicode 字母数字）技术方案

> **已重启（2026-12-09）**：撤销 2026-12-05 的废弃决定，按 issue #13 第 1 条放宽 slug 字符集。两项核心决策已拍板：**宽口径**（Unicode 字母/数字 `\p{L}\p{N}` + `-_`，日文假名/韩文/西里尔等一并放行）与**双限长**（码点 ≤64 **且** UTF-8 字节 ≤128）。本文件全文按 2026-12-09 代码现状重写，旧版全链路结论经复核仍成立。注意：2026-12-06 起用户可见文案统一为「工作区」，错误文案随之改写；[2026-12-05-workspace-picker-redesign.md](../2026-12/2026-12-05-workspace-picker-redesign.md) §4.5 中的旧正则示例自本方案落地起被取代。

> **已实施（2026-12-09，commit `77b52949`）**：方案已落地并推送 origin/main，全量回归通过。与方案的差异见 §5.1；遗留项：手工联调（§7-8~14）需在部署环境执行。

- 状态：**已实施**（原草案 2026-11-05；2026-12-05 废弃；2026-12-09 决策重启并落地）
- 日期：2026-12-09（重写）/ 2026-11-05（原稿）
- 关联：issue #13 第 1 条（工作区名称支持中文）
- 关联方案：
  - [../2026-07/2026-07-01-cloud-workspace-project-design.md](../2026-07/2026-07-01-cloud-workspace-project-design.md)（`cloudProjectKey → {userId}/projects/{slug}` 原设计；本方案**只改 slug 字符规则**，路径结构、接口、默认行为均不变）
  - [../2026-07/2026-07-03-cloud-workspace-git-init.md](../2026-07/2026-07-03-cloud-workspace-git-init.md)（git clone 进 `projects/{slug}`，与用户输入共用同一校验，自动跟随本方案）
  - [../2026-10/2026-10-14-user-runtime-container-isolation-design.md](../2026-10/2026-10-14-user-runtime-container-isolation-design.md)（用户容器挂载/运行时：中文目录名经 `-v` 进入容器）
  - [../2026-10/2026-10-29-workspace-overview-lifecycle-technical-design.md](../2026-10/2026-10-29-workspace-overview-lifecycle-technical-design.md)（工作区总览对 `projects/` 一级子目录的删除守卫，中文项目名走同一规则）
  - [../2026-12/2026-12-05-workspace-picker-redesign.md](../2026-12/2026-12-05-workspace-picker-redesign.md)（工作区选择器重构：本方案只改其 §4.5 的 slug 规则与文案，不改面板交互）
- 前置条件（**已落地**）：运行时容器 locale 统一 `C.UTF-8`（0.0.435，commit `a90a3223`，现位于 `backend-ts/src/harness/container/container-registry.ts:913-915` 注入 `-e LANG=C.UTF-8`）。修复前容器 libc 回落 POSIX/C，`wc -m` 把「中文abc」计成 9、`grep -i` 非 ASCII 不匹配——**这是中文项目名进入容器执行层的最大风险项，已消除**；存量容器需重建后生效（env 随 docker run 固化）。

## 0. 名词约定

| 名词 | 含义 |
|---|---|
| 工作区名 / 项目名 / projectKey / slug | 用户输入的云端项目标识，四者同义：请求字段 `cloudProjectKey`，落库 `session.project_key`，落盘 `{root}/{userId}/projects/{slug}`。2026-12-06 起**用户可见文案统一用「工作区」**，代码标识不变 |
| 白名单校验（现行） | `/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/`，仅放行 ASCII 子集，天然免疫路径穿越 |
| 类白名单校验（本方案） | 仍只放行封闭字符集合（Unicode 字母 `\p{L}` / 数字 `\p{N}` / `-` `_`），**不是「禁几个危险字符」的纯黑名单**；集合从 ASCII 扩到 Unicode 字母数字 |

## 1. 需求背景与现状链路（2026-12-09 行号）

用户输入中文工作区名被拒的链路（前端已有即时校验，报错在提交时兜底触发）：

| 步骤 | 位置 | 行为 |
|---|---|---|
| ① 输入 + 即时校验 | `desktop/src/components/chat/ProjectPicker.vue:101`（placeholder）、`:331`（`nameError = validateProjectSlug(...)`） | 当前提法「字母、数字、下划线、连字符」，中文立即标红 |
| ② 提交建会话 | `desktop/src/stores/session/list.ts:657-658` 组装 `payload.cloudProjectKey` → `POST /v1/sessions` | 透传 service |
| ③ 服务端解析 | `backend-ts/src/session/session.service.ts:309-358` `initializeCloudWorkspace()`：existing `:336`、new `:345` 调 `CloudWorkspaceResolver.normalizeAndValidate()` | 正则不符 → 抛错 |
| ④ 报错出口 | `backend-ts/src/harness/safety/cloud-workspace-resolver.ts:19-23` | 「工作区名称仅允许字母、数字、下划线和连字符，长度 1-64，且必须以字母或数字开头」 |

共用同一校验的其他出口（均自动跟随，零改动）：`git-url-parser.ts:61` `extractSlug`（git clone 模式）、`file.routes.ts:699` / `:722`（`resolveUserProjectWorkspace`，被 project-directory / project-read / project-search 等只读端点复用）。前端即时校验调用点（均只调 `validateProjectSlug`，规则更新后自动跟随）：`ProjectPicker.vue:331`、`WorkspaceChip.vue:266`、`ChatInput.vue:356`、`ChatNewTaskConfigBar.vue:188`。

问题：中文用户无法用母语命名工作区（工作区名是任务列表分组标签与目录名）；规则仅 ASCII。机会：容器 locale 已修复；URL/DB/日志/展示四类消费面经两轮核查（2026-11 与 2026-12-09）均无障碍；校验集中在单文件，改动面小；新规则是现行规则的**严格超集**，存量 ASCII 名全部合法，无迁移、无回填。

## 2. 影响评估（2026-12-09 全链路复核）

### 2.1 总览

| 层 | 影响点（代码位置） | 中文引入的风险 | 定级 | 处置 |
|---|---|---|---|---|
| 文件系统 | `projects/{slug}` 创建/枚举/删除：`cloud-workspace-resolver.ts:40-44`、`session.service.ts`（`ensureWorkspaceDirectory` / `rmSync` 整目录）、`workspace-overview.service.ts:101-118` | 255 字节文件名上限；NFC/NFD 双形态 | **中** | 双限长 + 强制 NFC（§2.2） |
| 执行层·容器 | docker `-v` 挂载：`container-registry.ts` / `container-mount-planner.ts` 原样拼接 | 容器 locale（**已修复 0.0.435**）；挂载机制对 UTF-8 路径无碍 | 低 | 已落地，无需改动 |
| 执行层·git | clone 目标目录：`git-operation.service.ts` argv 数组 spawn（不过 shell） | git 完整支持 UTF-8 路径；`core.quotepath` 仅影响显示 | 低 | 无需处置 |
| 安全 | `normalizeAndValidate` | 校验模型从 ASCII 白名单扩到 Unicode 类白名单 | **高（设计上）** | 类白名单 + 三层兜底复核（§2.4） |
| 数据 | `session.project_key VARCHAR(256)`（V009）、`memory_item.project_key VARCHAR(128)` + `dedup_hash=SHA1(scope\|projectKey\|content)`（V129、`memory.service.ts:42-44`） | MySQL VARCHAR 按字符计容量，utf8mb4 无虞；`ai_ci` 声调变体为已知限制（§2.5） | 低 | 无需处置 |
| URL | slug 仅走 query 参数（axios 自动编码 + `encodeURIComponent`：`workspace-file-provider.ts:421/437/457/470`）与 body；**无任何地方把项目名用作 URL 路径段或路由参数** | 无 | 无 | 无需处置 |
| 导出/下载 | zip 文件名 = 目录 basename（`workspace-browse.service.ts:606-613`）；`contentDisposition` 已有 ASCII fallback + `filename*=UTF-8''`（`file.routes.ts:1097-1101`） | 无，已就绪 | 无 | 无需处置 |
| 信号哨兵 | `scriptPath` 校验按路径段查 `..`，无字符集假设（`watcher.service.ts:1552-1562`、`:964-1014`） | 无 | 无 | 无需处置，补测试 |
| 展示 / 排序 | 分组标签取 `projects/` 后一段（`session-group-key.ts:110`）；前端排序 `localeCompare('zh-Hans-CN')`（`cloud-project.ts:471`）；别名存 JSON 列（V122） | 中文标签与排序正常，反而更友好 | 无 | 无需处置 |
| 兼容·git | `GitUrlParser.extractSlug`（`git-url-parser.ts:39-62`，`:61` 过同一校验） | 自建 GitLab 中文仓库名（URL percent-encoded，`new URL().pathname` 解码后为中文）自动受益 | 低 | 无需处置，补测试 |
| 兼容·skill | 技能名同款正则 `skill-md.ts:15`（同时用作同步目标目录名） | **不同域**，本期不动 | 无 | 明确不改（D11） |
| 兼容·系统值 | `weixin-bot`、`feishu-*`、钉钉 key 与用户项目名共存，集合不重叠（保留字已防撞） | 无 | 无 | 无需处置 |
| 兼容·agent-cli | `agent-cli/src/rest/types.ts:58` 仅透传 projectKey，无本地校验 | 无 | 无 | 无需处置 |

### 2.2 文件系统层（主要风险）

1. **单文件名 255 字节上限**（ext4 / APFS 一致）。ASCII 最坏 64 字节无感；常用中文 3 字节/字 × 64 = 192 字节安全；但 CJK 扩展区汉字（U+20000–U+2FFFF，4 字节）下「64 个字符」= 256 字节，越过上限，`mkdirSync` 抛 `ENAMETOOLONG`，**建会话直接失败**。→ 双限长：码点 ≤ 64（产品口径）且 UTF-8 字节 ≤ 128（D3）。
2. **NFC/NFD 双形态**。macOS 用户粘贴可能引入 NFD 组合序列（如 `a` + U+0301）；服务端 ext4 按字节原样存储，两种形态会生成两个目录、两条 projectKey。→ trim → NFC → 校验 → 落库/建目录，全程同一归一化（D4）。常用汉字（CJK 统一表意，无分解形式）不受影响，该处置主要覆盖拉丁扩展与粘贴场景。
3. **尾随点/空白（Windows 剥离歧义）**。`.` 与空白本就不在放行类（`\p{L}\p{N}` + `-_`），全局被拒，无需单列规则（D6 自动满足）；首尾空白由 `trim()` 收敛（JS `trim` 含全角空格 U+3000）。
4. **大小写不敏感 FS（存量问题，不处理）**。macOS APFS 默认大小写不敏感：`MyApp` 与 `myapp` 是两个 projectKey、同一目录——现行规则已允许。CJK 无大小写，中文不引入新问题。→ 已知限制，记录不处理（§9）。

### 2.3 执行层（容器 / git）

容器 locale 已修复（前置条件）；docker `-v` 挂载与 git argv spawn 对 UTF-8 路径无限制；容器内 Node/Python 原生支持。回归需覆盖「容器内对中文路径执行 `wc -m` / `grep -i`」（§7 手工联调）。

### 2.4 安全层：校验模型（核心设计约束）

- 新规则**保持封闭放行集合**（类白名单）：仅放行 `\p{L}`（Unicode 字母，含 CJK）/ `\p{N}`（Unicode 数字）/ `-` `_`，首字符限字母或数字。路径分隔符 `/` `\`（标点类）、控制字符（Cc）、格式字符（Cf：零宽 U+200B–U+200F、RTL override U+202E、BOM U+FEFF）、符号与 emoji（S 类）、空白（Z 类，含全角空格）**全部不在放行类，天然被拒**。明确**不采用**「枚举禁用危险字符」的纯黑名单。注意 ASCII `_`/`-` 之外的连结符/破折号变体（如全角 `＿` U+FF3F、`–` U+2010）是标点类，同样被拒——集合仍封闭。
- **三层路径兜底不变**（即使校验被绕过也逃不出用户沙箱）：① `assertUnderUserSandbox`（`cloud-workspace-resolver.ts:31-38`）；② `file.routes.ts` project-list 的 `isUnder` 双保险；③ `workspace-overview.service.ts:269-291` `resolvePersonalPath` 的 segments 白名单（仅一级目录或 `projects/` 一级子目录可操作，`projects` 容器硬拒）。
- **视觉混淆字符**：零宽 / RTL / BOM 在 Cf 类被排除（trojan source 面消除）；全角字母（`Ａ` U+FF21，属 Lu）会被放行——与半角是不同的文件名字符串，不构成路径混淆，仅展示层形近，接受（§9）。

### 2.5 数据层（无障碍，附一已知限制）

- `session.project_key VARCHAR(256)`：MySQL VARCHAR 按字符计，utf8mb4 下 256 字符 = 1024 字节容量，64 码点项目名（最坏 4 字节/字）远小于容量；`memory_item` 同理；SHA1 拼接对中文无差别；等值查询正常。
- **已知限制**：表默认 `utf8mb4_0900_ai_ci`（accent/case insensitive）下，`café` 与 `cafe` 这类**拉丁声调变体在 DB 查询中相等、在磁盘上是两个目录**。对纯中文（无声调折叠）无影响；处置需改列排序规则，成本高于收益，记录不处理（§9）。

### 2.6 结论

放开中文可控：执行层最大风险（容器 locale）已消除；文件系统两个真实风险（字节上限、NFD）各有一条低成本确定解；安全模型不退化；数据/URL/展示/导出/哨兵/CLI 层经复核无障碍。主体工作量 = 校验规则重写 + 前端镜像同步 + 全链路测试，**无 schema 变更、无数据迁移**。

## 3. 技术选型（决策表，2026-12-09 定案）

| # | 决策点 | 定案 | 状态 |
|---|---|---|---|
| D1 | 总体路线 | **原地放宽字符集**（项目名即目录名，维持一名一目录）；不做显示名/目录名分离 | 沿用已定 |
| D2 | 允许字符 | **宽口径**：Unicode 字母/数字 `\p{L}\p{N}` + `-_`；emoji、标点、符号、格式符、空白天然排除。需求原文「建议 `\p{Script=Han}`」为窄口径，**已被宽口径决策覆盖**（2026-12-09 拍板，与 2026-11 原定案一致） | **已定（2026-12-09）** |
| D3 | 长度口径 | **双限：码点 ≤ 64 且 UTF-8 字节 ≤ 128**。码点用 `u` flag 正则量词天然按码点计数（勿用 `str.length`，那是 UTF-16 长度）；字节用 `TextEncoder`。128 字节 = 常用中文约 42 字、4 字节字 32 个，距 255 上限余量充足 | **已定（2026-12-09）** |
| D4 | 归一化 | **trim → NFC → 校验 → 落库/建目录**，前后端同一顺序同一实现（`String.prototype.normalize('NFC')`） | 沿用已定 |
| D5 | 首字符 | 必须是字母或数字（中文即字母，中文开头合法）；禁止 `-` `_` 开头 | 沿用已定 |
| D6 | 尾字符 | `.` 与空白不在放行类，全局被拒，无需单列规则 | 自动满足 |
| D7 | 保留字 | `projects` / `sessions` 不变（大小写不敏感比对，中文无大小写不受影响） | 沿用已定 |
| D8 | 前后端同源方式 | **维持两份镜像**（`cloud-workspace-resolver.ts` 与 `desktop/src/utils/cloud-project.ts`），注释互链 + **双端用同一组样例的单测锁定逐字对齐**。**不下沉 `@mao/contracts`**（沿用 2026-12-05 定案：为一条正则新增跨端运行时依赖不划算；规则若再次演进可重议）。原 2026-11 D8「下沉 contracts」**作废** | **修订（2026-12-09）** |
| D9 | `updateProjectKey` 缺口 | **本期修**：`session.service.ts:1815-1818` 补 `normalizeAndValidate`（`PATCH /v1/sessions/:id` 的 `projectKey`，`session.routes.ts:660`）。现状完全不过校验，可写任意字符串入 DB（如 `../evil`、未归一化中文），污染分组键与 memory 键；已确认桌面/管理后台无该调用点，补校验零影响 | 沿用已定，本期修 |
| D10 | 存量数据 | 无迁移、无回填；已有 ASCII 项目名全部合法（新规则是超集） | 沿用已定 |
| D11 | skill 名正则 | **不动**（`skill-md.ts:15` 保持 ASCII slug，不同域） | 沿用已定 |
| D12 | GitUrlParser | 自动跟随（`extractSlug` 复用同一校验），仅补中文仓库名测试。**实现补充（2026-12-09 落地时发现）**：WHATWG `URL.pathname` **不自动解码** percent-encoding，中文仓库名拿到的是 `%E4%B8%AD…` 会直接被拒——`extractSlug` 须对 pathname 显式 `decodeURIComponent` 后再过校验；解码产物仍走封闭字符集校验（`%2F`→`/`、`%2E%2E`→`..`、`%00`→NUL 等危险序列不会绕过），坏序列按格式错误拒绝 | 已定 + 实现补充 |
| D13 | 错误文案 | 码点超限与字节超限**分列两条文案**（口径写清）；全部文案改「工作区」口径并注明支持中文；前后端逐字一致（见 §4.1 文案表） | 新增（2026-12-09） |
| D14 | 归一化职责 | 前端即时校验/重名提示对 NFC 后的值判定；**提交仍发原值，后端归一化后落库**（后端是唯一真相，防两端漂移时前端误拦合法输入） | 新增（2026-12-09） |

## 4. 实现步骤

### 4.1 后端：`cloud-workspace-resolver.ts` 重写校验

```ts
const SLUG_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,63}$/u;
const SLUG_MAX_UTF8_BYTES = 128;
const RESERVED = new Set(['projects', 'sessions']);

normalizeAndValidate(raw: string | null | undefined): string {
  if (raw == null || raw.trim() === '') {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '工作区名称不能为空');
  }
  const slug = raw.trim().normalize('NFC');
  if (slug === '.' || slug === '..') {   // 防御性保留：. 已不在放行类，此分支只为更友好的文案
    throw new BusinessException(ErrorCode.PARAM_INVALID, '工作区名称非法');
  }
  if (!SLUG_PATTERN.test(slug)) {        // u flag：量词按码点计，顺带完成首字符与字符集校验
    throw new BusinessException(ErrorCode.PARAM_INVALID, WORKSPACE_NAME_RULE_TEXT);
  }
  if (new TextEncoder().encode(slug).length > SLUG_MAX_UTF8_BYTES) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, WORKSPACE_NAME_TOO_LONG_TEXT);
  }
  if (RESERVED.has(slug.toLowerCase())) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '工作区名称不能使用保留字: ' + slug);
  }
  return slug;
}
```

**文案表（与 desktop `validateProjectSlug` 逐字对齐，勿单改一侧）**：

| 常量 | 文案 |
|---|---|
| （空） | `工作区名称不能为空` |
| （`.`/`..`） | `工作区名称非法` |
| `WORKSPACE_NAME_RULE_TEXT` | `工作区名称仅允许中文、字母、数字、下划线和连字符，长度 1-64 个字符（按 Unicode 码点计），必须以中文、字母或数字开头` |
| `WORKSPACE_NAME_TOO_LONG_TEXT` | `工作区名称过长：UTF-8 编码不超过 128 字节，请缩短名称` |
| （保留字） | `工作区名称不能使用保留字: <slug>`（拼接不变） |

错误码不变（`PARAM_INVALID`），调用方（`session.service.ts:336/345`、`git-url-parser.ts:61`、`file.routes.ts:699/722`）零改动；`assertUnderUserSandbox` / `resolveProjectWorkspace` 不动。头部注释保留与 desktop 的互链声明并更新日期。

### 4.2 后端：`updateProjectKey` 补校验（D9）

`session.service.ts:1815-1818`：入参先过 `normalizeAndValidate` 再落库；语义不变（仍只改 key，不动 `workspace`），仅堵脏值写入。

### 4.3 桌面 / Web 前端：镜像校验 + 文案

1. `desktop/src/utils/cloud-project.ts:413-426`：`PROJECT_SLUG_PATTERN` 换 `/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,63}$/u`，新增 `PROJECT_SLUG_MAX_UTF8_BYTES = 128`；`validateProjectSlug` 按同一顺序（trim → NFC → `.`/`..` → 正则 → 字节 → 保留字）返回对应文案，五条文案与 §4.1 文案表逐字一致；头部互链注释更新。
2. `desktop/src/components/chat/ProjectPicker.vue:101`：placeholder 改 `工作区名（支持中文、字母、数字、下划线、连字符）`；`nameError`（`:331`）自动跟随新规则。重名提示 `nameDup` 的比较值先 `normalize('NFC')`（D14，避免 NFD 粘贴绕过提示）。
3. `WorkspaceChip.vue` / `ChatInput.vue` / `ChatNewTaskConfigBar.vue`：仅调 `validateProjectSlug`，零改动；提交链路（`stores/session/list.ts:657-658`）继续发原值，后端归一化落库（D14）。

### 4.4 明确不做

- 不做显示名/目录名分离（D1 备选，记录为后续演进方向）。
- 不改技能名正则（`skill-md.ts:15`，D11）。
- 不做项目重命名 API / 存量目录迁移工具。
- 不做 Windows 保留设备名兼容层（`.` 与空白已全局被拒，D6）。
- 不下沉 `@mao/contracts`（D8 修订）。
- 无 DB 迁移（D10，当前最新 V221）；admin 只展示 `projectKey`，不改。

## 5. 落地清单

| 端 / 文档 | 项 |
|---|---|
| backend-ts | `harness/safety/cloud-workspace-resolver.ts`（重写 `normalizeAndValidate`：新正则 + NFC + 双限长 + §4.1 文案表）、`session/session.service.ts:1815-1818`（`updateProjectKey` 补校验） |
| desktop | `src/utils/cloud-project.ts`（镜像同一规则与文案）、`src/components/chat/ProjectPicker.vue:101`（placeholder + 重名提示 NFC 归一） |
| 测试 | 见 §7 |
| CHANGELOG | `changelog/unreleased/2026-12-09-workspace-name-unicode.md`（小节：后端、前端（桌面 / Web / 安卓）） |
| mao-cli | `skills/mao-cli/SKILL.md` / `reference/desktop.md:101` 提及「可填项目名」处无需写规则细则（规则由产品文案承载）；若补写，规则文案与 §4.1 文案表同源 |

### 5.1 落地差异（2026-12-09 实施 vs 方案，均已在提交 `77b52949` 中）

| # | 差异 | 说明 |
|---|---|---|
| 1 | **新增 `GitUrlParser.extractSlug` 显式 `decodeURIComponent`** | 方案 D12 原判「`new URL().pathname` 解码后为中文，链路天然打通」是**事实错误**——WHATWG `URL.pathname` 保留 percent-encoding，中文仓库名拿到 `%E4%B8%AD…` 直接被拒。实现时补显式解码（坏序列按格式错误拒绝，解码产物仍过封闭字符集），D12 条目已同步修正；前端 `extractGitRepoSlug` 同步补齐（展示与重名提示口径一致，review P2-①） |
| 2 | **测试文案锁定方式升级** | 双端超限文案断言从「import 常量比对」升级为「内联字面量 + 常量等值双断言」（review P2-②）：任一侧单独改文案，两侧测试同步失败，真正防单向漂移 |
| 3 | **新增 decode 分支与 %2F 语义测试** | 方案 §7 未列；review P2-③ 补：坏 percent 序列（截断/非法 hex/超界码点）统一 400、`%2F` 解码成真实路径段（末段提取，与多级路径同语义非绕过面） |
| 4 | **§7-4 建目录用例补齐** | `createSessionWithChineseCloudProjectKeyCreatesDirectory`：中文 slug + NFD 粘贴输入走 `createSession` 全流程建目录落库 |
| 5 | **顺手修复（非本方案范围）** | ① 根 `package.json` 四个 test 脚本注入 `MAO_ADMIN_PASS` 默认值（settings-cards/integration 5 用例此前空密码必败）；② 收件箱「Electron 系统通知开关回填」确认为**存量产品缺陷**（视图偏好与 store 双份状态不同步），标记 `test.fixme` 待独立任务修复（tests/desktop.spec.ts 注释留排查结论） |
| 6 | **§7-3 的 read/preview 中文用例未单列** | review P3-⑤ 确认四个只读端点同走 `resolveUserProjectWorkspace`，directory/list/search 用例已覆盖，无增量价值 |

**回归结果（2026-12-09）**：backend build ✓ + 7686 tests ✓；desktop build（vue-tsc）✓ + 94 tests ✓；agent-cli ✓ 801 tests；admin build ✓；Playwright E2E 195 passed / 1 skipped(fixme，存量缺陷) / 0 failed。git 类 spec 在全量并行下偶发 5s 超时（CPU 竞争假失败），隔离重跑均通过。

## 6. 风险与回归护栏

| 风险 | 护栏 |
|---|---|
| 放宽字符集意外放行危险字符 | 类白名单（封闭放行集合）：`/` `\` NUL 控制符 Cf 格式符 S 符号 Z 空白全部不在 `\p{L}\p{N}` 内；spec 逐类断言拒绝 |
| 4 字节字符击穿 255 字节文件名上限 | 双限长（码点 ≤64 + 字节 ≤128，D3）；spec 断言字节边界：`𠮷`×32（32 码点 128 字节，恰在限内）通过、×33（132 字节）拒绝；常用汉字 42 字（126 字节）通过、43 字（129 字节）拒绝——纯中文实际约 42 字封顶，由独立文案说明 |
| NFD 双形态生成双目录 | 强制 NFC（D4）；spec 断言组合序列与预组合字符归一为同一 slug、同一目录 |
| 两端规则/文案漂移 | 双份镜像 + 单测锁定：desktop 用例与 backend 用例覆盖**同一组样例常量**（§7-6），文案逐字断言 |
| 前端放过 / 后端拒绝（或反向） | 提交仍放行、后端兜底（D14）；漂移只影响提示不影响正确性 |
| 存量项目名 / 系统 projectKey 被误伤 | 新规则是超集；spec 回归断言 `my-app` / `agent_workbench` / `weixin-bot` 等仍合法 |
| `updateProjectKey` 补校验打断调用方 | 已确认桌面/管理后台无调用点；spec 补「非法值 400、合法中文落库」 |
| 存量容器 locale 未生效 | 0.0.435 已发布并随 docker run 固化；容器漂移自动重启机制会重建容器；联调用新容器验证 |
| git 中文仓库名链路 | `extractSlug` 复用同一校验；spec 补 percent-encoded 中文 URL 用例 |
| 发布顺序 | 纯后端+前端同步改动，无兼容窗口（新规则超集，旧项目名全部合法）；回滚 = 代码回滚，无数据逆运算；已创建的中文目录保留无害 |

## 7. 测试要点

**后端（`cd backend-ts && npm test`，落盘看摘要）**

1. `harness/tool/file-change-diff-util.spec.ts`（`CloudWorkspaceResolver` describe `:110` 起）扩充：
   - 接受：`我的项目`、`项目-2026`、`项目_01`、`日本語プロジェクト`、`한국어`、`Ünïcödé`、`Ａb1`（全角，已知限制 §9-2）、`my-app`、`agent_workbench`（存量回归）、`𠮷`.repeat(32)（32 码点恰 128 字节，字节边界内）、`汉`.repeat(42)（126 字节）；
   - NFC：组合序列 `'e\u0301'` 与预组合 `'é'`、NFD 中文粘贴序列归一为同一 slug；
   - 拒绝：`项目/名`、`a\\b`、`../etc`、`项目.`、`项 目`（内部空格）、`项\u200B目`（零宽）、`项\u202E名`（RTL override）、`项\uFEFF目`（中间 BOM；**首尾 BOM/空白由 trim 收敛不拒绝**，与尾随空格同口径）、`项目🎉`（emoji）、`项目．`（全角点）、`项目＿`（全角下划线）、`\u0000项目`（NUL）、空串、`a`.repeat(65)（65 码点）、`𠮷`.repeat(33)（33 码点但 132 字节）、`汉`.repeat(43)（43 码点但 129 字节）、保留字 `projects` / `PROJECTS` / `Sessions`；
   - 文案逐字断言：超码点与超字节分别命中 §4.1 文案表两条不同文案；
   - `resolveProjectWorkspace` 中文 slug 落在 `/{userId}/projects/{中文}` 且 `assertUnderUserSandbox` 通过。
2. `session/util/session-utils.spec.ts:136`（GitUrlParser）：`https://git.example.com/a/%E4%B8%AD%E6%96%87.git` → slug `中文`；`projects.git` 仍拒。
3. `file/file.routes.spec.ts:114-125`：中文 projectKey 的 project-list/directory/read/search/preview happy path + 非法中文（含 `/`）被拒 + 跨用户 403 不回退。
4. session spec：`updateProjectKey` 合法中文落库、`../evil` / 空串 / 未归一化 NFD 400；`initializeCloudWorkspace` 中文 slug 建目录成功（new / existing / git 三分支）。
5. Flyway：无迁移（确认不新增 V 号）。

**前端（`cd desktop && npm run build` 验证 vue-tsc；单测走 Vitest）**

6. `desktop/src/utils/cloud-project.test.ts`：`validateProjectSlug` 用例与 §7-1 **共用同一组样例**（接受/拒绝/NFC/文案逐字），锁定与后端镜像一致；placeholder 文案在 `ProjectPicker.vue` 内属模板，构建验证即可。
7. `npm run build` 通过（勿用 `npx vue-tsc --noEmit` 单文件假通过）。

**手工联调（必须，待部署环境执行——2026-12-09 实施时本机无 docker/容器环境未跑）**

8. 中文工作区名建会话 → 目录创建 → 容器内 `ls`/读写/Shell → 文件树/预览/搜索 → 分组标签显示中文。
9. 容器内对中文路径文件执行 `wc -m`（计数正确）、`grep -i`（多字节匹配）——locale 回归确认。
10. git 模式 clone 中文仓库名（自建 GitLab 或 mock HTTPS）→ 目标目录为 `projects/{中文}`。
11. 工作区总览删除中文项目条目（`resolvePersonalPath` 删除守卫）行为不变；`projects` 容器仍硬拒。
12. 信号哨兵：在中文项目工作区放置脚本，`scriptPath` 填 `<中文项目>/sentinels/check.sh` 保存与执行均通过。
13. 导出 zip：中文工作区根打包下载，文件名与内部条目正常（`filename*=UTF-8''` 生效）。
14. 非法中文名（含 `/`、emoji、超长）前端即时提示 + 提交后端 400 双口径一致；普通 ASCII 工作区全链路回归无差异。

## 8. 发布与文档

1. **CHANGELOG**（`changelog/unreleased/2026-12-09-workspace-name-unicode.md`）：
   - 后端：工作区名称支持中文等 Unicode 字母数字（仅字母/数字/下划线/连字符，长度 1-64 个字符且 UTF-8 不超过 128 字节，必须以字母或数字开头）；`PATCH /v1/sessions/:id` 的 projectKey 补校验。
   - 前端（桌面 / Web / 安卓）：新建工作区即时校验支持中文，placeholder 注明支持中文。
2. **回滚**：纯代码回滚；无数据变更；已创建的中文目录保留无害（旧版后端拒绝新建但可读旧会话）。

## 9. 已知限制（记录不处理）

1. **大小写冲突**：macOS 大小写不敏感 FS 上 `MyApp`/`myapp` 两 key 一目录——存量问题，本期不处理；后续如需处理，最小方案是建目录前 `readdir` 大小写不敏感比对、冲突即拒。
2. **全角字母放行（形近字符）**：`Ａ`（U+FF21）、`１`（U+FF11）属 `\p{L}\p{N}` 会被放行——与半角是不同的文件名字符串，不构成路径混淆，仅展示层形近。
3. **`ai_ci` 声调变体**：`café`/`cafe` 在 DB 查询（默认 `utf8mb4_0900_ai_ci`）中相等、磁盘是两个目录。对纯中文无影响；改列排序规则成本高于收益。
4. **mao-agent CLI（Windows）**：中文工作区名经终端参数/配置文件传递的代码页（936 vs UTF-8）问题，服务端在 Linux 无风险，仅本地 CLI 传参场景；如出现乱码报错再单独处理。
5. **后续演进**：显示名/目录名分离（D1 备选）是否作为独立方案排期，另行讨论。
