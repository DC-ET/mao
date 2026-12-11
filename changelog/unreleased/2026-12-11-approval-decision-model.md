### 后端

- **前置决策模型纳入模型管理（decision 模型类型）**：模型管理新增 `decision` 类型，承载 Jev Decisions 协议（原 `approval.jev.*` 三项配置）。新增 `GET /v1/models/active?modelType=decision` 供系统设置下拉；`POST /v1/admin/models` / `PUT` 对 decision 强制 `api_key` 凭证并清空聊天相关字段，端点必须是完整 http(s) URL；连通性测试发送固定 `read_file` 探针并返回高风险概率与上游模型名。系统设置「前置决策模型」改为 `approval.decisionModelId`，保存时校验模型类型 / 启用状态 / 凭证方式 / 必填字段。
- **运行时改为即时解析模型**：`JevRiskAssessor` 每次决策读取 `approval.decisionModelId` → 查 `decision` 模型 → 构建连接参数；未配置、模型停用 / 删除 / 类型不符 / 字段缺失时降级为 LLM 审批。决策请求 10s 超时现在覆盖响应体读取，响应体停滞不再挂到 undici 默认超时。
- **迁移脚本**：新增 `npm run migrate:approval-decision-model`，把旧 `approval.jev.endpoint` / `model` / `apiKey` 迁成 decision 模型并清理旧三行；支持 `--dry-run`（无锁只读）与 `--rollback`（恢复旧三行并软删迁移模型），参数严格校验。**未执行迁移时前置决策关闭，审批仍可用**。
- **删除 Jev 测试连接接口**：移除 `POST /v1/system-settings/test/jev` 与 `settings-test.service` 中的 Jev 探针；决策模型改在模型管理里测试。
- **引用保护**：被 `approval.decisionModelId` 选中的模型拒绝删除 / 停用 / 改类型。

### 管理后台

- **模型管理新增「决策模型」类型**：列表新增决策 Tab（隐藏视觉 / 默认 / 客户端可选 / 上下文窗口等聊天列），表单隐藏聊天相关字段并提示填写完整端点；测试按钮显示「测试决策」，结果弹窗展示高风险概率、上游模型与耗时。
- **决策模型表单新增通道预设**：接入配置提供「通道预设」下拉（TypeSafe Jev / OpenRouter Decisions / 自定义），选中后自动回填完整端点与模型名；两者使用同一套 Jev Decisions 协议，不新增后端概念。decision 类型下 API 地址不再渲染空的协议后缀槽。
- **系统设置前置决策模型改为模型下拉**：选项来自启用中的 decision 模型，显示名称（模型标识），留空表示关闭；删除旧 Jev 测试连接按钮，旧 `approval.jev.*` 设置项标记为已下线。

### 终端 CLI（mao-cli）

- **模型命令支持 decision**：`model list/create/update --model-type decision`；`model list-active --model-type text|decision`（缺省 text）。
- **删除 `settings test jev`**：决策模型连接测试改走模型管理的测试能力。
