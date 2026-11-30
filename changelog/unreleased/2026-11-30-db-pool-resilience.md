### 后端

- **数据库连接池加固，MySQL 重启不再拖垮全站**：此前 MySQL 实例重启后，连接池里的失效连接会一直挂着，所有依赖数据库的接口无限排队且不报错，只能重启后端进程恢复。现在：单条 SQL 与事务控制加空闲超时（默认 30s，`MYSQL_QUERY_TIMEOUT_MS` 可调），超时即销毁连接并快速失败；从连接池获取连接加超时（复用 `hikari.connection-timeout`，默认 10s），池被占满时不再无限等待；连接开启 TCP keepalive（10s 起探测）并按 `hikari.idle-timeout` 回收空闲连接；池满排队时输出告警日志（10s 节流）。
