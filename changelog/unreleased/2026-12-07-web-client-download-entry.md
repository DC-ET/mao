### 前端（桌面 / Web / 安卓）

- **Web 端顶栏新增「下载客户端」入口**：用浏览器访问时，顶栏中间区（靠右）出现下载按钮；Electron 客户端、安卓壳与手机浏览器（含 iPad）都不显示。按钮是否出现由站点是否读得到更新清单决定——取 `{站点根}/uploads/releases/` 下的 electron-builder 清单（macOS `latest-mac.yml` / Windows `latest.yml` / Linux `latest-linux.yml`），404、超时（5 秒）或清单里没有对应安装包时整个入口不渲染，不给用户下不了的链接。macOS 点开是下拉二选一（Apple 芯片 / Intel），Chrome、Edge 经 Client Hints 读出真实芯片后把匹配项置顶并标「推荐」，Safari、Firefox 无此 API 则由用户自选；Windows 清单只有一种包，直接点即下载 `.exe`。只认安装包本体：macOS 取 `.dmg`、Windows 取 `.exe`，清单里只有 `-mac.zip`（autoUpdater 的增量包）时不降级，该平台入口直接不显示。iPadOS 的 UA 与 macOS 相同，按触点数量排除，不误弹 macOS 客户端。
