import { describe, expect, it } from 'vitest';
import { BusinessException } from '../../common/business-exception.js';
import { TitleGenerator } from './title-generator.js';
import { SessionGroupKey } from './session-group-key.js';
import { GitUrlParser } from './git-url-parser.js';
import { GitCloneErrorFormatter } from './git-clone-error-formatter.js';
import { ToolResultSummarizer } from './tool-result-summarizer.js';
import { fromString } from '../permission-level.js';
import type { Session } from '../types.js';

describe('TitleGenerator', () => {
  it('generateReturnsNullForBlankMessages', () => {
    expect(TitleGenerator.generate(null)).toBeNull();
    expect(TitleGenerator.generate('   ')).toBeNull();
  });

  it('generateTrimsAndTruncatesLongMessages', () => {
    expect(TitleGenerator.generate('  hello world  ')).toBe('hello world');
    const title = TitleGenerator.generate('a'.repeat(60));
    expect(title).toHaveLength(53);
    expect(title!.endsWith('...')).toBe(true);
  });

  it('preprocessConvertsSoleSkillMarkerToSlashCommand', () => {
    expect(TitleGenerator.preprocessForTitle('  ${java}$  ', new Map())).toBe('/java');
  });

  it('preprocessStripsMixedSkillMarkersAndExpandsCommands', () => {
    const result = TitleGenerator.preprocessForTitle('请 ${review}$ #{fix}# 然后总结', { fix: '修复编译错误' });
    expect(result).toBe('请  修复编译错误 然后总结');
  });

  it('preprocessKeepsUnknownCommandMarker', () => {
    expect(TitleGenerator.preprocessForTitle('执行 #{missing}#', { known: 'value' })).toBe('执行 #{missing}#');
  });

  it('preprocessDropsReplyQuotesAndOnlyTheQuoteFence', () => {
    const quoted = [
      '> 引用的回复',
      '>',
      '> 第二行',
      '',
      '@{src/a.py}@ 第 3-4 行：',
      '```python',
      'print(1)',
      '```',
      '请解释这段',
      '```',
      '用户自己的代码',
      '```',
    ].join('\n');
    expect(TitleGenerator.preprocessForTitle(quoted, new Map())).toBe('请解释这段\n```\n用户自己的代码\n```');
  });

  it('preprocessDropsOverlongRangeLineWithoutTouchingLaterText', () => {
    const text = '@{src/a.py}@ 第 1-400 行（片段过长未内联，请按行号读取）\n请按行号看';
    expect(TitleGenerator.preprocessForTitle(text, new Map())).toBe('请按行号看');
  });

  it('preprocessKeepsTextAfterUnclosedQuoteFence', () => {
    // 畸形引用：行号行后面跟开围栏但没有合围栏。只丢行号行本身，
    // 吞掉后面全部会让用户的真实问题从标题素材里消失，标题停在占位标题。
    const text = '@{src/a.py}@ 第 1-3 行：\n```python\nprint(1)\n请解释这段';
    expect(TitleGenerator.preprocessForTitle(text, new Map())).toBe('```python\nprint(1)\n请解释这段');
  });

  it('preprocessKeepsQuestionAfterUserOwnBareRangeLine', () => {
    // 用户自己写了「第 3 行：」后接未闭合代码块：同样不能把问题吞掉
    const text = '第 3 行：\n```js\nlet x = 1\n这个接口为什么慢';
    expect(TitleGenerator.preprocessForTitle(text, new Map())).toBe('```js\nlet x = 1\n这个接口为什么慢');
  });
});

describe('PermissionLevel', () => {
  it('fromStringDefaultsInvalidValuesToReadOnly', () => {
    expect(fromString('FULL')).toBe('FULL');
    expect(fromString(null)).toBe('READ_ONLY');
    expect(fromString('bad')).toBe('READ_ONLY');
  });
});

