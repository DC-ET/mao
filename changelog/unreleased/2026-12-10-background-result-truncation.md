### 后端

- **修复后台任务结果含超大非 output 字段时被截成非法 JSON**：`BackgroundTaskManager.normalizeResult` 此前只收敛 `output`，其它字段（如超长 `message`/附加字段）撑爆上限后走末尾硬截断，模型拿到无法解析的半截 JSON；现改为逐字段裁剪并保留标量字段，结果恒为合法 JSON。
