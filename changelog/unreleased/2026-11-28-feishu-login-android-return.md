### 前端（桌面 / Web / 安卓）

- **安卓飞书授权完成后一键返回 App**：此前安卓 App 用飞书 / ECP 飞书登录时，授权在外部系统浏览器完成后页面停在浏览器里毫无指引（登录其实在 App 内已由轮询完成），需要用户自己想起切回 App；现在 ECP 回调页在安卓浏览器上登录成功后显示「登录成功」卡片与「返回 Mao App」按钮（`mao://` deep link 把 App 拉回前台），并保留「在浏览器中继续」兜底。桌面 Web 弹窗行为不变（成功页自动关窗 / 本页跳转）。

### 安卓原生

- **注册 `mao://` deep link**：AndroidManifest 为 MainActivity 新增 `mao` scheme 的 `VIEW`/`BROWSABLE` intent-filter，浏览器页面点按 `mao://return` 即可把 App 拉回前台（singleTask 经 onNewIntent 复用现有实例，不重建页面、不解析参数）。配合登录回调页的「返回 Mao App」按钮使用；旧版 App 上按钮无效，回调页同时提供手动切换提示。生效需重打 APK。

### 后端

- **mao 飞书登录回调页支持安卓提示**：`GET /api/v1/auth/feishu/callback` 检测安卓浏览器 UA，成功页改渲染「返回 Mao App」按钮与指引文案（系统浏览器标签页非 JS 打开、关不掉自己，原「正在回到原来的页面」文案不实）；桌面 Web 弹窗仍自动关窗。
