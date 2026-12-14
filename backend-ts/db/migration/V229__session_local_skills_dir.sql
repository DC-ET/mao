-- LOCAL 会话执行端技能目录（客户端在 skill_sync_done 自报的 `~` 展示路径）。
-- 提示词据此拼 SKILL.md 精确路径：执行端布局不同（桌面 ~/.mao/runtime/<hostKey>/<sid>/skills、
-- mao-agent ~/.mao/agent-cli/runtime/<sid>/skills），服务端不能凭空拼。
ALTER TABLE `session`
  ADD COLUMN `local_skills_dir` VARCHAR(255) NULL COMMENT 'LOCAL 会话执行端技能目录（客户端自报，如 ~/.mao/runtime/<host>/<sid>/skills）' AFTER `os_version`;

-- 逆运算（如需回滚）：
--   ALTER TABLE `session` DROP COLUMN `local_skills_dir`;
