# 安卓 APP

基于 **Capacitor 7** WebView 壳，包名 `cn.etarch.mao.app`。无 `electronAPI`：不能挑选本地目录、本地终端等桌面能力不可用；LOCAL 模式可选一台在线本地设备，再用该设备已有工作区或默认目录新建任务，其余场景仍以 CLOUD 为主。

生产环境**远程加载**与 Web/Electron 相同的桌面 Web URL（你部署的站点，如 `https://mao.example.com`），前端改动**无需打 APK**——部署 Web 后顶栏刷新或等待 `version.json` 提示即可。

## 与桌面 Web 的关系

| 变更类型 | 操作 |
|----------|------|
| 仅 `desktop/` 前端 UI | `deploy-desktop.sh` 或构建 `desktop/dist`，用户刷新 |
| 原生壳（MainActivity、OTA 插件、Capacitor 配置） | 更新发版说明后 `build-apk.sh` |

安卓专用 UI 在 `desktop/` 中用 `android-capacitor` / `Capacitor.isNativePlatform()` 守卫。

## 服务器与站点

一个通用 APK 可以连接多套私有部署，切换后立即重启加载新站点，不需要按域名单独打包。

- **默认地址**：App 不内置默认站点。优先级为「已保存地址 → 构建期 `--server-url` / `MAO_DEFAULT_SERVER_URL` → 无（首启强制填写）」。构建期写入的 HTTP 默认地址视为可信，不受「默认只允许 HTTPS」限制。
- **首次启动**：未保存过地址且无编译期默认时，直接进入原生服务器设置页强制填写（无遮罩加载），保存后重启加载目标站点；不填写就返回（返回键 / 取消）则直接退出 App。
- **入口**：启动加载超过 8 秒时遮罩上出现「服务器设置」；登录页底部「服务器设置」；设置 →「服务器」；长按桌面图标的「服务器设置」快捷方式。前三个入口都按原生 `ServerConfig` 插件是否存在显示，旧壳自动隐藏。
- **选择器**：卡片式布局：顶部「当前站点」，中间填写站点根 + 检测连通性，底部固定「取消 / 保存并切换」。最多保留 10 条最近连接记录，每条显示相对连接时间与 HTTP 标签，点「切换」直接生效并重启（当前站点置灰为「当前」）；点卡片可回填编辑。删除有二次确认。探测失败仍可二次确认强制保存（跨 origin 重定向除外，只能保存最终地址）。
- **仅支持站点根**：`https://mao.example.com`、`https://mao.example.com:8443`；带 `/api`、`/api/v1` 会自动去掉，`443`/`80` 默认端口会省略。`https://host/mao` 这类子路径会被拒绝——桌面端 `vite base: '/'` 与 history 路由要求部署在站点根，请改用独立域名。
- **HTTP**：默认只接受 HTTPS；勾选「允许 HTTP」并二次确认后可保存 `http://` 地址。HTTP 页面不是安全上下文，Git 撤销摘要与剪贴板写入已有前端兜底，但 token 和内容为明文传输，仅建议可信内网使用。
- **同源前置**：目标站点必须在同一 origin 提供 `/api/v1` 与 `/uploads`，且已部署包含同源改造的 `desktop/dist`。split-domain（SPA 与 API 不同源）站点必须在构建前端时显式设置 `VITE_API_BASE_URL`，不能直接使用通用 dist。

## 构建 APK（仅原生壳变更）

环境：JDK 21、Android SDK（`platforms;android-35`、`build-tools;34.0.0`）。

```bash
cd android
export ANDROID_HOME=/opt/android-sdk   # 按本机调整
bash build-apk.sh                      # --dry-run / --version 0.0.x
bash build-apk.sh --server-url https://mao.example.com --version-code 12
```

- `--server-url`（或 `MAO_DEFAULT_SERVER_URL`）：写入编译期默认站点，未保存过地址的首次启动直接加载它。
- `--version-code`：显式指定 versionCode；构建前若本机 `uploads/releases/android-latest.json` 的 versionCode 不小于该值会直接报错。用于私有站 OTA 必须严格递增的场景。
- `MAO_PUBLIC_BASE_URL`：生成清单里 `downloadUrl` 的基址，发布时必填（不设置则报错，`--dry-run` 可省）；私有站发版时设为该站域名。

签名：`MAO_KEYSTORE_*` 环境变量或本地 keystore 凭据文件（**勿入 git**）。

默认发布到数据目录 `uploads/releases/`：

- `mao-android-<versionName>-<versionCode>.apk`
- `android-latest.json`（OTA 清单，含原生 changelog）

`versionCode` 脚本按已发布 APK 自增；`versionName` 取自 `changelog/` 归档里最新一条版本号。

## 应用内更新

| 类型 | 机制 |
|------|------|
| 页面更新 | 轮询当前站点 `version.json`，与 Web/Electron 一致 |
| 原生壳 OTA | 当前站点 `/uploads/releases/android-latest.json` + `AppUpdate` 插件下载安装 APK |

OTA 清单与 APK 都从**当前配置的站点**获取，`downloadUrl` 支持相对路径（相对清单地址解析），切换服务器后不需要改壳。

**私有站 OTA 口径**：私有站只托管**官方签名**的 APK 和该站自己的 `android-latest.json`；不要用私有 keystore 重新构建。Android 只允许同签名覆盖安装，签名不同会安装失败；`versionCode` 不高于已装版本同样会被系统拒绝。私有站没有 releases 目录时 OTA 返回 `not-available` 且不弹提示，不影响 App 正常使用。