describe('SessionGroupKey', () => {
  it('of_matchesDesktopCloudGroupKey', () => {
    expect(SessionGroupKey.of('LOCAL', null)).toBe('LOCAL:未设置');
    expect(SessionGroupKey.of('LOCAL', '')).toBe('LOCAL:未设置');
    expect(SessionGroupKey.of('LOCAL', '/home/u/proj')).toBe('LOCAL:/home/u/proj');
    expect(SessionGroupKey.of('CLOUD', null)).toBe('CLOUD:临时工作区');
    expect(SessionGroupKey.of('CLOUD', '/opt/mao/data/1/42')).toBe('CLOUD:临时工作区');
    expect(SessionGroupKey.of('CLOUD', '/opt/mao/data/1/projects/demo')).toBe('CLOUD:/opt/mao/data/1/projects/demo');
  });

  it('formatLabel_extractsProjectSlugAndBasename', () => {
    expect(SessionGroupKey.formatLabel('CLOUD:临时工作区')).toBe('临时工作区');
    expect(SessionGroupKey.formatLabel('CLOUD:/opt/mao/data/1/projects/demo')).toBe('demo');
    expect(SessionGroupKey.formatLabel('LOCAL:/home/u/proj')).toBe('proj');
    expect(SessionGroupKey.formatLabel('LOCAL:未设置')).toBe('未设置');
  });

  it('applyFilter_localAndCloud', () => {
    expect(() => SessionGroupKey.applyFilter('LOCAL:/ws')).not.toThrow();
    expect(() => SessionGroupKey.applyFilter('LOCAL:未设置')).not.toThrow();
    expect(() => SessionGroupKey.applyFilter('CLOUD:临时工作区')).not.toThrow();
    expect(() => SessionGroupKey.applyFilter('CLOUD:/opt/mao/data/1/projects/demo')).not.toThrow();
    expect(() => SessionGroupKey.applyFilter('OTHER:x')).toThrow();
    expect(() => SessionGroupKey.applyFilter('')).toThrow();
  });

  it('compareSessions_activeFirst', () => {
    const running: Session = { id: 1, userId: 1, phase: 'RUNNING' };
    const idle: Session = { id: 2, userId: 1, phase: 'IDLE' };
    expect(SessionGroupKey.compareSessions(running, idle)).toBeLessThan(0);
  });

  it('compareSessions_sameUpdatedAt_newerIdFirst', () => {
    const older: Session = { id: 10, userId: 1, phase: 'IDLE', updatedAt: '2026-07-20T14:11:23' };
    const newer: Session = { id: 90, userId: 1, phase: 'IDLE', updatedAt: '2026-07-20T14:11:23' };
    expect(SessionGroupKey.compareSessions(newer, older)).toBeLessThan(0);
    expect(SessionGroupKey.compareSessions(older, newer)).toBeGreaterThan(0);
  });

  it('compareSessions_archivedIgnoresPhase', () => {
    const failedNewest: Session = { id: 1, userId: 1, status: 'ARCHIVED', phase: 'FAILED', updatedAt: '2026-08-09T10:00' };
    const completed: Session = { id: 2, userId: 1, status: 'ARCHIVED', phase: 'COMPLETED', updatedAt: '2026-08-07T10:00' };
    const runningMid: Session = { id: 3, userId: 1, status: 'ARCHIVED', phase: 'RUNNING', updatedAt: '2026-08-08T10:00' };
    const list = [completed, runningMid, failedNewest].sort(SessionGroupKey.compareSessions);
    expect(list.map((s) => s.id)).toEqual([1, 3, 2]);
  });

  it('compareSessions_archivedVsActiveUsesActivePhaseRule', () => {
    const active: Session = { id: 1, userId: 1, status: 'ACTIVE', phase: 'RUNNING', updatedAt: '2026-08-08T10:00' };
    const archived: Session = { id: 2, userId: 1, status: 'ARCHIVED', phase: 'COMPLETED', updatedAt: '2026-08-09T10:00' };
    expect(SessionGroupKey.compareSessions(active, archived)).toBeLessThan(0);
  });
});

