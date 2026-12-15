# 环境变量与配置

部署与开发共用的配置说明。本地安装步骤见 [install.md](install.md)；生产 `.env` 示例见 [deploy.md](deploy.md)。

云端 Agent Shell / 云端终端注入的三级变量（系统全局 / 用户 / 工作区）不是本页的进程环境变量，用 `mao env` 管理，见 [env.md](env.md)。

## 站点域名

文档与命令示例统一用 `https://mao.example.com` 表示**你部署后的对外站点**（把主机名换成自己的域名）。路径约定见 [deploy.md](deploy.md)：桌面 `/`、管理后台 `/admin/`、API `/api/`、上传 `/uploads/`。

`mao-cli` / `mao-agent` 共用 `MAO_BASE_URL`（或 `--base-url`）。推荐写成站点根，例如 `https://mao.example.com`；也接受 `https://mao.example.com/api` 与 `https://mao.example.com/api/v1`，工具会自己归一化。

两个 CLI 都**不再内置默认站点地址**：`mao-agent` 首次 `login` 会在交互终端要求输入并保存到 `~/.mao/agent-cli/config.json`；`mao-cli` 的联网命令直接报错并给出设置方式（`--base-url` / `MAO_BASE_URL`），`logout` 仅做本地清理不受影响。云端执行环境（Agent 的 shell / 终端 PTY、容器）与桌面 LOCAL shell 由平台自动注入 `MAO_BASE_URL`——取系统设置「站点根地址」（`site.baseUrl`，留空回落 `upload.baseUrl`），私有化部署请在管理后台「系统设置 → 集成配置 → 站点」填写自己的实例地址。

## 默认账号

首次 Flyway 迁移创建：

| 用户名 | 密码 | 说明 |
|--------|------|------|
| admin | admin123 | 系统管理员，**上线后立即改密** |

## 数据目录（生产典型）

| 路径 | 用途 |
|------|------|
| `/opt/mao` | Git 仓库（源码 + dist + node_modules + `.env`） |
| `/opt/mao/skills` | 内置技能根（只读，随仓库发版）：白名单 `skills/builtin.json` 点名的技能 + `skills/bundled/` 下的技能，随 `git pull` 更新出现在「系统 Skills」；后台不可写 |
| `/opt/mao-data/workspace` | Agent 工作区（`WORKSPACE_ROOT`） |
| `/opt/mao-data/skills` | 平台技能源（`SKILLS_DIR`）：只放后台上传的系统技能，不得指向 git 检出内的 `skills/`（与内置根重叠会拒绝启动）；**容器内不可见**，容器内的技能操作路径一律用会话技能目录（系统提示中每个技能的 `Folder:` 路径，如 `/opt/mao-data/runtime/<uid>/<sid>/skills/<name>`） |
| `/opt/mao-data/skill-views` | 技能视图（`SKILL_VIEWS_DIR`）：平台技能按用户物化的只读副本，容器内按用户 ro 挂载；会话技能软链指向这里，源更新在下次会话执行时重建视图生效 |
| `/opt/mao-data/userskills` | 用户技能（`USER_SKILLS_DIR`） |
| `/opt/mao-data/uploads` | 上传与 APK OTA（`FILE_UPLOAD_DIR`） |
| `/opt/mao-data/send-files` | 发送附件快照（`FILE_SEND_DIR`）：发送时另存的附件副本，属主鉴权下载；不要配 Nginx `alias` |
| `/opt/mao-data/users` | CLOUD 用户 HOME（`MAO_USER_HOME_DIR`） |
| `/opt/mao-data/runtime` | 运行时状态、蓝绿部署锁（`MAO_RUNTIME_DIR`） |
| `/opt/mao-data/share` | share 根（`MAO_SHARE_DIR`）：按 Agent 隔离——`agent-experience/<agentId>/`（经验库）+ `agents/<agentId>/`（私有区/投放品）；容器内每 Agent 只挂自己的两条子路径 rw |

开发环境可使用仓库内或自定义路径，在 `backend-ts/.env` 中覆盖。

## 后端环境变量（常用）

