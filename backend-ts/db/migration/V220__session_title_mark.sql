-- 会话标题生成时额外记下 2 个字的关键词，供任务栏头像展示。
-- NULL = 历史会话或生成失败，客户端回退为标题前两个字。
ALTER TABLE `session`
    ADD COLUMN `title_mark` VARCHAR(8) NULL
        COMMENT '标题关键词，固定 2 个字。NULL = 未生成（历史会话取标题前两字）' AFTER `title`;
