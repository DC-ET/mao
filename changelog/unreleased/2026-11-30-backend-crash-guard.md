### 后端

- **修复 MySQL 瞬断导致后端进程整体退出**：定时任务每分钟扫描原先直接用 `setInterval` fire-and-forget，数据库连接瞬断时 promise rejection 无人接收，Node 22 按 `unhandledRejection` 终止进程，整站随后不可用。现在扫描失败只记日志并等下一轮重试；新增进程级兜底，未处理的 rejection 不再杀进程，未捕获异常记录后退出交给 systemd 拉起。数据库连接补上 `error` 监听，全文停用词表初始化失败也不再冒泡成未捕获异常。
- **蓝绿后端单元崩溃自动重启**：systemd transient unit 从 `Restart=no` 改为 `Restart=on-failure`（3 秒后重试、不设启动次数上限）；停止旧实例改走 `systemctl stop`，避免 `kill -9` 被当成故障而把旧端口重新拉起。
