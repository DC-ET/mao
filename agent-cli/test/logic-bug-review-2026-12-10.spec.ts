import { describe, expect, it } from 'vitest';
import { parseRawArgs } from '../src/args';
import { checkToolDeny, matchDenyList } from '../src/local/deny-list';

describe('2026-12-10 全仓逻辑 BUG 审查锚点（agent-cli）', () => {
  it('BUG-4 macOS 绝对路径 ~/.ssh 等价目录必须被默认拒绝清单拦截', () => {
    expect(checkToolDeny({
      path: '/Users/alice/.ssh/id_rsa',
      content: 'ssh-rsa AAA',
    })?.id).toBe('ssh-write');

    expect(matchDenyList('cat /Users/alice/.ssh/id_rsa')?.id).toBe('ssh-write');
  });

  it('BUG-4b Windows 盘符形态的 .ssh 路径也被拦截', () => {
    expect(matchDenyList('type C:\\Users\\alice\\.ssh\\id_rsa')?.id).toBe('ssh-write');
    expect(checkToolDeny({ path: '/c/Users/alice/.ssh/id_rsa' })?.id).toBe('ssh-write');
  });

  it('BUG-5 未知长选项不能被 value 型选项当成值吞掉', () => {
    expect(() => parseRawArgs(['--agent', '--bogus', 'chat'])).toThrow(/缺少值|未知选项/);
  });

  it('BUG-5b 负数与单独 - 仍是合法值，不受 flag 识别收紧影响', () => {
    expect(parseRawArgs(['--agent', '-', 'chat']).flags.agent).toBe('-');
    expect(parseRawArgs(['chat', '--max-duration', '-1']).flags['max-duration']).toBe('-1');
  });

  it('对照组：~ 与 /home 下的 .ssh 路径仍被拦截', () => {
    expect(checkToolDeny({ path: '~/.ssh/authorized_keys' })?.id).toBe('ssh-write');
    expect(checkToolDeny({ path: '/home/alice/.ssh/id_rsa' })?.id).toBe('ssh-write');
  });

  it('对照组：已知选项缺值时仍会报错', () => {
    expect(() => parseRawArgs(['--agent', '--model', 'x'])).toThrow(/缺少值/);
  });
});
