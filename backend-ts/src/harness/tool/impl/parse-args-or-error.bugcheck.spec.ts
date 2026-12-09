/**
 * OD-7 parseArgsOrError 回归（批次 8）：参数 JSON 非法要有明确错误，空串参数不误伤。
 *
 * 此前各工具 `parseObject(argumentsJson) ?? {}` 把「非法 JSON」兜成 {}，错误被
 * 「缺少参数 X」掩盖。统一入口 BaseTool.parseArgsOrError 的两分支契约：
 * - 非空且解析失败 / 非普通对象 → errorJson 含「参数 JSON 非法」；
 * - 空串（无参工具常态）→ {}，继续走各工具自己的必填检查（不出现「参数 JSON 非法」）。
 * 解析失败发生在任何依赖桩被触碰之前，桩用空对象即可。
 */
import { describe, expect, it } from 'vitest';
import { DumpUserMessagesTool } from './dump-user-messages-tool.js';
import { EditImageTool } from './edit-image-tool.js';
import { FeishuDownloadFileTool } from './feishu-tools.js';
import { GenerateImageTool } from './generate-image-tool.js';
import { OpenWebPageTool } from './open-web-page-tool.js';
import { CreateScheduledTaskTool } from './scheduled-task-tools.js';
import { SendImageTool } from './send-media-tool.js';
import { ShellSessionTool } from './shell-session-tool.js';
import { TextToSpeechTool } from './text-to-speech-tool.js';
import { WebSearchTool } from './web-search-tool.js';
import type { BaseTool } from '../tool.js';

const BAD_JSON = '{"prompt": '; // 截断的 JSON
const EMPTY = ''; // 无参工具的常态输入

/** 每个受 OD-7 影响的工具与其最小构造（桩在解析分支不会被调用）。 */
const CASES: Array<{ tool: string; make: () => BaseTool }> = [
  { tool: 'dump_user_messages', make: () => new DumpUserMessagesTool({} as never, {} as never, {} as never, {} as never) },
  { tool: 'edit_image', make: () => new EditImageTool({} as never, {} as never, '/tmp/uploads') },
  { tool: 'feishu_download_file', make: () => new FeishuDownloadFileTool({} as never, {} as never, {} as never, 1024) },
  { tool: 'generate_image', make: () => new GenerateImageTool({} as never, '/tmp/uploads') },
  { tool: 'open_web_page', make: () => new OpenWebPageTool({} as never) },
  { tool: 'create_scheduled_task', make: () => new CreateScheduledTaskTool({} as never, {} as never) },
  { tool: 'send_image', make: () => new SendImageTool({} as never, {} as never, {} as never) },
  { tool: 'shell_session', make: () => new ShellSessionTool({} as never, {} as never, {} as never, {} as never) },
  { tool: 'text_to_speech', make: () => new TextToSpeechTool({} as never, {} as never, '/tmp/uploads') },
  { tool: 'web_search', make: () => new WebSearchTool(async () => ({ provider: 'tavily' } as never)) },
];

describe('BaseTool.parseArgsOrError（OD-7 统一参数解析契约）', () => {
  for (const { tool, make } of CASES) {
    it(`${tool}: 非法 JSON 参数 → 「参数 JSON 非法」而非「缺少参数 X」`, async () => {
      const t = make();
      const out = await t.execute(BAD_JSON);
      expect(out).toContain('参数 JSON 非法');
      expect(out).not.toContain('缺少');
    });

    it(`${tool}: 空串参数 → 不报解析错误，走工具自身必填检查`, async () => {
      const t = make();
      const out = await t.execute(EMPTY);
      expect(out).not.toContain('参数 JSON 非法');
    });

    it(`${tool}: 非对象 JSON（数组/标量）→ 同样报「参数 JSON 非法」`, async () => {
      const t = make();
      const out = await t.execute('[1,2,3]');
      expect(out).toContain('参数 JSON 非法');
    });
  }
});
