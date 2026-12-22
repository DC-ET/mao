# 工具模块（tool）

## 模块职责

只读查询服务端已注册的内置工具名称与描述。不执行工具。

> `/v1/tools` 是全局目录，不代表每个 Agent 都能调用：`generate_image` / `edit_image` 需该 Agent 启用「图片生成」特色工具且存在启用的图像模型；`text_to_speech` 需启用「语音合成」且存在 OpenAI 兼容（Chat 音频输出）或 OpenAI 专用 TTS（`openai-speech`）的音频模型。未启用或无可用模型时，工具不会出现在该 Agent 的会话工具集中。
>
> 实际使用的模型（2026-11-27 起）：Agent 指定模型 → 该类型默认模型 → 首个启用模型。Agent 可在管理后台绑定具体图片 / 语音模型；绑定模型被停用 / 删除 / 类型或协议不匹配时**不回退默认**，对应工具在该 Agent 会话中直接不可用（fail-closed）。微信语音回复只跟随全局语音默认模型，不看 Agent 绑定。

## 命令选择

| 场景 | 命令 |
|------|------|
| 列出全部工具 | `tool list` |
| 按名查询 | `tool get` |

---

## 命令：mao tool list

### 用途

列出内置工具。

### 参数说明

无。需要鉴权。

### 返回结果

数组元素：`name`、`description`。

### 示例

```bash
mao tool list --json
```

---

## 命令：mao tool get

### 用途

按工具名获取详情。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--name` | 是 | 字符串 | 工具名称，如 `bash`、`read_file` |

### 示例

```bash
mao tool get --name bash
```

## 语音合成工具：text_to_speech（2026-12-22 语音生成双协议）

由 Agent 调用，不是 `mao tool` 的执行命令。

- 输入：`text`（必填，最多 2000 字）、`voice`（可选音色名，字符串，trim 后最长 64 字符，如 alloy / nova / Cherry；空串视为未传）、`speed`（可选语速，0.25~4 的有限数字，不传默认 1.0）。
- 音色优先级：工具显式 `voice` > 模型 `ttsVoice` > `alloy`。`voice` 对两种语音协议都生效（写入 `request.audio.voice`：`openai-compatible` 原样透传，`openai-speech` 映射到请求体 `voice`）；模型级 `ttsVoice` 仅 `openai-speech` 适配器读取，`openai-compatible` 不自动注入。
- `speed` 仅 `openai-speech` 支持：写入请求体 `speed`（不传不发送）；对 `openai-compatible` 模型显式传 `speed` 返回 `unsupported_speed` 且不发请求。
- 参数/协议错误码：`invalid_text`、`text_too_long`、`invalid_voice`、`invalid_speed`、`unsupported_speed`、`unsupported_protocol`（协议需为 OpenAI 兼容或 OpenAI 专用 TTS）、`invalid_model_config`、`no_model`、`empty_audio`、`write_failed`、`tts_failed`。
- 结果字段不变：`audio_url`、`audio_path`、`format`、`size_bytes`、`model`、`text_length`（音频超过 20MB 时附 `warning`）；需要把音频直接发给用户时把 `audio_path` 作为 `send_file` 的 file 参数。`openai-speech` 的 `llm_call` 流水 token 记 0、不产生成本（按字符计费，响应无 usage）。

## 对话内搜索：grep_search（CLOUD）

由 Agent 在后端执行，不是 `mao tool` 的执行命令。

- 未安装 ripgrep（`rg`）时，使用异步流式逐行读取，不再因文件超过 10 MiB 而静默跳过；本次流式化不涉及 `rg` 分支或 LOCAL 工具。
- 保留正则表达式 `pattern`、大小写选项 `ignore_case`、文件过滤 `glob`、上下文 `context_lines` 与输出上限 `max_output_chars`；输出截断时返回 `truncated: true`；负 `context_lines` 或 `<1` 的 `max_output_chars` 返回参数错误，不再静默按「0 命中」返回。
- 无 `rg` 分支遇到文件读取或目录访问错误会明确返回 `error`，不应将其视为“没有匹配”。

## 对话内搜索：glob_search（CLOUD）

由 Agent 在后端按文件名 / 路径搜索，不是 `mao tool` 的执行命令；以下规则不涉及 LOCAL 工具。

- 统一异步按需遍历目录，不再依赖 `rg`；使用 minimatch 匹配，支持 `**`、花括号（如 `*.{ts,js}`）、字符组（如 `[ab].ts`），`.` 按字面点匹配。
- 包含隐藏文件，不读取 `.gitignore` / `.ignore`；固定排除目录：`node_modules`、`__pycache__`、`.git`、`target`、`dist`、`build`、`.next`、`.nuxt`、`.venv`、`venv`、`.idea`、`.vscode`（源码：`backend-ts/src/harness/tool/impl/glob-search-tool.ts` 的 `IGNORED_DIRS`）。遍历不跟随符号链接。
- 访问失败明确返回 `error`，不能视为“没有匹配”。
- `head_limit` 须为正整数，默认 100；仅发现超出上限的额外匹配时才返回 `truncated: true`，恰好达到上限不算截断。`total_matched` 等于返回的 `files` 数量，不是全量匹配数。
- 与搜索文件内容的 `grep_search` 不同：`grep_search` 仍区分 `rg` / 无 `rg` 分支，不应将上述遍历、忽略规则与计数语义套用于它。

## 注意事项

- 本模块仅查询元数据，不会触发 LOCAL/CLOUD 工具执行
- 对话中的工具调用不在本 CLI 范围