| 变量 | 必需 | 说明 |
|------|------|------|
| `MAO_TS_PORT` | 否 | 监听端口，默认 9080 |
| `MAO_ROOT_DIR` | 否 | 仓库根，默认 `/opt/mao` |
| `MAO_LOG_DIR` | 否 | 日志目录 |
| `FLYWAY_ENABLED` | 否 | 启动时迁移，默认 true |
| `MYSQL_URL` / `MYSQL_USERNAME` / `MYSQL_PASSWORD` | **是** | MySQL |
| `MYSQL_QUERY_TIMEOUT_MS` | 否 | 单条 SQL / 事务控制的空闲超时（ms），默认 30000，`0` = 不限制。DB 失联或锁等待时超过该时间即中断连接并快速失败，避免接口无限挂起 |
| `JWT_SECRET` | 生产**是** | JWT 签名，禁止默认值 |
| `JWT_SHELL_EXPIRATION` | 否 | CLOUD shell 临时 JWT，默认 2h |
| `LOGIN_MAX_FAILURES` | 否 | 登录失败锁定阈值：同一 用户名+IP 在滑动窗口内连续失败 N 次后临时锁定，期间正确密码也被拒。默认 5；`0` = 关闭锁定（e2e 默认关闭）。**部署在 nginx 等反代后必须配置 `TRUSTED_PROXY_ADDRESSES`**（见上文 TLS 终止代理段落），否则所有请求共享代理 IP，锁键退化为按用户名全局锁，可被远程持续锁死登录 |
| `LOGIN_LOCK_MINUTES` | 否 | 登录锁定时长（分钟），窗口与锁定同一时长，默认 15，最小 1 |
| `APP_GIT_CREDENTIAL_SECRET` | **是** | Git Token AES 密钥；未配置拒绝启动 |
| `APP_NOTIFICATION_WEBHOOK_SECRET` | 建议 | 任务通知 Webhook 加密；同时加密开放接口（Webhook 触发器 / 出站订阅）的 secret。未配置时回退内置默认密钥，生产建议显式设置 |
| `APP_MCP_SECRET` | MCP 时建议 | MCP 环境变量加密 |
| `APP_SIGNAL_SECRET` | 哨兵时建议 | 信号哨兵请求头 / 请求体加密。未配置时回退内置默认密钥，生产建议显式设置；轮换后已存哨兵需重新填写请求头与请求体。凭据占位符（`{{MAO_TOKEN}}` / `{{ECP_TOKEN}}`）本身不含明文、落库即密文，轮换密钥只影响已存明文凭据，不影响占位符配置 |
| `APP_USER_TOOL_SECRET` | 自定义工具时建议 | 自定义 HTTP 工具请求头敏感值加密。未配置时回退内置默认密钥，生产建议显式设置；轮换后已存工具的敏感请求头需重新填写 |
| `WORKSPACE_ROOT` | **是** | 工作区根 |
| `SKILLS_DIR` / `USER_SKILLS_DIR` | **是** | 技能目录（平台技能源 / 用户技能）。`SKILLS_DIR` 只放后台上传的系统技能，不得指向 git 检出内的 `skills/`（内置技能根），重叠会拒绝启动 |
| `SKILL_VIEWS_DIR` | 否（docker 模式生产须配，见 [deploy.md](deploy.md)） | 技能视图根（平台技能的用户级只读副本），默认 `./skill-views`；生产配 `/opt/mao-data/skill-views`（纳入备份/监控）；漏配功能可用，但视图落在后端 cwd 下 |
| `FILE_UPLOAD_DIR` | **是** | 本地上传目录 |
| `FILE_SEND_DIR` | 否 | 发送附件快照根（`send_image` / `send_file` 发送时另存的副本），默认取 `{FILE_UPLOAD_DIR 的父目录}/send-files`（生产即 `/opt/mao-data/send-files`，与 `uploads/` 平级；只有 `FILE_UPLOAD_DIR` 与它都保持缺省时才落在后端 cwd 下），显式设置时以本变量为准（**不得配在 `FILE_UPLOAD_DIR` 之内**，启动即拒）。该目录只经带登录鉴权的 `/api/v1/files/send-download` 访问，**不要**为它加 Nginx `alias`，也不挂进工具容器；需纳入备份与磁盘监控；2026-11-25 起单文件上限 1GB，写入先落 `{FILE_SEND_DIR}/.tmp/` 再原子入位，启动只清理 6 小时前的残片（蓝绿双进程共用目录） |
| `MAO_RUNTIME_DIR` | 否 | 运行时目录 |
| `MAO_USER_HOME_DIR` | 否 | CLOUD 用户 HOME |
| `MAO_SHARE_DIR` | 否 | share 根，默认 `/opt/mao-data/share`：2026-11-09 起按 Agent 隔离（容器内每 Agent 只挂 `agent-experience/<agentId>` 与 `agents/<agentId>` 两条子路径 rw）；宿主机侧用于路径解析、启动兜底与经验库索引根。不属于 `MAO_CONTAINER_*` 容器调参系列 |
| `MAO_CLOUD_RUNTIME` | 否 | CLOUD 执行面运行时缺省值：`host`（默认，现状行为）；`docker` 每用户容器隔离（部署前置见 [deploy.md](deploy.md#容器隔离运行时v0295)）。管理后台「系统设置 → 运行环境 → 用户运行时模式」（`system_setting.runtime.mode`）优先于该变量，后台可切换且保存即生效 |
| `MAO_RUNTIME_IDENTITY` | 否 | 群聊会话运行身份：`execution`（默认）=执行期资源（技能、runtime 目录、产物、CLI 依赖、记忆）跟随**本次发言者**；`owner`=跟随会话归属（应急回退）。非法值回落默认并告警；重启生效 |
| `MAO_CONTAINER_*` | 否 | 容器模式参数：`MAO_CONTAINER_IDLE_MINUTES` / `MAO_CONTAINER_MAX_LIFETIME_HOURS` / `MAO_CONTAINER_MEMORY_MB` / `MAO_CONTAINER_CPUS` / `MAO_CONTAINER_PIDS_LIMIT` / `MAO_CONTAINER_IMAGE` / `MAO_CONTAINER_NETWORK` / `MAO_CONTAINER_CHANNEL_DIR` / `MAO_CONTAINER_DIST_DIR` / `MAO_CONTAINER_DEPS_DIR` / `MAO_CONTAINER_TMP_DIR`（默认 `/opt/mao-data/tmp`，按 `{tmpDir}/{userId}` 挂到容器 `/tmp`） / `MAO_CONTAINER_TMP_RETENTION_DAYS`（默认 7） / `MAO_CONTAINER_START_TIMEOUT_MS` |
| `MAO_BLUE_GREEN_DRAIN_SEC` | 否 | 蓝绿切换后停旧实例延迟，默认 60s |

### 账号密码登录

管理后台「系统设置 → 登录认证 → 账号密码登录」维护，配置键 `auth.password.enabled`，默认开启，保存后即时生效。关闭后只影响桌面 / Web / 安卓：登录页不再显示用户名密码，`POST /v1/auth/login` 返回「账号密码登录已关闭」（本地密码和 LDAP 都走这个接口）。管理后台登录页始终保留用户名密码，`POST /v1/auth/admin/login` 不受该开关影响，给本地 admin 留入口。已经登录的会话仍可刷新令牌。

关闭前必须已经启用飞书 OAuth（填写真实 App ID）或 ECP 飞书登录。密码登录已经关闭时，也不能再关掉最后一个飞书入口。升级需执行 V179 迁移；行缺失时仍视为开启。

### ECP 飞书登录（全站）

管理后台「系统设置 → 集成配置 → ECP 飞书登录」维护，默认关闭。配置键 `auth.ecp.config`（JSON），保存后对新登录与 renew 即时生效。开启后**新增** ECP 飞书登录入口，不关闭密码、LDAP、Mao 飞书 OAuth 与公司 SSO 换票；仅经 ECP 飞书登录的用户会加密保存 ECP `sessionToken` 并在 12 小时内自动 renew，CLOUD shell 将会话票写入虚拟 HOME 的 `~/.config/com.access.accessone/` 供内部 CLI（如 `bigdata-cli`）读取 Bearer，并注入环境变量 `ECP_TOKEN`。开启后飞书机器人通道会额外检查发送者是否有未过期的 ECP 票，没有则发送橙色标题「新用户绑定」的卡片（正文「请先点击下方按钮完成用户绑定（3分钟内有效）。」，按钮「点我绑定」），即使飞书账号已经绑定。

| 后台字段 | 默认 | 说明 |
|------|------|------|
| 启用 ECP 飞书登录 | 关闭 | 开启后新增 ECP 飞书入口，不关闭其它登录方式 |
| appCode | EK0001 | ECP 应用编码 |
| ECP API Base URL | `https://ecp.example.com/api/v1` | 示例网关，部署时改成实际地址 |
| loginVariant | PARTNER | 飞书授权变体，联调可调 |
| 桌面回调 URL | `https://mao.example.com/auth/ecp/feishu-callback` | 须与对外站点同源，并在 ECP 登记 |
| 管理后台回调 URL | `https://mao.example.com/admin/auth/ecp/feishu-callback` | 同上 |
| 通道公网回调 URL | 空 | 飞书通道「点我绑定」用，须在 ECP 登记；留空回落桌面回调 URL，此时外网（无内网/VPN）用户点卡片会卡在回调页 |

升级需执行 V111 迁移。`mao-cli` 本期不提供浏览器飞书登录，仅 Web/管理后台/Electron 入口。设计见 `docs/plan/2026-09/2026-09-14-ecp-native-login-technical-design.md`。

ECP 换票响应的 `data.user` 含可选 `avatar`：合法头像地址（http(s) 或 `/` 开头、无空白、≤512 字符）在首次自动建号时写入用户头像，缺失、为空或非法值忽略且不影响换票；已有账号的头像永不被覆盖。renew 响应不含用户信息，与此无关。

### 站点根地址（网页深链）

管理后台「系统设置 → 集成配置 → 站点」维护，配置键 `site.baseUrl`，保存后即时生效。飞书 / 钉钉卡片里的「会话详情」按钮等网页深链用它的 origin 拼 `/tasks/{id}`；留空则回落上传基础地址 `upload.baseUrl`，两者都空时不渲染按钮。

不要用 ECP 的「桌面回调 URL」充当站点根：该字段即使 ECP 整体关闭也保留占位值 `https://mao.example.com/...`，直接取它会让深链指向打不开的假域名（0.0.341 起深链已改用本配置）。

### 公司 SSO（Web Embed SDK）

此集成在管理后台「系统设置 → 集成配置 → 公司 SSO」维护，默认关闭。配置以单条 `auth.companySso.config` JSON 保存在系统设置中，保存后对新换票请求及预检即时生效，无需重启；不再读取或自动导入 `SSO_*` 环境变量。业务系统仍在 `MaoChat.init` 的 `auth.checkUrl` 指定校验地址，校验协议仍为公司 checkToken 协议。

| 后台字段 | 默认 | 说明 |
|------|------|------|
| 启用公司 SSO | 关闭 | 开启前必须配置以下两类白名单 |
| 宿主 Origin 白名单 | 空 | 支持精确 HTTP/HTTPS Origin（含 localhost、IP，可指定非默认端口）、`https://*.example.com` 子域模式（仅 HTTPS）或 `*` 全来源；不填路径或尾斜杠 |
| 校验域名白名单 | 空 | 如 `example.com,sso.example.com`；每项允许自身及其所有子域名，不填协议、路径、端口或通配符 |
| Access 有效期（秒） | 1800 | 60～3600 秒；实际不超过官方返回的 SSO 剩余有效期，不限制连续使用时长 |
| 校验超时（毫秒） | 3000 | 单次官方校验超时，1～30000 毫秒 |

宿主 Origin 可混合填写以下规则（逗号或换行分隔）：

- `https://admin.example.com`：精确匹配该 Origin。
- `http://localhost:2222`：精确 Origin 支持 HTTP 与 HTTPS，含 localhost、IPv4/IPv6 与非默认端口；默认端口请省略（HTTP 80、HTTPS 443），端口须匹配。HTTP 来源仅建议本地开发或内网联调使用。
- `https://*.example.com`：匹配 `https://a.example.com`、`https://a.b.example.com` 等任意层级子域，不包含根域 `https://example.com`，根域需单独登记。仅匹配 HTTPS 默认端口；需要非默认端口时填写 `https://*.example.com:8443`，端口严格匹配。
- `*`：不限制网页来源，包括 HTTP 页面和 `null` Origin；换票 CORS 允许所有来源，但不允许 Cookie 凭据模式。仍须有效 SSO Token，Mao 换票接口和校验 URL 仍要求 HTTPS，校验域名白名单保持独立生效。

子域模式不匹配 `evilexample.com`、`example.com.evil.com`，不允许部分星号、多重星号、路径、查询、片段或用户名密码；HTTP 仅可用于精确 Origin，不支持 `http://*.example.com`。配置 `*` 表示配置人员明确放开网页来源限制。

保存需 `settings:write` 权限；完整配置一次保存，非法值不会部分写入。升级需执行 V107 系统设置迁移；旧环境配置不导入，请在后台重新填写。关闭 SSO 后新换票被拒绝，不立即撤销已有 access，也不取消已受理任务。已开始换票请求使用其读取的配置快照。

TLS 终止代理属于服务器基础设施，不是 SSO 业务设置：`TRUSTED_PROXY_ADDRESSES` 仍由部署环境配置，默认不信任代理；必须填直连 Mao 的代理精确 IP，如 `127.0.0.1,::1`，禁止通配符或任意来源转发头。该策略同时约束终端（Web Shell）审计的 IP 记录：未配置可信代理时，客户端自带的 `X-Forwarded-For` / `X-Real-IP` 不再被采信，审计记录直连对端（反代）地址。

域名白名单支持完整域名或上级域名：`example.com` 匹配 `example.com`、`a.example.com`、`b.example.com` 及更深子域，不匹配 `evilexample.com` 或 `example.com.evil.com`；`sso.example.com` 仅覆盖自身及其下级子域。所有匹配域名及其路径的身份校验信任由配置人员判定；不另做 DNS 私网地址过滤。不同校验地址必须属于同一员工身份体系，身份源仍为 `company_sso`，不会按 URL 创建新身份源。

`auth.checkUrl` 必须为 HTTPS URL，不带用户名密码、片段或已有 `token` 查询参数；请求不跟随重定向。SDK 每次换票以 JSON `{checkUrl}` 传入地址，SSO Token 仍仅放在 Authorization Header。原 `SSO_CHECK_URL` 不再使用。

公司 checkToken 的可信 claims 为 `id`、`email`、`realName`、`exp`，另有可选 `avatar`：合法值（http(s) 或 `/` 开头、无空白、≤512 字符）在首次自动建号时写入用户头像，缺失、为空或非法值忽略且不影响换票；已有账号的头像永不被覆盖。

仅变更受信代理等启动配置时需重启。Nginx 必须覆盖 `X-Forwarded-Proto` 为 `$scheme` 并设置正确客户端转发链；后端监听端口须受防火墙保护。没有精确信任代理时，HTTP 后端不会因为来路提供 `X-Forwarded-Proto: https` 就接受 SSO 换票。

每 IP 每分钟最多 60 次换票、每个已校验身份每分钟最多 20 次，计数为进程内；多副本必须在网关加聚合限流。换票响应不缓存，SDK 不把 Token 写入浏览器持久化存储。换票成功后服务端按用户加密保存本次 company-sso token（表 `user_company_sso_token`，每次换票覆盖），供该用户的 CLOUD Agent 任务注入 `COMPANY_SSO_TOKEN`；升级需执行 V206。票过期后不再注入。当前官方协议不要求另加应用密钥；不要把用户 Token 写入 `.env`。

上线前核实邮箱可信且不重分配（测试/生产的公司用户 id 可以不同），完成成功/失效/停用实测。SSO 协议将 Token 放在 query 中，SSO 服务和网关必须对 query 脱敏；Mao 不输出完整上游 URL。接入及限制见 [embed-sdk.md](embed-sdk.md#公司-sso-接入)。

### 集成配置（0.0.82 起迁移至管理后台，勿再改环境变量）

LDAP 认证、飞书 OAuth 登录、上传方式（`UPLOAD_STORAGE_MODE` / `UPLOAD_BASE_URL`，存储模式支持 local / oss / cos / obs）、Tavily/TinyFish 搜索（`tools.tavilyApiKey` / `tools.tinyfishApiKey` / `tools.webSearchProvider`）、阿里云 OSS / 腾讯云 COS / 华为云 OBS 凭证，已全部迁入管理后台「系统设置 → 集成配置」，保存后**即时生效、无需重启**，密钥 AES-GCM 加密入库。旧环境变量（`LDAP_*`、`FEISHU_ENABLED`、`FEISHU_APP_*`、`TAVILY_API_KEY`、`TINYFISH_API_KEY`、`WEB_SEARCH_PROVIDER`、`OSS_*`、`COS_*`、`OBS_*` 等；`OSS_STS_*` 随 STS 直传废弃不再导入）仅在升级首次启动时由 SettingsBootstrap 自动导入 DB，之后一律以管理后台为准。

| 变量 | 必需 | 说明 |
|------|------|------|
| `SETTINGS_SECRET` | 加密项建议 | 集成配置密钥（LDAP 密码、飞书 Secret、搜索 Key、OSS/COS/OBS 凭证）的 AES 主密钥；未配置时加密项无法保存，可稍后在后台以明文项先行使用 |

### 全网搜索实现（0.0.83 新增）

web_search 工具支持 Tavily / TinyFish 双实现，在管理后台「系统设置 → 集成配置 → 网络工具」切换：`tools.webSearchProvider`（`tavily` 默认 / `tinyfish`）+ `tools.tinyfishApiKey`（AES 加密），切换即时生效无需重启。

### 飞书机器人通道（可选）

`backend-ts/.env.example` 模板已预置 `FEISHU_BOT_ENABLED=true` 与 `APP_FEISHU_BOT_SECRET=change-me` 占位（代码默认仍为关、无密钥）：用飞书的部署只需把占位值改成随机密钥（`openssl rand -base64 32`，一经使用不可更换），不用的部署改回 `false` 即可。

| 变量 | 默认 | 说明 |
|------|------|------|
| `FEISHU_BOT_ENABLED` | false | 飞书机器人通道总开关（需同时开启 `FEISHU_ENABLED`，绑定扫码走飞书 OAuth） |
| `APP_FEISHU_BOT_SECRET` | - | 机器人 App Secret 的 AES-GCM 加密密钥；未配置时管理后台无法添加机器人 |
| `FEISHU_BOT_LC_ENABLED` | true | 长连接开关 |
| `FEISHU_BOT_RECONCILE_INTERVAL_MS` | 5000 | 长连接一致性巡检间隔 |
| `FEISHU_BOT_RECONNECT_BASE_MS` | 1000 | 重连初始退避 |
| `FEISHU_BOT_RECONNECT_MAX_MS` | 30000 | 重连最大退避 |
| `FEISHU_BOT_MAX_CONSECUTIVE_FAILURES` | 5 | 连续失败告警阈值 |
| `FEISHU_BOT_GROUP_CONTEXT_MAX_ITEMS` | 20 | 群聊上下文注入的最大消息条数 |
| `FEISHU_BOT_MERGE_WINDOW_MS` | 1000 | 入站防抖合并窗口（毫秒）：同一发送者在同一会话（含话题）内窗口期中连续发出的多条纯文本消息合并为一次任务触发，正文按到达顺序拼接；带内嵌图片的富文本、图片、文件、`---`、私聊引用切换仍立即单独触发。设为 0 关闭合并，重启后端生效 |

注意：飞书应用需开通「获取用户 union_id」权限，否则无法识别发送者身份，全员按未绑定处理。使用详见 [feishu-bot.md](feishu-bot.md)。

### 钉钉机器人通道（可选，默认关闭）

| 变量 | 默认 | 说明 |
|------|------|------|
| `DINGTALK_BOT_ENABLED` | false | 钉钉机器人通道总开关 |
| `DINGTALK_BOT_RECONCILE_INTERVAL_MS` | 5000 | 扫表间隔 |
| `APP_DINGTALK_BOT_SECRET` | - | 机器人 Client Secret 的 AES-GCM 密钥，不复用飞书那一项 |
| `DINGTALK_CARD_TEMPLATE_ID` | - | 互动卡片模板（排队/进度/终态一卡到底共用），可被机器人行覆盖 |
| `DINGTALK_BOT_REPLY_MAX_LENGTH` | 2000 | markdown 截断长度 |
| `DINGTALK_BOT_GROUP_CONTEXT_MAX_ITEMS` | 10 | @ 往来条数 |
| `DINGTALK_BOT_GROUP_CONTEXT_MAX_MINUTES` | 120 | @ 往来时间窗 |
| `DINGTALK_BOT_MERGE_WINDOW_MS` | 1000 | 入站防抖合并窗口（毫秒）：同一发送者在同一会话内窗口期中连续发出的多条纯文本（含不带图富文本）合并为一次任务触发，正文按到达顺序拼接；带图富文本、图片、语音/视频、`---` 仍立即单独触发。设为 0 关闭合并，重启后端生效 |

绑定用登录应用（Client ID / Secret / 回调地址）已后台化，不再使用环境变量：管理后台「系统设置 → 登录认证 → 钉钉 OAuth 登录」，保存后即时生效。设置键 `dingtalk.oauth.clientId` / `dingtalk.oauth.clientSecret` / `dingtalk.oauth.redirectUri`。登录应用须与机器人同一企业，回调地址须与开放平台「登录与分享」一致。从旧版本升级时，`DINGTALK_OAUTH_CLIENT_ID` / `DINGTALK_OAUTH_SECRET` / `DINGTALK_OAUTH_REDIRECT_URI` 仍会被首次启动的 SettingsBootstrap 自动导入 DB，导入后即可从 `.env` 删除。

使用详见 [dingtalk-bot.md](dingtalk-bot.md)。任务完成通知里的钉钉 Webhook 与本通道无关。

### 微信 Bot（可选，默认开启）

`WEIXIN_BOT_ENABLED`（默认 true）为微信 Bot 总开关；语音回复依赖本机 `silk-encoder` / `ffmpeg`。绑定流程见 [weixin.md](weixin.md)。管理后台系统设置可指定 `weixin.agentId`、`weixin.modelId`。`WEIXIN_BOT_MERGE_WINDOW_MS`（默认 1000）为入站防抖合并窗口（毫秒）：同一用户窗口期中连续发出的多条纯文本合并为一次任务触发，正文按到达顺序拼接；图片/文件/语音消息单独处理，间隔超过窗口的两条消息仍是「后到消息接管」而非合并。设为 0 关闭合并，重启后端生效。

### 任务通知 Worker

`TASK_NOTIFICATION_WORKER_DELAY_MS`、`TASK_NOTIFICATION_BATCH_SIZE`、`TASK_NOTIFICATION_MAX_ATTEMPTS`。

### Harness 调参（0.0.89 起迁移至管理后台，勿再改 yml）

上下文压缩（`harness.compaction.*`：开关/上下文窗口/触发比例/摘要上限/循环中途压缩/请求体体积阈值 `triggerPayloadBytes` 默认 41943040 字节、0 表示关闭体积触发）、LLM 超时与限流重试（`harness.llm.*`）、Anthropic 协议前缀缓存（`harness.llm.anthropicAutoCache` 开关默认启用、`harness.llm.anthropicCacheTtl` 取值 `5m`/`1h` 默认 `5m`，重启后端生效）、网页抓取（`harness.webPage.*`：连接/读取超时、原始 HTML 字节上限、正文输出字符上限、User-Agent；`maxOutputLength` 默认 50000 字符，超出即截断并把完整正文落盘到会话 runtime 目录 `webPages/` 供 Agent 按需回读）、Shell 会话（`harness.shell.*`），已全部迁入管理后台「系统设置 → 集成配置」。均为启动时构建，**保存后需重启后端生效**；`application.yml` 不再读取这些键。Agent 级压缩覆盖（agent `configJson` 的 `compaction` 节点）优先于全局默认值。子代理执行无总时长限制（`harness.delegate.*` 已于 0.0.91 废弃）。

### 运维清理调度器（0.0.76 新增）

系统级定时清理 `MAO_RUNTIME_DIR` 下的临时数据（不跑 LLM、不产生消息）。回放保留时长已后台化（V202）：管理后台「系统设置 → 平台与运维 → 浏览器直播」可调回放本地保留天数与 shell 输出保留天数（保存后下一轮清理即生效，无需重启）；环境变量仅在 DB 行从未设置时由启动引导一次性导入，此后以后台配置为准。V218 起回放由独立生命周期任务默认每 10 分钟处理一轮，不再与 shell 输出共用同一条删除链路；shell 输出、网页全文与 skills 链接仍由通用调度器清理。

| 变量 | 默认 | 说明 |
|------|------|------|
| `MAO_CLEANUP_INTERVAL_MS` | 86400000（1 天） | 通用清理调度间隔（shell 输出、网页全文、skills 链接） |
| `MAO_CLEANUP_SHELL_MAX_AGE_DAYS` | 7 | 会话 runtime 下 `shellOutput/sh-*.out` 与 `webPages/*.md`（网页全文落盘）的保留天数。引导导入 `harness.cleanup.shellOutputMaxAgeDays` 后 env 不再生效 |
| `MAO_CLEANUP_BROWSER_REPLAY_DAYS` | 7 | 浏览器直播回放**本地保留天数**（0=不按天清理，也不自动归档；仍随会话删除级联清理）。引导导入 `harness.cleanup.browserReplayTtlDays` 后 env 不再生效 |
| `MAO_CLEANUP_SKILLS` | true | 是否清理会话 runtime 下的 skills 链接目录（活跃会话跳过）。技能以符号链接指向源目录，清理只删链接，不影响源与已全局安装的 CLI |

### 浏览器直播录制（V202 新增）

管理员在管理后台「系统设置 → 平台与运维 → 浏览器直播」开启「启用操作录制」后，浏览器直播画面在采集侧落盘为回放，直播 Tab 可回看（含时间轴 / 倍速 / 逐帧）。录屏含登录态页面等敏感信息，录制默认关闭；回放按本地保留天数清理，设为 0 表示不按天清理，也不会自动归档。会话删除时本地回放随 runtime 目录级联删除；若已开启归档，归档也同步级联删除。

| 变量 | 默认 | 说明 |
|------|------|------|
| `MAO_BROWSER_LIVE_RECORD` | 未注入 | sidecar 采集侧录制开关（=1 开启）。由后端按 `browserLive.recordEnabled` 自动注入（CLOUD 容器模式走 envelope、CLOUD host 模式走 shell env、桌面 LOCAL 走主进程 shell env），无需手工配置。注入前已启动的采集进程（同一会话内）需等它退出（浏览器关闭 / 2h 上限）后才生效 |
| `MAO_BROWSER_LIVE_RECORD_MAX_MB` | 300 | 单场回放体积上限（MB），超限截断停录本场，直播不受影响 |

2026-11-27 起新增两个跨会话回放入口：管理后台「运行 → 浏览器回放」（跨用户全局列表，`session:read` + 全局审计留痕，逐帧请求按路径豁免；仅云端录制，默认最近 7 天）与桌面「设置 → 浏览器回放」（本人全部录制，默认最近 30 天；Electron 另含本机 `~/.mao/runtime/<当前服务器>/` 下的 LOCAL 录制扫描，改了主进程需重出桌面安装包）。V218 起列表合并本地场次与未过期归档索引；仍保留 30 秒缓存、`refresh=1` 强制刷新，候选会话 / manifest / 归档查询超上限时返回截断提示而非静默丢数据。

### 浏览器回放对象存储归档（V218 新增）

归档是独立管理员开关，默认关闭，不复用 `upload.storageMode`，也没有新增环境变量；保存后下一轮生命周期任务生效，无需重启。仅 CLOUD 回放参与归档，LOCAL 录制仍留在用户设备。

| 设置键 | 默认 | 说明 |
|---|---|---|
| `harness.cleanup.browserReplayTtlDays` | 7 | 本地保留天数（0–365）；0=不按天清理本地，也不自动归档 |
| `browserReplay.archive.enabled` | `false` | 归档总开关；开启后 TTL 到期先归档成功再删本地 |
| `browserReplay.archive.provider` | 空 | `oss` / `cos` / `obs`；复用对应 provider 凭证 |
| `browserReplay.archive.bucket` | 空 | 留空复用 provider bucket；强烈建议独立私有 bucket |
| `browserReplay.archive.extraRetentionDays` | 90 | 本地到期后额外保留天数（1–365）；总保留 = 本地 TTL + 该值 |

开启时 provider、对应 region / AK / SK、有效 bucket（归档 bucket 优先，否则 provider bucket）与额外保留天数必须完整；允许只配归档 bucket，不强制配置附件 bucket。归档失败保留本地并重试，不会静默退化为直接删除；关闭开关只停止新增归档，已有归档仍可回放到到期或会话删除。只对开启后新到期的录制生效，已删除场次不可恢复。

归档内容含登录态页面（邮箱、后台、令牌等），保留期内管理员可查看；删除会话会同步删除本地与归档。`browser-replays/` 前缀必须私有读，若复用附件桶须精确拒绝匿名访问，不能沿用 `uploads/*` 公共读策略。开启前应通过 `POST /v1/system-settings/test/browser-replay-archive` 验证 PUT、签名 GET、匿名 GET 非 2xx 与 DELETE；详见 [settings.md](settings.md#浏览器回放归档browserreplayarchive) 与 [deploy.md](deploy.md#浏览器回放对象存储归档)。

**边界**：这是 TTL 到期后的冷归档，不提供 TTL 到期前的实时灾备；归档失败会保留本地并持续占盘，生产须监控 `/opt/mao-data/runtime` 磁盘余量。

### 密钥轮换注意

- 更换 `APP_GIT_CREDENTIAL_SECRET` 前需用旧密钥解密、新密钥重加密 `user_git_credential` 表。
- 更换 `APP_NOTIFICATION_WEBHOOK_SECRET` 前需重加密通知偏好与未完成投递记录。
- 更换 `SETTINGS_SECRET` 会导致集成配置中已加密的密钥项解密失败（视为未设置），需在管理后台重新填写各密钥。

## 前端环境变量

| 变量 | 说明 |
|------|------|
| `VITE_API_BASE_URL` | 构建期覆盖 API 根。生产默认不设置，运行时按页面 origin 推导 `{origin}/api/v1`；仅 split-domain（SPA 与 API 不同源）才显式设置完整 URL |
| `VITE_WS_BASE_URL` | 构建期覆盖 WebSocket（可选，默认从 API 地址推导） |

## mao-cli / mao-agent 环境变量

| 变量 | 说明 |
|------|------|
| `MAO_BASE_URL` | `mao-cli` 与 `mao-agent` 共用的站点地址，如 `https://mao.example.com`（也接受 `/api` 与 `/api/v1`；未设时的回落见上文「站点域名」） |
| `MAO_TOKEN` / `MAO_REFRESH_TOKEN` | JWT（与 `~/.mao/auth.json` 共用） |

兼容旧名：`MAO_USER_BASE_URL`、`MAO_ADMIN_BASE_URL`。

## 认证方式

| 方式 | 说明 |
|------|------|
| 本地密码 | 默认 |
| LDAP | 部署配置启用 |
| 飞书 OAuth | 部署配置启用 |
| ECP 飞书登录 | 管理后台「系统设置 → 集成配置 → ECP 飞书登录」启用 |
| 公司 SSO 换票 | Web Embed SDK 回调提供公司 Token，Mao 官方校验后签发 access，自动续期，不签发 refresh |
| JWT | 桌面/管理后台/CLI 共用；管理接口看权限不看 token 来源 |

用户信息里的 `authSource` 标注账号来源：`LOCAL` / `LDAP` / `FEISHU` / `ECP` / `COMPANY_SSO`。

云端 CLOUD shell 会为当前会话用户注入短效 `MAO_TOKEN`，供 `mao` CLI 免登录；若该用户经 ECP 飞书登录且票仍有效，同时注入 `ECP_TOKEN`（明文 ECP `sessionToken`）。若该用户通过公司 SSO 换过票且公司 token 未过期，同时注入 `COMPANY_SSO_TOKEN`（最近一次换票提交的 company-sso token，每条命令前刷新）。LOCAL 本机 shell 不注入这张票。CLOUD 与 LOCAL 的 Agent Shell 都会注入 `MAO_SESSION_WORKSPACE`（当前会话工作区的绝对路径，见 [env.md](env.md)）。

## API 前缀与文档

- REST：`/api/v1/`
- WebSocket：`/api/ws/stream`
- Swagger：`<后端>/api/swagger-ui.html`

主要模块：`auth`、`users`、`agents`、`sessions`、`models`、`skills`、`user-skills`（管理端聚合与指定用户上传另有 `admin/user-skills`）、`files`、`scheduled-tasks`、`mcp-servers`、`weixin` 等。