describe('GitUrlParser', () => {
  it('validateAcceptsHttpsRepositoryUrls', () => {
    GitUrlParser.validate(' https://github.com/org/repo.git ');
    GitUrlParser.validate('https://git.example.com/group/subgroup/repo');
  });

  it('validateRejectsBlankSshHttpAndUnknownProtocols', () => {
    expect(() => GitUrlParser.validate(null)).toThrow(BusinessException);
    expect(() => GitUrlParser.validate('git@github.com:org/repo.git')).toThrow(BusinessException);
    expect(() => GitUrlParser.validate('http://github.com/org/repo.git')).toThrow(BusinessException);
    expect(() => GitUrlParser.validate('ftp://github.com/org/repo.git')).toThrow(BusinessException);
    expect(() => GitUrlParser.validate('https://github.com')).toThrow(BusinessException);
  });

  it('extractSlugNormalizesRepositoryName', () => {
    expect(GitUrlParser.extractSlug('https://github.com/org/my-repo.git')).toBe('my-repo');
    expect(GitUrlParser.extractSlug('https://github.com/org/agent_workbench')).toBe('agent_workbench');
  });

  it('extractSlugDecodesPercentEncodedChineseRepositoryName', () => {
    // D12：自建 GitLab 中文仓库名在 URL 里是 percent-encoded，pathname 解码后过同一校验
    expect(GitUrlParser.extractSlug('https://git.example.com/a/%E4%B8%AD%E6%96%87.git')).toBe('中文');
  });

  it('extractSlugRejectsMalformedPercentSequences', () => {
    // decodeURIComponent 对坏序列抛 URIError → 统一按格式错误拒绝（截断/非法 hex/超界码点）
    for (const bad of ['%E4%B8', '%ZZ', '%F4%90%80%80']) {
      expect(() => GitUrlParser.extractSlug(`https://git.example.com/a/${bad}.git`)).toThrow(BusinessException);
    }
  });

  it('extractSlugDecodesEncodedSlashIntoPathSegments', () => {
    // %2F 解码成 /：成为真实路径段（b/c），末段 c 作为仓库名放行（最终仍过封闭字符集校验，
    // 路径穿越由 / 分段天然拆解——与真实多级路径同语义，非绕过面）
    expect(GitUrlParser.extractSlug('https://git.example.com/a/b%2Fc.git')).toBe('c');
    // 末段本身非法时仍被拒绝
    expect(() => GitUrlParser.extractSlug('https://git.example.com/a/c%2F..git')).toThrow(BusinessException);
  });

  it('extractSlugRejectsInvalidWorkspaceNames', () => {
    expect(() => GitUrlParser.extractSlug('https://github.com/org/projects.git')).toThrow(BusinessException);
  });

  it('extractHostReturnsUriHost', () => {
    expect(GitUrlParser.extractHost('https://git.example.com/org/repo.git')).toBe('git.example.com');
  });
});

describe('GitCloneErrorFormatter', () => {
  it('repositoryNotFound', () => {
    const raw = "Git clone failed: Cloning into '/opt/mao/data/workspace/2/projects/sms-unify'... remote: Repository not found. fatal: repository 'https://github.com/DC-ET/sms-unify.git/' not found";
    const message = GitCloneErrorFormatter.toUserMessage(raw);
    expect(message).toContain('仓库不存在或无权访问');
    expect(message).toContain('Git 凭证');
  });

  it('authenticationFailed', () => {
    expect(GitCloneErrorFormatter.toUserMessage("fatal: Authentication failed for 'https://github.com/user/repo.git/'")).toContain('认证失败');
  });

  it('timeout', () => {
    expect(GitCloneErrorFormatter.toUserMessage('Git clone timeout (>120s)')).toBe('克隆仓库超时，请检查网络连接或稍后重试');
  });

  it('branchNotFound', () => {
    expect(GitCloneErrorFormatter.toUserMessage('fatal: Remote branch nonexistent not found in upstream origin')).toContain('分支不存在');
  });
});

