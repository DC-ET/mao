### 前端（桌面 / Web / 安卓）

- **修复点「新会话」时控制台报 `Cannot read properties of null (reading 'commands')`**：主会话面板处于中心 Tab 区 KeepAlive 缓存时，点「新会话」同一轮里面板重新激活与新建态输入框切换同时发生，已卸载（tiptap 编辑器已销毁）的旧输入框激活钩子仍会执行并读取 `editor.commands` 抛错。现在输入框对编辑器的操作统一先判存活（schema 仍在才使用），已销毁实例直接跳过。
