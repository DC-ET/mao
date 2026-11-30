-- V217: Agent 执行进展播报（静默轮旁路摘要）设置种子（技术方案 2026-11-30 §3.4）。
--
-- 复用 session_activity 表（type='progress_note'）落库，不新建表；本迁移只种四个
-- system_setting 行。admin 设置页按 system_setting 行数据驱动渲染（editable=1 才出控件），
-- 不落行则设置页无 UI、搜索目录无落点，故迁移种行；后端读取侧仍以「缺键 = 默认值」
-- 兜底（progressNoteEnabled() fail-open、三个 int getter 回落默认并 clamp），删行不致命。
--
-- 语义与 agentReport.enabled 一致：admin 改完下一轮会话生效，执行中不改（执行开始快照进
-- context）。三个 int 键进 HARNESS_INT_KEYS 吃正整数校验，区间 clamp 在 getter 内做。
INSERT IGNORE INTO `system_setting` (`setting_key`, `value`, `category`, `description`, `editable`) VALUES
('harness.progressNote.enabled', 'true', 'Agent 与模型', '执行进展播报总开关：Agent 连续多轮只调工具不输出正文时，用当前会话模型旁路生成一句进展说明（IM 卡片正文槽 / 桌面气泡 / CLI 可见，刷新后仍可见）。关闭后所有会话不再生成；默认开启', 1),
('harness.progressNote.silentRounds', '15', 'Agent 与模型', '连续静默轮阈值：连续这么多轮只调工具、无正文说明后触发一次播报。过小会增加旁路 LLM 调用频率与成本；合法区间 3-100，默认 15', 1),
('harness.progressNote.cooldownRounds', '5', 'Agent 与模型', '播报冷却轮数：两次播报之间的最小间隔轮数。过小会提高调用频率；合法区间 1-50，默认 5', 1),
('harness.progressNote.maxPerExecution', '20', 'Agent 与模型', '单次执行播报条数上限：一次执行内最多生成多少条播报（硬顶，防长任务成本失控）；合法区间 1-100，默认 20', 1);
