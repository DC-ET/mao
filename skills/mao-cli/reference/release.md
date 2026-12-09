# 客户端发布模块（release）

## 模块职责

把桌面端 / 安卓客户端更新包发布到服务端 `releases` 目录（生产为 `/opt/mao-data/uploads/releases`），供 Electron 自动更新与安卓 OTA 读取。替代手工 SCP 的 `publish-mac-release.sh` / `build-apk.sh` 发布步骤。需要 `release:write` 权限（默认只授予管理员角色）。

发布分两阶段：先逐文件流式暂存到**不公开**的暂存区，全部到齐后一次性校验更新清单并落位。清单引用的安装包必须与清单在同一批文件中，并按 sha512 / 大小校验；落位顺序是「安装包先、更新清单最后」，避免客户端读到半截文件。旧版本不会自动清理。

## 命令选择

| 场景 | 命令 |
|------|------|
| 查看当前已发布文件 | `mao release list` |
| 发布一批安装包 + 更新清单 | `mao release upload <文件...>` |
| 删除某个发布文件 | `mao release remove <文件名> --yes` |
| 图形界面操作 | 管理后台「系统 → 客户端发布」 |

## 命令：mao release list

### 用途
列出 releases 目录中的文件名、大小、时间戳与下载地址。

### 参数说明
| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--json` | 否 | flag | 机器可读 JSON 输出 |

### 示例
```bash
mao release list
mao release list --json
```

## 命令：mao release upload

### 用途
逐文件流式暂存到服务端，全部成功后校验清单 sha512 并落位。清单（`latest-mac.yml` / `latest.yml` / `android-latest.json`）引用的安装包必须在同一批文件中，且 sha512 与大小一致。

### 参数说明
| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `<文件...>` | 是 | 路径 | 一个或多个本地文件，可含安装包、`.blockmap`、更新清单 |
| `--timeout-ms <n>` | 否 | 数字 | 单请求超时毫秒；默认 30 分钟（安装包可达 160MB+） |
| `--json` | 否 | flag | 机器可读 JSON 输出 |

### 返回结果
`{ files: string[] }` —— 本次落位的文件名（安装包在前，更新清单最后）。

### 示例
```bash
# macOS 两个架构 + 清单 + blockmap 一次发布
mao release upload \
  ./Mao-0.0.543-arm64.dmg ./Mao-0.0.543-arm64.dmg.blockmap \
  ./Mao-0.0.543-arm64-mac.zip ./Mao-0.0.543-arm64-mac.zip.blockmap \
  ./Mao-0.0.543-intel.dmg ./Mao-0.0.543-intel-mac.zip \
  ./latest-mac.yml

# 安卓 APK + OTA 清单
mao release upload ./mao-android-0.0.543-44.apk ./android-latest.json --timeout-ms 600000
```

## 命令：mao release remove

### 用途
删除 releases 目录中的单个文件。若该文件仍被当前更新清单引用会被服务端拒绝（需先发布新清单）。删除必须显式传 `--yes` 防误删。

### 参数说明
| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `<文件名>` | 是 | 字符串 | 纯文件名，不能含路径分隔符 |
| `--yes` | 是 | flag | 显式确认删除（也接受 `-y`） |

### 示例
```bash
mao release remove old-package.zip --yes
```

## 端点

| 方法 | 路径 | 权限 | 说明 |
|------|------|------|------|
| GET | `/v1/admin/releases` | `release:write` | 文件列表 |
| POST | `/v1/admin/releases/stage` | `release:write` | 流式暂存；追加会话传 `?token=` |
| POST | `/v1/admin/releases/commit` | `release:write` | 校验清单并落位 |
| DELETE | `/v1/admin/releases/stage/:token` | `release:write` | 取消暂存 |
| DELETE | `/v1/admin/releases/:name` | `release:write` | 删除单个文件 |

## 注意事项

- 清单里 `sha512` 是 base64 编码的摘要（electron-builder 产物即此格式），与文件内容逐字节比对，不匹配会拒绝发布且目录不变。
- `android-latest.json` 的 `downloadUrl` 支持绝对 URL 或相对路径，取最后一段文件名核对 APK 是否在本次上传中。
- 暂存会话超过 6 小时未提交会由服务端自动清理；发布失败（stage 成功但 commit 失败）时 CLI 会尝试取消暂存。
- 管理后台图形界面上传时，传输中继续选择或拖入的文件会进入同一暂存队列并顺序追加，不会中止当前请求；commit 校验落位阶段很短，该阶段会提示稍后再拖入。stage 失败后已暂存内容保留，可补传缺失文件或重试发布。
- 所有操作自动进审计日志（objectType `admin.releases`）。
