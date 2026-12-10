### 后端

- **发布工作台对齐 Linux 发布契约**：更新清单集合补入 `latest-linux.yml`（manifest-last 落位顺序、commit 引用 / sha512 / size 校验、删除引用保护此前只认 macOS / Windows / 安卓清单，Linux 清单被当普通文件）；产物扩展名白名单补入 `.deb` / `.appimage` / `.rpm` / `.tar.gz`，Linux 安装包可以上传与删除，不再「列表能看到、一删就报不支持的文件类型」。
- **工具结果摘要按码元截断**：`truncate()` 改用 `clipByCodePoints()`，shell 命令、URL、错误消息等摘要的切点落在 emoji 代理对中间时回退一个码元，不再产生孤代理落库后变 U+FFFD 乱码（同 weixin 分片、偏好别名等已修过的缺陷类）。

### 终端 CLI（mao-agent）

- **默认拒绝清单覆盖 macOS / Windows 的 ~/.ssh**：`ssh-write` 规则补入 `/Users/<user>`、`C:\Users\<user>` 与 Git Bash `/c/Users/<user>` 形态，`.ssh` 前分隔符兼容正反斜杠；此前 macOS 绝对路径可绕过硬门禁（写文件沙箱放开后该清单是敏感路径的唯一拦截层）。`~`、`$HOME`、`/root`、`/home/<user>` 既有拦截不变。
- **value 型选项不再吞掉未知长选项**：`--agent --bogus chat` 在解析期即报「选项缺少值」，不再把 `--bogus` 吞成 agent 名延后到运行期报「找不到名为 --bogus 的 Agent」。负数（`-1`）与单独 `-` 作为值不受影响。
- **拒绝清单与参数解析回归**：新增 macOS / Windows 路径拦截与负数值用例；2026-12-10 审查锚点从 `it.fails` 转为正式通过用例。

### 终端 CLI（mao-cli）

- **数字选项空串 / 纯空白按「未提供」处理**：`--id="$EMPTY"`、`--timeout-ms=` 等空值此前被 `Number('')` 解析成 `0`，必填 id 不报缺参、超时静默变 0ms；现在 `optionalNumber` / `requireNumber` 链对空串与纯空白按未下发处理，合法 `0`（数字 0 与非空 `"0"`）不受影响。仅数字链收口，`--description=` 等字符串 PATCH 语义不变。
