import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ASKPASS, GIT_ASKPASS_ENV, gitAskpassEnv, gitTokenEnvKey } from './git-askpass.js';

describe('git-askpass', () => {
  it.skipIf(process.platform === 'win32')('askpass 脚本语法合法，用户名回 oauth2、密码按域名从 GIT_TOKEN_* 取值', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mao-askpass-'));
    const script = join(dir, 'git-askpass.sh');
    writeFileSync(script, ASKPASS);
    chmodSync(script, 0o700);
    const syntax = spawnSync('bash', ['-n', script]);
    expect(syntax.status).toBe(0);

    const username = spawnSync('bash', [script, "Username for 'https://git.example.com':"], { encoding: 'utf8' });
    expect(username.stdout.trim()).toBe('oauth2');

    // 带 userinfo / 端口 / 路径的 URL 也能解析到同域名；不依赖外部 grep/sed/tr
    const password = spawnSync('bash', [script, "Password for 'https://oauth2@git.example.com:443/a/b.git':"], {
      encoding: 'utf8',
      env: { ...process.env, GIT_TOKEN_git_example_com: 'secret-token' },
    });
    expect(password.stdout.trim()).toBe('secret-token');

    const unknown = spawnSync('bash', [script, "Password for 'https://unknown.example.com':"], { encoding: 'utf8' });
    expect(unknown.stdout.trim()).toBe('');
  });

  it('非交互 env 全为非空字符串（LOCAL 环境包会丢弃空值键）', () => {
    const env = gitAskpassEnv();
    expect(env).toEqual(GIT_ASKPASS_ENV);
    expect(env).not.toBe(GIT_ASKPASS_ENV);
    for (const [key, value] of Object.entries(env)) {
      expect(key).toBeTruthy();
      expect(typeof value).toBe('string');
      expect(value.length).toBeGreaterThan(0);
    }
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.GCM_INTERACTIVE).toBe('never');
    expect(env.GIT_CONFIG_PARAMETERS).toBe("'credential.helper'=''");
  });

  it('注入后 git 不再调用本机 credential.helper，直接回落 askpass（Windows GCM 回归）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mao-askpass-'));
    const init = spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' });
    expect(init.status).toBe(0);

    const marker = join(dir, 'helper-called');
    const helper = join(dir, 'helper.sh');
    writeFileSync(helper, `#!/bin/sh\ntouch "${marker}"\nexit 0\n`);
    chmodSync(helper, 0o700);
    const config = spawnSync('git', ['config', '--local', 'credential.helper', helper], { cwd: dir, encoding: 'utf8' });
    expect(config.status).toBe(0);

    const script = join(dir, 'git-askpass.sh');
    writeFileSync(script, ASKPASS);
    chmodSync(script, 0o700);

    const fill = spawnSync('git', ['credential', 'fill'], {
      cwd: dir,
      encoding: 'utf8',
      input: 'protocol=https\nhost=git.example.com\n\n',
      env: {
        ...process.env,
        ...gitAskpassEnv(),
        GIT_ASKPASS: script,
        GIT_TOKEN_git_example_com: 'secret-token',
      },
    });
    expect(fill.status).toBe(0);
    expect(fill.stdout).toContain('username=oauth2');
    expect(fill.stdout).toContain('password=secret-token');
    expect(existsSync(marker)).toBe(false);
  });

  it('域名映射到 GIT_TOKEN_* 变量名', () => {
    expect(gitTokenEnvKey('git.example.com')).toBe('GIT_TOKEN_git_example_com');
    expect(gitTokenEnvKey('a-b.c')).toBe('GIT_TOKEN_a_b_c');
  });
});
