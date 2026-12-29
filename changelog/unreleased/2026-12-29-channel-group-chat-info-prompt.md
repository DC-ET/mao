### 后端

- **飞书 / 钉钉群聊会话的系统提示词补上群 ID 与群名称**：会话工作区是飞书群聊目录时，系统提示词「工作环境」节注入「飞书群聊 chatId」与「飞书群名称」；是钉钉群聊目录时注入「钉钉群聊 conversationId」与「钉钉群名称」。飞书群名取 `feishu_chat.title` 缓存，钉钉群名取群入站回调的 `conversationTitle` 落库快照（`dingtalk_chat.title`），查不到时只输出群 ID。
