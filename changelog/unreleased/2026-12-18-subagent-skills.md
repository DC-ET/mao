### 后端

- **后台子代理系统提示重新注入技能清单**：子代理不再清空可用技能（`availableSkillNames` / `availableSkillDocs`），与主代理一致获得当前运行身份和 Agent 授权的技能目录及 `SKILL.md` 路径；LOCAL 子代理沿用父会话上报的 `localSkillsDir`，CLOUD 子会话在构建上下文时同步技能。
