import { describe, expect, it, vi } from 'vitest';
import { FileChangeDiffUtil, PRIVATE_DIFF_FIELD, SNAPSHOT_LIMIT_BYTES } from './file-change-diff-util.js';
import { DangerAssessor } from './danger-assessor.js';
import { AskUserQuestionsRegistry } from './ask-user-questions-registry.js';
import type { LlmAdapter } from '../llm/chat-request.js';
import { CloudWorkspaceResolver, WORKSPACE_NAME_RULE_TEXT, WORKSPACE_NAME_TOO_LONG_TEXT } from '../safety/cloud-workspace-resolver.js';
import { PathSandbox } from '../safety/path-sandbox.js';
import { BusinessException } from '../../common/business-exception.js';
import { useTmpDir } from '../../testing/tmp-dir.js';
import { join } from 'node:path';

describe('FileChangeDiffUtil', () => {
  it('buildsSnapshotForSmallTextFiles', () => {
    const diff = FileChangeDiffUtil.buildDiff('a.txt', 'old\n', 'new\n');
    expect(diff.diff_mode).toBe('SNAPSHOT');
    expect(diff.before_content).toBe('old\n');
    expect(diff.after_content).toBe('new\n');
  });

  it('degradesBinaryContentToUnsupported', () => {
    const diff = FileChangeDiffUtil.buildDiff('a.bin', 'abc\u0000def', 'xyz');
    expect(diff.diff_mode).toBe('UNSUPPORTED');
    expect(diff.diff_unavailable_reason).toBeTruthy();
  });

  it('storesPatchForLargeTextFiles', () => {
    const largeBefore = 'a\n'.repeat((SNAPSHOT_LIMIT_BYTES / 2) + 1);
    const largeAfter = largeBefore + 'tail\n';
    const diff = FileChangeDiffUtil.buildDiff('large.txt', largeBefore, largeAfter);
    expect(diff.diff_mode).toBe('PATCH');
    expect(String(diff.patch_content)).toContain('--- a/large.txt');
    expect(String(diff.patch_content)).toContain('+++ b/large.txt');
    expect(String(diff.patch_content)).toContain('+tail');
  });

  it('stripsPrivateDiffPayloadFromToolResult', () => {
    const raw = '{"success":true,"file_change":{"path":"a.txt"},"file_change_diff":{"diff_mode":"SNAPSHOT","before_content":"a","after_content":"b"}}';
    const stripped = FileChangeDiffUtil.stripPrivateDiff(raw)!;
    const node = JSON.parse(stripped) as Record<string, unknown>;
    expect(node[PRIVATE_DIFF_FIELD]).toBeUndefined();
    expect((node.file_change as { path: string }).path).toBe('a.txt');
  });

  it('computesLineDeltaForAppendAndReplacement', () => {
    const append = FileChangeDiffUtil.computeLineDelta('a\nb\nc', 'a\nb\nc\nd\ne');
    const replace = FileChangeDiffUtil.computeLineDelta('a\nold\nc', 'a\nnew\nc');
    expect(append.linesAdded).toBe(2);
    expect(append.linesDeleted).toBe(0);
    expect(replace.linesAdded).toBe(1);
    expect(replace.linesDeleted).toBe(1);
    expect(FileChangeDiffUtil.computeLineDelta('hello\n', 'hello')).toEqual({ linesAdded: 0, linesDeleted: 0 });
  });
});

describe('DangerAssessor', () => {
  const llmAdapter = { chat: vi.fn(), stream: vi.fn() } as unknown as LlmAdapter & { chat: ReturnType<typeof vi.fn> };
  const assessor = new DangerAssessor(llmAdapter);
  const modelConfig = { modelId: 'test' };

  function response(verdict: string) {
    return { choices: [{ message: { content: verdict } }] };
  }

  it('returnsSafeWhenClassifierSaysSafe', async () => {
    llmAdapter.chat.mockResolvedValue(response('SAFE'));
    const result = await assessor.assess('{"command":"ls -la"}', modelConfig);
    expect(result.dangerous).toBe(false);
    expect(result.reason).toBeNull();
  });

  it('returnsDangerousWithReasonWhenClassifierFlagsCommand', async () => {
    llmAdapter.chat.mockResolvedValue(response('DANGEROUS: 删除文件'));
    const result = await assessor.assess('{"command":"rm -rf target"}', modelConfig);
    expect(result.dangerous).toBe(true);
    expect(result.reason).toBe('删除文件');
  });

  it('defaultsToDangerousWhenClassifierFails', async () => {
    llmAdapter.chat.mockRejectedValue(new Error('down'));
    const result = await assessor.assess('not json', modelConfig);
    expect(result.dangerous).toBe(true);
    expect(result.reason).toContain('安全评估服务异常');
  });
});

