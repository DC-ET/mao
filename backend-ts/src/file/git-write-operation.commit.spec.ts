import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { useTmpDir } from '../testing/tmp-dir.js';
import { PathSandbox } from '../harness/safety/path-sandbox.js';
import type { RuntimeDataResolver } from '../harness/runtime/runtime-data-resolver.js';
import type { ActivityService } from '../session/activity.service.js';
import { GitCommitMessageService, MAX_DIFF_BYTES } from './git-commit-message.service.js';
import { GitWriteOperationService } from './git-write-operation.service.js';
import { WorkspaceGitService } from './workspace-git.service.js';
import { gitAvailable, newService, run, session, setupChangedRepo } from '../testing/git-fixture.js';

vi.setConfig({ testTimeout: 20_000 });

const describeGit = gitAvailable() ? describe : describe.skip;

describeGit('GitWriteOperationService commit', () => {
  it('commitInputFiltersSensitiveAndBinaryAndFairlyTruncates', async () => {
    const dir = useTmpDir('mao-gwrite-');
    const repo = join(dir, 'repo');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');
    writeFileSync(join(repo, 'a.txt'), 'a'.repeat(150_000));
    writeFileSync(join(repo, 'b.txt'), 'b'.repeat(150_000));
    writeFileSync(join(repo, '.env'), 'SECRET=value');
    writeFileSync(join(repo, 'image.bin'), Buffer.from([0, 1, 2]));

    const workspace = new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox')));
    const service = new GitWriteOperationService(
      workspace,
      { generate: vi.fn() } as unknown as GitCommitMessageService,
      { resolveForSession: vi.fn(async () => ({})), resolveForAgent: vi.fn(async () => ({})) },
      {} as RuntimeDataResolver,
      { record: vi.fn() } as unknown as ActivityService,
    );
    const input = await service.buildCommitInput(repo, await workspace.changedFiles(repo));
    expect(input.files).toHaveLength(4);
    expect(input.diffBytes).toBeLessThanOrEqual(MAX_DIFF_BYTES);
    expect(input.truncated).toBe(true);
    expect(input.files.find((f) => f.path === 'a.txt')?.diff).toBeTruthy();
    expect(input.files.find((f) => f.path === 'b.txt')?.diff).toBeTruthy();
    expect(input.files.find((f) => f.path === '.env')?.diff).toBeUndefined();
    expect(input.files.find((f) => f.path === 'image.bin')?.diff).toBeUndefined();
  });

  it('renamedSensitivePathNeverIncludesDiff', async () => {
    const dir = useTmpDir('mao-grename-');
    const repo = join(dir, 'renamed');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, '.env'), 'SECRET=never-upload\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');
    run(repo, 'git', 'mv', '.env', 'config.txt');

    const workspace = new WorkspaceGitService(new PathSandbox(join(dir, 'rename-sandbox')));
    const service = new GitWriteOperationService(
      workspace,
      { generate: vi.fn() } as unknown as GitCommitMessageService,
      { resolveForSession: vi.fn(async () => ({})), resolveForAgent: vi.fn(async () => ({})) },
      {} as RuntimeDataResolver,
      { record: vi.fn() } as unknown as ActivityService,
    );
    const input = await service.buildCommitInput(repo, await workspace.changedFiles(repo));
    const renamed = input.files[0];
    expect(renamed.path).toBe('config.txt');
    expect(renamed.sensitive).toBe(true);
    expect(renamed.diff).toBeUndefined();
  });
  it('commits local changes and records local activity', async () => {
    const dir = useTmpDir('mao-gcommit-');
    const repo = join(dir, 'repo');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');
    writeFileSync(join(repo, 'base.txt'), 'changed\n');
    const activity = { record: vi.fn() };
    const workspace = new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox')));
    const service = new GitWriteOperationService(
      workspace,
      { generate: vi.fn(async () => ({ message: 'update base', title: 'update' })) } as unknown as GitCommitMessageService,
      { resolveForSession: vi.fn(async () => ({})), resolveForAgent: vi.fn(async () => ({})) },
      {} as RuntimeDataResolver,
      activity as unknown as ActivityService,
    );
    const result = await service.commit(session(repo), null);
    expect(result.success).toBe(true);
    expect(result.commitTitle).toBe('update');
    await service.recordLocalActivity(session(repo), {
      operation: 'commit', success: true, repoPath: repo, branch: 'main', commitHash: 'abc', commitTitle: 't',
    });
    expect(activity.record).toHaveBeenCalled();
    await expect(service.recordLocalActivity(session(repo), { operation: 'noop', success: true })).rejects.toThrow();
  });

  // ===== 两步提交（中央 Tab）：传入消息直接提交 + 只生成不提交 =====


  it('commitsWithProvidedMessageSkippingGeneration', async () => {
    const dir = useTmpDir('mao-gcommitmsg-');
    const repo = await setupChangedRepo(dir);
    const generate = vi.fn(async () => ({ message: 'feat: llm\n\n- llm body', title: 'feat: llm' }));
    const workspace = new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox')));
    const service = new GitWriteOperationService(
      workspace,
      { generate } as unknown as GitCommitMessageService,
      { resolveForSession: vi.fn(async () => ({})), resolveForAgent: vi.fn(async () => ({})) },
      {} as RuntimeDataResolver,
      { record: vi.fn() } as unknown as ActivityService,
    );

    // 用户自由格式的消息（非 Conventional Commits、多段正文）原样落库，不走 LLM
    const message = 'wip 随手一改\n\n第二段：补充说明';
    const result = await service.commit(session(repo), null, message);
    expect(result.success).toBe(true);
    expect(result.commitTitle).toBe('wip 随手一改');
    expect(generate).not.toHaveBeenCalled();
    // 单个 -m 传入：git 不会用空行拼接改写原文
    expect(run(repo, 'git', 'log', '-1', '--pretty=%B').trim()).toBe(message);
  });

  it('rejectsBlankProvidedCommitMessage', async () => {
    const dir = useTmpDir('mao-gcommitblank-');
    const repo = await setupChangedRepo(dir);
    const headBefore = run(repo, 'git', 'rev-parse', 'HEAD').trim();
    const service = new GitWriteOperationService(
      new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox'))),
      { generate: vi.fn() } as unknown as GitCommitMessageService,
      { resolveForSession: vi.fn(async () => ({})), resolveForAgent: vi.fn(async () => ({})) },
      {} as RuntimeDataResolver,
      { record: vi.fn() } as unknown as ActivityService,
    );

    await expect(service.commit(session(repo), null, '   ')).rejects.toThrow('提交信息不能为空');
    // 校验不过不产生提交
    expect(run(repo, 'git', 'rev-parse', 'HEAD').trim()).toBe(headBefore);
  });

  it('generateCommitMessageGeneratesWithoutCommitting', async () => {
    const dir = useTmpDir('mao-ggen-');
    const repo = await setupChangedRepo(dir);
    const headBefore = run(repo, 'git', 'rev-parse', 'HEAD').trim();
    const generate = vi.fn(async () => ({ message: 'docs: 改文档\n\n- 更新 base.txt', title: 'docs: 改文档' }));
    const workspace = new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox')));
    const service = new GitWriteOperationService(
      workspace,
      { generate } as unknown as GitCommitMessageService,
      { resolveForSession: vi.fn(async () => ({})), resolveForAgent: vi.fn(async () => ({})) },
      {} as RuntimeDataResolver,
      { record: vi.fn() } as unknown as ActivityService,
    );

    const generated = await service.generateCommitMessage(session(repo), null);
    expect(generated.title).toBe('docs: 改文档');
    expect(generated.message).toBe('docs: 改文档\n\n- 更新 base.txt');
    expect(generate).toHaveBeenCalled();
    // 不落提交、变更仍在（等用户在输入框确认后再提交）
    expect(run(repo, 'git', 'rev-parse', 'HEAD').trim()).toBe(headBefore);
    expect((await workspace.changedFiles(repo)).size).toBe(1);
  });

  it('generateCommitMessageWithoutChangesFails', async () => {
    const dir = useTmpDir('mao-ggenempty-');
    const repo = join(dir, 'repo');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');
    const service = new GitWriteOperationService(
      new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox'))),
      { generate: vi.fn() } as unknown as GitCommitMessageService,
      { resolveForSession: vi.fn(async () => ({})), resolveForAgent: vi.fn(async () => ({})) },
      {} as RuntimeDataResolver,
      { record: vi.fn() } as unknown as ActivityService,
    );

    await expect(service.generateCommitMessage(session(repo), null)).rejects.toThrow('没有待提交的变更');
  });
});
