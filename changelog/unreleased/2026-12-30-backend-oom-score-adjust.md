### 后端

- **后端蓝绿实例设置 OOM 保护**：`scripts/lib/blue-green.sh` 启动 systemd transient unit 时增加 `--property=OOMScoreAdjust=-500`，内存紧张时降低后端进程（node）被内核 OOM killer 优先杀掉的概率，避免线上服务因内存压力意外中断。