describe('AskUserQuestionsRegistry', () => {
  const questions = [
    { question: '如何处理?', header: '方案', multiSelect: false },
    { question: '是否需要?', header: '范围', multiSelect: true },
  ];
  const metadata = { source: 'test' };

  it('registerKeepsQuestionContentForPendingLookup', () => {
    const registry = new AskUserQuestionsRegistry();
    const requestId = registry.register(7, questions, metadata);
    const pending = registry.getPendingForSession(7);
    expect(pending).toHaveLength(1);
    expect(pending[0].requestId).toBe(requestId);
    expect(pending[0].questions).toEqual(questions);
    expect(pending[0].metadata).toEqual(metadata);
  });

  it('getPendingForSessionIsEmptyWhenNothingRegistered', () => {
    const registry = new AskUserQuestionsRegistry();
    expect(registry.getPendingForSession(7)).toEqual([]);
    expect(registry.getPendingForSession(null)).toEqual([]);
  });
});

describe('CloudWorkspaceResolver', () => {
  it('normalizeAndValidate_acceptsValidSlug', () => {
    expect(CloudWorkspaceResolver.normalizeAndValidate('my-app')).toBe('my-app');
    expect(CloudWorkspaceResolver.normalizeAndValidate('  agent_workbench  ')).toBe('agent_workbench');
  });

  it('normalizeAndValidate_acceptsUnicodeWideCharset', () => {
    // 宽口径（D2）：CJK / 日文假名 / 韩文 / 拉丁带声调 / 全角字母数字均属 \p{L}\p{N}
    expect(CloudWorkspaceResolver.normalizeAndValidate('我的项目')).toBe('我的项目');
    expect(CloudWorkspaceResolver.normalizeAndValidate('项目-2026')).toBe('项目-2026');
    expect(CloudWorkspaceResolver.normalizeAndValidate('项目_01')).toBe('项目_01');
    expect(CloudWorkspaceResolver.normalizeAndValidate('日本語プロジェクト')).toBe('日本語プロジェクト');
    expect(CloudWorkspaceResolver.normalizeAndValidate('한국어')).toBe('한국어');
    expect(CloudWorkspaceResolver.normalizeAndValidate('Ünïcödé')).toBe('Ünïcödé');
    expect(CloudWorkspaceResolver.normalizeAndValidate('Ａb1')).toBe('Ａb1');
    // 字节边界（D3）：32 个 4 字节 CJK 扩展区汉字 = 128 字节，恰在限内
    expect(CloudWorkspaceResolver.normalizeAndValidate('𠮷'.repeat(32))).toBe('𠮷'.repeat(32));
    // 纯中文 42 字 = 126 字节，限内
    expect(CloudWorkspaceResolver.normalizeAndValidate('汉'.repeat(42))).toBe('汉'.repeat(42));
  });

  it('normalizeAndValidate_normalizesNfc', () => {
    // D4：组合序列与预组合字符归一为同一 slug（NFD 粘贴场景；常用汉字无分解形式不受影响）
    expect(CloudWorkspaceResolver.normalizeAndValidate('cafe\u0301')).toBe('café');
    expect(CloudWorkspaceResolver.normalizeAndValidate('café')).toBe('café');
    expect(CloudWorkspaceResolver.normalizeAndValidate('cafe\u0301')).toBe(
      CloudWorkspaceResolver.normalizeAndValidate('café'),
    );
  });

  it('normalizeAndValidate_rejectsInvalidSlug', () => {
    expect(() => CloudWorkspaceResolver.normalizeAndValidate('../etc')).toThrow(BusinessException);
    expect(() => CloudWorkspaceResolver.normalizeAndValidate('a/b')).toThrow(BusinessException);
    expect(() => CloudWorkspaceResolver.normalizeAndValidate('projects')).toThrow(BusinessException);
    expect(() => CloudWorkspaceResolver.normalizeAndValidate('')).toThrow(BusinessException);
    expect(() => CloudWorkspaceResolver.normalizeAndValidate('a'.repeat(65))).toThrow(BusinessException);
  });

  it('normalizeAndValidate_rejectsUnicodeDangerousClasses', () => {
    // 类白名单封闭性：分隔符 / 空白 / 格式字符（零宽、RTL、BOM）/ emoji / 全角标点 / 首字符限制逐类拒绝
    expect(() => CloudWorkspaceResolver.normalizeAndValidate('项目/名')).toThrow(BusinessException);
    expect(() => CloudWorkspaceResolver.normalizeAndValidate('a\\b')).toThrow(BusinessException);
    expect(() => CloudWorkspaceResolver.normalizeAndValidate('项目.')).toThrow(BusinessException);
    expect(() => CloudWorkspaceResolver.normalizeAndValidate('项 目')).toThrow(BusinessException);
    expect(() => CloudWorkspaceResolver.normalizeAndValidate('项\u200B目')).toThrow(BusinessException);
    expect(() => CloudWorkspaceResolver.normalizeAndValidate('项\u202E名')).toThrow(BusinessException);
    // BOM 在首尾会被 trim 收敛（与尾随空格同口径），中间出现必须拒绝
    expect(() => CloudWorkspaceResolver.normalizeAndValidate('项\uFEFF目')).toThrow(BusinessException);
    expect(() => CloudWorkspaceResolver.normalizeAndValidate('项目🎉')).toThrow(BusinessException);
    expect(() => CloudWorkspaceResolver.normalizeAndValidate('项目．')).toThrow(BusinessException);
    expect(() => CloudWorkspaceResolver.normalizeAndValidate('项目＿')).toThrow(BusinessException);
    expect(() => CloudWorkspaceResolver.normalizeAndValidate('-项目')).toThrow(BusinessException);
    expect(() => CloudWorkspaceResolver.normalizeAndValidate('_项目')).toThrow(BusinessException);
    expect(() => CloudWorkspaceResolver.normalizeAndValidate('．项目')).toThrow(BusinessException);
    expect(() => CloudWorkspaceResolver.normalizeAndValidate('\u0000项目')).toThrow(BusinessException);
  });

  it('normalizeAndValidate_rejectsOverLimitsWithDistinctMessages', () => {
    // 双限分列文案（D13）：65 码点命中规则文案；字节超限命中独立文案。
    // 文案用内联字面量断言（非 import 常量）：任一侧单独改文案，另一侧测试同步失败。
    const ruleText = '工作区名称仅允许中文、字母、数字、下划线和连字符，长度 1-64 个字符（按 Unicode 码点计），必须以中文、字母或数字开头';
    const tooLongText = '工作区名称过长：UTF-8 编码不超过 128 字节，请缩短名称';
    expect(WORKSPACE_NAME_RULE_TEXT).toBe(ruleText);
    expect(WORKSPACE_NAME_TOO_LONG_TEXT).toBe(tooLongText);
    try {
      CloudWorkspaceResolver.normalizeAndValidate('a'.repeat(65));
      expect.unreachable('should have thrown');
    } catch (e) {
      expect((e as BusinessException).message).toBe(ruleText);
    }
    try {
      CloudWorkspaceResolver.normalizeAndValidate('𠮷'.repeat(33));
      expect.unreachable('should have thrown');
    } catch (e) {
      expect((e as BusinessException).message).toBe(tooLongText);
    }
    try {
      CloudWorkspaceResolver.normalizeAndValidate('汉'.repeat(43));
      expect.unreachable('should have thrown');
    } catch (e) {
      expect((e as BusinessException).message).toBe(tooLongText);
    }
  });

  it('normalizeAndValidate_rejectsReservedWordsCaseInsensitive', () => {
    for (const word of ['projects', 'PROJECTS', 'Sessions', 'sessions']) {
      try {
        CloudWorkspaceResolver.normalizeAndValidate(word);
        expect.unreachable(`should have thrown for ${word}`);
      } catch (e) {
        expect((e as BusinessException).message).toBe('工作区名称不能使用保留字: ' + word);
      }
    }
  });

  it('normalizeAndValidate_decodeUriComponentProductsStayGuarded', () => {
    // git-url-parser 对 pathname 解码后仍过本校验：percent-encoded 危险序列不得借道放行
    expect(() => CloudWorkspaceResolver.normalizeAndValidate(decodeURIComponent('%E9%A1%B9%E7%9B%AE%2F%E5%90%8D'))).toThrow(BusinessException); // 项目/名
    expect(() => CloudWorkspaceResolver.normalizeAndValidate(decodeURIComponent('%2E%2E'))).toThrow(BusinessException); // ..
    expect(() => CloudWorkspaceResolver.normalizeAndValidate(decodeURIComponent('%E9%A1%B9%00%E7%9B%AE'))).toThrow(BusinessException); // 项 NUL 目
    expect(CloudWorkspaceResolver.normalizeAndValidate(decodeURIComponent('%E4%B8%AD%E6%96%87'))).toBe('中文'); // 中文
  });

  it('resolveProjectWorkspace_staysUnderUserSandbox', async () => {
    const dir = useTmpDir('mao-ws-');
    const sandbox = new PathSandbox(dir);
    const p = CloudWorkspaceResolver.resolveProjectWorkspace(sandbox, 42, 'demo');
    expect(p.replaceAll('\\', '/')).toMatch(/\/42\/projects\/demo$/);
    const pUnicode = CloudWorkspaceResolver.resolveProjectWorkspace(sandbox, 42, '我的项目');
    expect(pUnicode.replaceAll('\\', '/')).toMatch(/\/42\/projects\/我的项目$/);
    expect(() => CloudWorkspaceResolver.assertUnderUserSandbox(sandbox, 42, pUnicode)).not.toThrow();
  });

  it('assertUnderUserSandbox_rejectsEscape', async () => {
    const dir = useTmpDir('mao-ws-');
    const sandbox = new PathSandbox(dir);
    expect(() => CloudWorkspaceResolver.assertUnderUserSandbox(sandbox, 1, join(dir, '2'))).toThrow(BusinessException);
  });
});