describe('ToolResultSummarizer', () => {
  it('summarizesShellResultsByActionAndExitState', () => {
    expect(ToolResultSummarizer.summarize('shell', '{"action":"write_stdin","input":"hello world"}', '{}')).toBe('写入 stdin: hello world');
    expect(ToolResultSummarizer.summarize('shell', '{"command":"mvn test"}', '{"exit_code":1,"output":"boom"}')).toBe('执行 mvn test (exit 1)');
    expect(ToolResultSummarizer.summarize('shell', '{"command":"printf"}', '{"exit_code":0,"output":"a\\nb"}')).toBe('执行 printf (2 行输出)');
    expect(ToolResultSummarizer.summarize('shell', '{"command":"sleep 1"}', '{"async":true}')).toBe('执行 sleep 1 (后台)');
  });

  it('summarizesFileTools', () => {
    expect(ToolResultSummarizer.summarize('read_file', '{"file_path":"src/App.vue"}', '{"total_lines":42}')).toBe('读取 src/App.vue (42 行)');
    expect(ToolResultSummarizer.summarize('write_file', '{"path":"docs/a.md"}', '{"bytes_written":2048}')).toBe('写入 docs/a.md (2KB)');
    expect(ToolResultSummarizer.summarize('edit_file', '{"path":"src/main.java"}', '{"replacements":3,"file_change":{"lines_added":6,"lines_deleted":3}}')).toBe('编辑 src/main.java (+6行 -3行)');
  });

  it('summarizesReadFileWithRange', () => {
    expect(ToolResultSummarizer.summarize('read_file', '{"path":"chat/QuestionPanel.vue","offset":350,"limit":50}', '{"total_lines":615}')).toBe('读取 chat/QuestionPanel.vue (350~400行)');
    expect(ToolResultSummarizer.summarize('read_file', '{"path":"src/App.vue","offset":100}', '{"total_lines":200}')).toBe('读取 src/App.vue (100~200行)');
    expect(ToolResultSummarizer.summarize('read_file', '{"path":"src/App.vue","limit":50}', '{"total_lines":615}')).toBe('读取 src/App.vue (0~50行)');
    expect(ToolResultSummarizer.summarize('read_file', '{"path":"src/App.vue"}', '{"total_lines":42}')).toBe('读取 src/App.vue (42 行)');
  });

  it('summarizesSearchAndTaskTools', () => {
    expect(ToolResultSummarizer.summarize('glob_search', '{}', '{"files":["a","b"],"truncated":true}')).toBe('搜索文件 (2 个文件, 已截断)');
    expect(ToolResultSummarizer.summarize('grep_search', '{}', '{"total_matches":5,"truncated":false}')).toBe('搜索内容 (5 处匹配)');
    expect(ToolResultSummarizer.summarize('task_create', '{}', '{"message":"已创建任务"}')).toBe('已创建任务');
    expect(ToolResultSummarizer.summarize('task_update', '{}', '{"todos":[{},{}]}')).toBe('更新任务 (2 项)');
    expect(ToolResultSummarizer.summarize('task_list', '{}', '{"progress":"1/3"}')).toBe('任务列表: 1/3');
    expect(ToolResultSummarizer.summarize('task_delete', '{}', '{"message":"已删除"}')).toBe('已删除');
  });

  // 回归：五个文件/搜索类工具曾无 error 分支，失败态在摘要里显示成成功——
  // 「读取 missing.ts」「搜索内容 (0 处匹配)」让用户无法从轨迹区分成败，
  // 「0 处匹配」更会被误读成「确实搜过了」，而真实原因是正则非法导致搜索从未执行。
  it('surfacesFailuresForFileAndSearchTools', () => {
    expect(ToolResultSummarizer.summarize('read_file', '{"path":"src/missing.ts"}', '{"content":"错误：文件不存在","error":"错误：文件不存在","total_lines":0}'))
      .toBe('读取 src/missing.ts (失败: 错误：文件不存在)');
    // 带 offset/limit 的读取失败也不能退回区间文案
    expect(ToolResultSummarizer.summarize('read_file', '{"path":"src/a.ts","offset":0,"limit":10}', '{"error":"权限不足","total_lines":0}'))
      .toBe('读取 src/a.ts (失败: 权限不足)');
    expect(ToolResultSummarizer.summarize('edit_file', '{"path":"src/a.ts"}', '{"success":false,"replacements":0,"error":"old_string 在文件中出现 2 次","occurrences":2}'))
      .toBe('编辑 src/a.ts (失败: old_string 在文件中出现 2 次)');
    expect(ToolResultSummarizer.summarize('write_file', '{"path":"etc/passwd"}', '{"success":false,"bytes_written":0,"error":"EACCES: permission denied"}'))
      .toBe('写入 etc/passwd (失败: EACCES: permission denied)');
    expect(ToolResultSummarizer.summarize('glob_search', '{}', '{"files":[],"error":"Search path does not exist"}'))
      .toBe('搜索文件 (失败: Search path does not exist)');
    expect(ToolResultSummarizer.summarize('grep_search', '{}', '{"matches":[],"error":"ripgrep 搜索失败（exit 2）"}'))
      .toBe('搜索内容 (失败: ripgrep 搜索失败（exit 2）)');
  });

  // 成功形状不得被误加失败后缀（error 键缺失即成功）
  it('doesNotMarkSuccessfulFileToolResultsAsFailed', () => {
    expect(ToolResultSummarizer.summarize('read_file', '{"path":"a.ts"}', '{"content":"x","total_lines":1}'))
      .toBe('读取 a.ts (1 行)');
    expect(ToolResultSummarizer.summarize('grep_search', '{}', '{"total_matches":0}'))
      .toBe('搜索内容 (0 处匹配)');
  });

  it('truncatesLongErrorMessagesInTheSummary', () => {
    const long = 'x'.repeat(80);
    expect(ToolResultSummarizer.summarize('read_file', '{"path":"a.ts"}', `{"error":"${long}"}`))
      .toBe(`读取 a.ts (失败: ${'x'.repeat(40)}...)`);
  });

  it('summarizesPageTools', () => {
    expect(ToolResultSummarizer.summarize('page_inspect', '{}', '{"success":true,"result":{"elements":[{},{}]}}')).toBe('查看页面元素 (2 个元素)');
    expect(ToolResultSummarizer.summarize('page_observe', '{}', '{"success":true,"result":{"elementCount":7}}')).toBe('观察页面变化 (7 个元素)');
    expect(ToolResultSummarizer.summarize('page_click', '{}', '{"success":true,"result":{"success":true}}')).toBe('点击页面元素 (成功)');
    expect(ToolResultSummarizer.summarize('page_fill', '{}', '{"success":false,"error":{"message":"目标元素不可填写"}}')).toBe('填写页面输入框 (失败: 目标元素不可填写)');
    expect(ToolResultSummarizer.summarize('page_screenshot', '{}', '{"success":true,"result":{"masked":true}}')).toBe('截取页面截图，已遮罩');
    expect(ToolResultSummarizer.summarize('page_actions', '{}', '{"success":false,"result":{"steps":[{},{}],"stoppedAt":1}}')).toBe('执行批量页面操作 (2 步，中断于第 2 步)');
  });

  it('summarizesScheduledTaskTools', () => {
    expect(ToolResultSummarizer.summarize('create_scheduled_task', '{"name":"新股申购检查"}', '{"message":"定时任务 \'新股申购检查\' 已创建，下次执行时间: 2026-07-28T09:00:00"}')).toBe("定时任务 '新股申购检查' 已创建，下次执行时间: 2026-07-28T09:00:00");
    expect(ToolResultSummarizer.summarize('update_scheduled_task', '{}', '{"name":"新股申购检查","status":"PAUSED","message":"定时任务已更新"}')).toBe('定时任务已更新');
    expect(ToolResultSummarizer.summarize('delete_scheduled_task', '{}', '{"message":"定时任务 \'新股申购检查\' 已删除"}')).toBe("定时任务 '新股申购检查' 已删除");
    expect(ToolResultSummarizer.summarize('list_scheduled_tasks', '{}', '{"tasks":[{},{}],"total":2,"message":"共 2 个定时任务"}')).toBe('共 2 个定时任务');
  });

  it('summarizesQuestionAndWebTools', () => {
    expect(ToolResultSummarizer.summarize('ask_user_questions', '{}', '{"answers":[{},{}]}')).toBe('向用户提问 (2 个问题已回答)');
    // 仅「等待超时」（registry 打 timed_out 标记）与「会话取消」（failAllForSession 打 cancelled
    // 标记）归入超时/取消；参数非法/通道不支持等即时失败按 (错误) 口径（2026-11-07 BUG-6 修复）
    expect(ToolResultSummarizer.summarize('ask_user_questions', '{}', '{"error":"User did not respond within timeout","timed_out":true}')).toBe('向用户提问 (超时或取消)');
    expect(ToolResultSummarizer.summarize('ask_user_questions', '{}', '{"error":"Session cancelled","cancelled":true}')).toBe('向用户提问 (超时或取消)');
    expect(ToolResultSummarizer.summarize('ask_user_questions', '{}', '{"error":"questions 不能为空，请提供至少 1 个问题"}')).toBe('向用户提问 (错误)');
    expect(ToolResultSummarizer.summarize('spawn_subagent', '{"agent_type":"explorer"}', '{"success":true,"task_id":193,"status":"RUNNING"}')).toBe('启动后台子代理 (explorer) #193 (运行中)');
    expect(ToolResultSummarizer.summarize('spawn_subagent', '{"agent_type":"explorer","title":"梳理登录鉴权链路"}', '{"success":true,"task_id":193,"status":"RUNNING"}')).toBe('启动后台子代理「梳理登录鉴权链路」 (explorer) #193 (运行中)');
    expect(ToolResultSummarizer.summarize('spawn_subagent', '{"agent_type":"explorer","title":""}', '{"success":true,"task_id":193,"status":"RUNNING"}')).toBe('启动后台子代理 (explorer) #193 (运行中)');
    expect(ToolResultSummarizer.summarize('spawn_subagent', '{"agent_type":"explorer","title":"  "}', '{"success":true,"task_id":193,"status":"RUNNING"}')).toBe('启动后台子代理 (explorer) #193 (运行中)');
    expect(ToolResultSummarizer.summarize('spawn_subagent', '{"agent_type":"explorer","title":"  梳理登录\\n链路  "}', '{"success":true,"task_id":193,"status":"RUNNING"}')).toBe('启动后台子代理「梳理登录 链路」 (explorer) #193 (运行中)');
    expect(ToolResultSummarizer.summarize('subagent_followup', '{}', '{"success":true,"task_id":194,"corrected":true,"status":"RUNNING"}')).toBe('追问后台子代理 #194 (纠偏运行中)');
    expect(ToolResultSummarizer.summarize('check_subagent', '{}', '{"background_subagents":[{},{}]}')).toBe('后台子代理进度 (2 个任务)');
    expect(ToolResultSummarizer.summarize('check_subagent', '{"task_id":193}', '{"status":"COMPLETED"}')).toBe('后台子代理 #193: COMPLETED');
    expect(ToolResultSummarizer.summarize('cancel_subagent', '{"task_id":193}', '{"success":true}')).toBe('取消后台子代理 #193 (已取消)');
    expect(ToolResultSummarizer.summarize('wait_subagents', '{}', '{"completed":3,"results":[]}')).toBe('后台子代理已完成 (3 个结果)');
    expect(ToolResultSummarizer.summarize('web_search', '{"query":"OpenAI Codex testing"}', '{"total_results":8}')).toBe('搜索 OpenAI Codex testing (8 条结果)');
    expect(ToolResultSummarizer.summarize('open_web_page', '{"url":"https://example.com/a/b"}', '{"title":"Example","truncated":true}')).toBe('打开网页 Example (内容已截断)');
  });

  it('summarizesWechatMediaTools', () => {
    expect(ToolResultSummarizer.summarize('send_wechat_image', '{"image":"/tmp/sunset.png"}', '{"success":true,"media_type":"image","sent_to":"wx-1"}')).toBe('发送微信图片: tmp/sunset.png (成功)');
    expect(ToolResultSummarizer.summarize('send_wechat_image', '{"image":"https://a.com/pic.jpg"}', '{"error":"图片上传微信 CDN 失败"}')).toBe('发送微信图片: a.com/pic.jpg (失败: 图片上传微信 CDN 失败)');
    expect(ToolResultSummarizer.summarize('send_wechat_file', '{"file":"/tmp/report.pdf"}', '{"success":true,"file_name":"report.pdf","sent_to":"wx-1"}')).toBe('发送微信文件: report.pdf (成功)');
    expect(ToolResultSummarizer.summarize('send_wechat_file', '{"file":"/tmp/report.pdf","file_name":"季度报告.pdf"}', '{"success":true,"file_name":"季度报告.pdf"}')).toBe('发送微信文件: 季度报告.pdf (成功)');
    expect(ToolResultSummarizer.summarize('send_wechat_file', '{"file":"/tmp/report.pdf"}', '{"error":"文件发送失败"}')).toBe('发送微信文件: tmp/report.pdf (失败: 文件发送失败)');
  });

  it('summarizesFeishuToolsUsingTheirActualSchemas', () => {
    expect(ToolResultSummarizer.summarize('feishu_download_file', '{"message_id":"om_123"}', '{"success":true,"path":"/workspace/chat-files/report.pdf"}')).toBe('下载飞书文件: chat-files/report.pdf (成功)');
    expect(ToolResultSummarizer.summarize('feishu_send_image', '{"image":"/tmp/chart.png"}', '{"success":true}')).toBe('发送飞书图片: tmp/chart.png (成功)');
    expect(ToolResultSummarizer.summarize('feishu_send_image', '{"image":"https://example.com/chart.png"}', '{"success":true}')).toBe('发送飞书图片: example.com/chart.png (成功)');
    expect(ToolResultSummarizer.summarize('feishu_send_file', '{"file":"/tmp/report.pdf","filename":"季度报告.pdf"}', '{"success":true}')).toBe('发送飞书文件: 季度报告.pdf (成功)');
    expect(ToolResultSummarizer.summarize('feishu_send_file', '{"file":"/tmp/report.pdf"}', '{"success":true}')).toBe('发送飞书文件: tmp/report.pdf (成功)');
    expect(ToolResultSummarizer.summarize('feishu_download_file', '{"message_id":"om_123"}', null)).toBe('下载飞书文件: om_123');
    expect(ToolResultSummarizer.summarize('dingtalk_send_image', '{"image":"/tmp/chart.png"}', '{"success":true,"filename":"chart.png"}')).toBe('发送钉钉图片: chart.png (成功)');
    expect(ToolResultSummarizer.summarize('dingtalk_send_file', '{"file":"/tmp/report.pdf","filename":"季度报告.pdf"}', '{"success":true,"filename":"季度报告.pdf"}')).toBe('发送钉钉文件: 季度报告.pdf (成功)');
    expect(ToolResultSummarizer.summarize('dingtalk_send_image', '{}', '{"error":"缺少必填参数: image"}')).toBe('发送钉钉图片 (失败: 缺少必填参数: image)');
    expect(ToolResultSummarizer.summarize('dingtalk_send_file', null, null)).toBe('发送钉钉文件');
  });

  it.each([
    ['feishu_download_file', '下载飞书文件'],
    ['feishu_send_image', '发送飞书图片'],
    ['feishu_send_file', '发送飞书文件'],
  ])('keeps %s readable without claiming success on missing or failed results', (name, label) => {
    expect(ToolResultSummarizer.summarize(name, '{}', '{"error":"failed"}')).toBe(`${label} (失败: failed)`);
    expect(ToolResultSummarizer.summarize(name, '{}', '{"success":false}')).toBe(`${label} (失败)`);
    expect(ToolResultSummarizer.summarize(name, null, null)).toBe(label);
    expect(ToolResultSummarizer.summarize(name, 'invalid', 'invalid')).toBe(label);
  });

  it('summarizesGenericToolsAndInvalidJsonGracefully', () => {
    expect(ToolResultSummarizer.summarize(null, '{}', '{}')).toBeNull();
    expect(ToolResultSummarizer.summarize('custom', '{}', '{"success":true}')).toBe('custom (成功)');
    expect(ToolResultSummarizer.summarize('custom', '{}', '{"error":"bad"}')).toBe('custom (错误)');
    expect(ToolResultSummarizer.summarize('custom', '{}', 'not json')).toBe('custom');
  });
});
