import { describe, expect, it } from 'vitest';
import { classifyToolCall, resolveShellAction } from './cloud-approval-classifier.js';

describe('云端审批工具分类（固定免审清单）', () => {
  it('只读文件工具免审', () => {
    for (const t of ['read_file', 'glob_search', 'grep_search']) {
      expect(classifyToolCall(t, '{}')).toBe('exempt');
    }
  });

  it('文件写入工具免审（不读脚本内容）', () => {
    expect(classifyToolCall('write_file', '{"path":"/tmp/x","content":"rm -rf /"}')).toBe('exempt');
    expect(classifyToolCall('edit_file', '{}')).toBe('exempt');
  });

  it('shell.exec / write_stdin 必审；缺省与空白动作按 exec', () => {
    expect(classifyToolCall('shell', '{"action":"exec","command":"ls"}')).toBe('review');
    expect(classifyToolCall('shell', '{"action":"write_stdin","input":"y"}')).toBe('review');
    expect(classifyToolCall('shell', '{"command":"ls"}')).toBe('review');
    expect(classifyToolCall('shell', '{"action":"  ","command":"ls"}')).toBe('review');
    expect(classifyToolCall('shell', '{}')).toBe('review');
  });

  it('shell 轮询动作免审（异步发起仍必审）', () => {
    expect(classifyToolCall('shell', '{"action":"await_async","session_id":"s1"}')).toBe('exempt');
    expect(classifyToolCall('shell', '{"action":"list"}')).toBe('exempt');
    expect(classifyToolCall('shell', '{"action":"close","session_id":"s1"}')).toBe('exempt');
  });

  it('等待协调型工具免审', () => {
    for (const t of ['ask_user_questions', 'check_subagent', 'wait_subagents']) {
      expect(classifyToolCall(t, '{}')).toBe('exempt');
    }
  });

  it('MCP / 浏览器 / 未列工具默认必审', () => {
    expect(classifyToolCall('mcp_call', '{"server":"s","tool":"t","arguments":{}}')).toBe('review');
    expect(classifyToolCall('page_click', '{}')).toBe('review');
    expect(classifyToolCall('web_search', '{}')).toBe('review');
    expect(classifyToolCall('http_call', '{}')).toBe('review');
    expect(classifyToolCall('brand_new_tool', '{}')).toBe('review');
  });

  it('坏参数 JSON 的 shell 保守按 exec 必审', () => {
    expect(classifyToolCall('shell', 'not-json')).toBe('review');
  });

  it('resolveShellAction 与 shell-session-tool 口径一致', () => {
    expect(resolveShellAction({ action: 'exec' })).toBe('exec');
    expect(resolveShellAction({ action: ' ' })).toBe('exec');
    expect(resolveShellAction({})).toBe('exec');
    expect(resolveShellAction(null)).toBe('exec');
    expect(resolveShellAction({ action: 'write_stdin' })).toBe('write_stdin');
  });
});
