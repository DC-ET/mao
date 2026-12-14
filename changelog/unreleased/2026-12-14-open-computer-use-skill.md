### 后端

- **新增内置技能 open-computer-use（LOCAL 桌面 GUI 自动化）**：收编上游 iFurySt/open-computer-use（MIT）的技能包，LOCAL 会话里 Agent 可读取应用 AX 树、按元素索引点击、键入与按键，完成「在某个 App 里点一下 / 填个表单」这类任务。系统 Skills 出现内置技能（只读），管理员按既有 Agent / 角色授权流程勾选。依赖装在**用户电脑**（`npm install -g open-computer-use`，macOS 14+ 需给「Open Computer Use」授予辅助功能与屏幕录制），服务器侧零依赖、不进 runtime 镜像、无运行依赖 provider。CLOUD 容器无 GUI 不可用（技能内覆盖层会先判断执行模式并如实说明）；模型看不到截图，技能按 AX 文本操作；审批只到 shell 工具层，GUI 动作本身没有语义级审批（`--calls` / REPL 内后续动作不再逐条确认），安全边界由技能内规则与用户确认承担。
