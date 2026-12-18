### 后端

- **容器内 Node 堆上限随容器内存放宽并禁用 core dump**：给用户运行时容器注入 `NODE_OPTIONS=--max-old-space-size=<MAO_CONTAINER_MEMORY_MB 的 3/4>`（如 8192MB 容器给 6144MB；V8 默认只有容器内存一半，大前端 MPA 的 `vite build` 会 heap OOM abort），并统一加 `--ulimit core=0`，V8 abort 时不再由 apport 把 2~3.5GB 的 core 写到宿主系统盘 `/var/lib/apport/coredump`。