已签名的 APK 与 `android-latest.json` 也可通过管理后台「系统 → 客户端发布」或 `mao release upload <apk> ./android-latest.json` 发布，服务端会核对清单 `downloadUrl` 指向的 APK 是否在同批上传中（需 `release:write` 权限）。详见 [release.md](release.md)。

## 返回手势（2026-12-05 起，需配套 APK）

| 页面状态 | 返回手势 / 返回键行为 |
|----------|----------------------|
| 任务抽屉展开 | 面板内逐层回退（多选 → 右键菜单 → 分组详情 → 工作区列表），停在工作区列表则收起抽屉；对话页不动 |
| 移动断点下右侧抽屉展开 | 先收起右侧抽屉 |
| 会话页（抽屉收起） | 退到后台保活（重开仍是当前会话），不切换会话、不回退路由 |
| 设置页等非会话页 | 原生默认：WebView 历史回退（即回到会话页），无历史则退到后台 |

机制：原生 `BackNav` 插件 + 前端 `backButton` 事件（会话页面板挂载期间由 Web 接管决策）；非会话页与旧版 Web / 重载间隙走原生默认。仅改动 Web 时旧 APK 行为不变，需出新 APK 才有完整行为。

## 外链打开

App 内点击 http/https/mailto 链接（助手回复、文件预览、下载对话框等）由 `desktop/src/utils/externalLink.ts` 在 document 级统一拦截，经 `openExternalUrl()` 落到原生 `OpenUrl` 插件，用 `ACTION_VIEW` 交给系统浏览器或对应 App。

原因：WebView 未开启多窗口，页面里 `target="_blank"` 的 `window.open` 必然失败，不接管时点击无任何反应。工作区内文件相对链接、锚点跳转不受影响。若设备上没有可处理该链接的应用会给出提示。新增外链协议需同步 `OpenUrlPlugin.openUrl` 的白名单与前端 `EXTERNAL_PROTOCOL_RE`。

## 登录授权返回（mao:// deep link，2026-11-28 起）

安卓 App 用飞书 / ECP 飞书登录时，授权页交给系统浏览器完成；回调页（ECP 为 SPA 路由 `/auth/ecp/feishu-callback`，mao 飞书为后端渲染页 `GET /api/v1/auth/feishu/callback`）检测安卓浏览器 UA 后显示「登录成功」卡片与「返回 Mao App」按钮。按钮是 `mao://return` deep link：AndroidManifest 为 MainActivity 注册 `mao` scheme 的 `VIEW`/`BROWSABLE` intent-filter，点按即把 App 拉回前台（singleTask，经 onNewIntent 复用现有实例，不重建页面）；壳只解析 `mao://tasks/{id}`（见下节），`mao://return` 不在其中，只负责切前台——登录本身由 App 内登录页轮询后端状态完成。

卡片同时提供「在浏览器中继续」兜底与手动切换提示：旧版 App（未含该 intent-filter）上按钮点击无效，属预期。桌面 Web 的弹窗授权行为不变（成功页自动关窗 / 本页跳转）。

改动属**原生壳变更**：生效需重打 APK（`build-apk.sh`）；回调页文案部分随 `desktop/dist` 与后端 restart 先行生效。

## 打开指定会话（mao://tasks/{id}，2026-12-27 起，需新 APK）

`mao://tasks/{会话id}` 把 App 带到前台并打开该会话：原生 `AppDeepLink` 插件解析后通知前端，需配合新版前端；旧前端或旧 APK 下点击只回到前台，不报错。App 未运行时由链接冷启动，首屏加载完成后自动进入会话；未登录先进登录页，登录后进入；id 指向边路任务或子代理时进入其根主会话并打开对应 Tab。App 在后台且连接已超时断开时，回到前台会先自愈整页刷新一次，刷新后仍进入目标会话。会话不存在、已删除或不属于当前服务器时明确提示。首启尚未配置服务器时链接不保留，配置后进首页。其余 `mao://` 链接（含 `mao://return`）不解析，只回到前台。

手动验证：`adb shell am start -a android.intent.action.VIEW -d "mao://tasks/123"`。桌面客户端的同一协议见 [electron.md](electron.md#会话深链maotasksid2026-12-27-起需新安装包)。

## 云端终端（0.0.97 起）

CLOUD 任务可用云端终端（需 `terminal:use` 权限），安卓端额外提供底部虚拟按键条（Esc / Tab / Ctrl 粘滞 / 方向键 / Ctrl+C / Ctrl+D / 粘贴），软键盘弹出时面板自动避让。属纯前端能力，随 Web 部署生效，无需打 APK。LOCAL 任务的终端按绑定设备的主机状态开放（2026-11-19 起）：执行端的桌面客户端或 mao-agent 在线时安卓同样可开中继终端（shell 在那台电脑上），离线 / 版本过旧按按钮 tooltip 提示。详见 [desktop.md](desktop.md#终端)。

## 明确不做

LOCAL 能力、工具审批、系统推送、应用商店上架、移动端大改布局、独立后端/admin 功能。

## 部署侧 Nginx

桌面端 `mao.conf` 需反代 `/api/` 与 `/api/ws/`，并可选 `uploads/` 静态别名供 APK 与资源访问。见 [deploy.md](deploy.md)。
