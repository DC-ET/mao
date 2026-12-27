### 后端

- **修复 Windows 开发机上 lark-cli 技能依赖安装链失效**：`npm prefix -g` 输出的前缀路径解析此前写死按 `/` 开头判定（POSIX 口径），Windows 上被误判为「解析不出」而跳过让位。改用 `path.isAbsolute` 按本机口径判定。生产宿主机为 Linux，行为不变
