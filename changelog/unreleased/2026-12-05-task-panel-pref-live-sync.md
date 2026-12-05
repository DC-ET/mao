### 后端

- **任务面板偏好变更改为多端实时同步**：`PUT /v1/user-preferences/task-panel` 保存成功后按用户广播 WS `task_panel_updated`（用户级事件，`sessionId=null`，只带新 `version`），加入关键帧白名单避免队列拥塞时静默丢失；冲突（3032）时不广播，广播失败不影响保存结果。

### 前端（桌面 / Web / 安卓）

- **别端改过工作区头像 / 分组别名 / 折叠后，已打开的任务栏立即刷新**：此前偏好只在进入任务面板时拉一次，用 `mao pref task-panel set --group-avatar`、另一台设备或飞书改完后，当前面板会一直显示旧工作区头像直到手动刷新。现在监听 `task_panel_updated`，版本前进时重拉整表；本地有未发出的防抖保存或在途 PUT 时跳过本次同步，避免冲掉刚做的编辑，自己 PUT 的回环帧按版本号过滤。另补充：桌面端偏好同步失败时保留当前 UI，不回退成空表。

### 终端 CLI（mao-cli）

- **`mao pref task-panel set` 新增单键参数 `--group-avatar`，修复改一个工作区头像会抹掉其他工作区头像的问题**：`--group-avatars` 原本是整表覆盖字段，只传一条新头像就会把其他分组的头像全部清掉（桌面端因为手上有完整表所以不触发）。新参数 `--group-avatar 'CLOUD:/path/to/ws=/uploads/2/a.png'` 可重复传多条，内部先读整表、合并本次改动再带 `version` 提交，默认遇 3032 冲突自动重取合并重试（最多 3 次），显式 `--expected-version` 时保持严格 CAS 不重试；值为空表示删除该分组头像、恢复字母头像。同时补充 `--group-avatars` 的整表覆盖警告，新增 14 条单测并接入 CI。
