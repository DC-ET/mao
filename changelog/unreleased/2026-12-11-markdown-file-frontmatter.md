### 前端（桌面 / Web / 安卓）

- **文件预览不再把 Markdown 头部元信息渲染成一坨**：`.md` 文件开头的 YAML front matter（`---` … `---`）不属于 CommonMark/GFM 规范，marked 原先只能按规范将它解成「分隔线 + setext 二级标题」，整段 title/keywords/summary 连成一行大标题。现在文件预览在渲染前剥离 front matter，改渲染成元信息属性卡片（键值分行、长值自动折行、值内 HTML 转义）；对话正文不启用该开关，正文里的 `---` 仍是普通分隔线。源码视图不受影响，仍显示原文。