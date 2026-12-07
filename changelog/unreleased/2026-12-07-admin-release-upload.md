### 后端

- **新增客户端发布 API（`/v1/admin/releases`，需 `release:write`）**：支持 `stage` 流式暂存、`commit` 校验落位、文件列表、删除与暂存取消。暂存目录位于 `FILE_UPLOAD_DIR` 同级（不在公开 `/uploads/` 静态树内），单文件流式写入并计算 sha512；commit 解析 `latest-mac.yml` / `latest.yml` / `android-latest.json`，核对被引用安装包在本次上传中且 sha512 / 大小一致，再按「安装包先、更新清单最后」原子落位，复刻 `publish-mac-release.sh` 的 manifest-last 语义。删除时若文件仍被当前清单引用会拒绝，防止更新链断裂。新增 `release:write` 权限种子（V225 迁移，仅授管理员角色），全部端点自动进审计。
- **新增错误码 `RELEASE_PUBLISH_FAILED`（3064）**：承载暂存/清单校验/落位失败的业务错误。

### 管理后台

- **新增「系统 → 客户端发布」工作台（文件管理器风格）**：网格 / 列表两种视图展示当前 releases 文件（图标按清单 / 安装包 / blockmap 区分，含大小与时间），支持按名称或时间排序、刷新；文件可点选 / 全选后批量下载与二次确认删除；拖放文件到页面即直接上传发布（含「上传中 / 校验发布中」进度遮罩）。清单校验失败时保留暂存会话，横幅展示缺失 / 不一致明细，可补传缺失文件后一键重试发布，不必整批重传。无 `release:write` 权限的账号只能查看与下载，看不到上传 / 删除入口。

### 终端 CLI（mao-cli）

- **新增 `mao release` 命令组**：`list` 列出发布文件、`upload <文件...>` 逐文件暂存后一次性校验发布（默认超时提高到 30 分钟，可用 `--timeout-ms` 覆盖）、`remove <文件名> --yes` 删除（强制显式确认防误删）。需 `release:write` 权限；用法见 `reference/release.md`。
