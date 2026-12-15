### 管理后台

- **Skills 页「运行依赖」列：全部就绪时合并为单个「依赖就绪」标签**：此前每个依赖条目各渲染一张标签，lark-cli 就绪后会出现两张一模一样的绿标签（binary 与 shim 各一张），看起来像重复。现在有未就绪条目时仍逐条渲染（每张标签都是一次可操作的故障提示），全部就绪则合并为一张；悬停 tooltip 会逐条列出「条目名：详情」（如「lark-cli 官方二进制：lark-cli 1.0.98；PATH 入口（ECP→UAT shim）：/usr/local/node/bin/lark-cli」），未就绪条目缺 detail 时 tooltip 用「条目名：文案」兜底，不再出现空 tooltip。
