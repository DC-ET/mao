import type { LlmModel } from '../domain/types.js';
import type { Session, UserCommandLookup } from './types.js';
import { AtomicBoolean } from '../harness/atomic-boolean.js';
import { hasText } from '../common/case.js';
import { isPlainObject } from '../common/object.js';
import { parseJsonSafe } from '../common/safe-json.js';
import { llmModelToConfig } from '../harness/deps.js';
import { MINIMAL_REASONING_EFFORT, type ChatResponse, type LlmAdapter } from '../harness/llm/chat-request.js';
import { nowSql } from '../common/datetime.js';
import type { MessageRepository, SessionRepository } from './session.repository.js';
import { SESSION_TITLE_MODEL_ID_KEY } from '../settings/settings.service.js';
import { TitleGenerator } from './util/title-generator.js';
import { stripImageUrlLines } from './util/image-url-annotation.js';
import { wsEvent } from './ws/ws-event.js';
import { LLM_CALL_SCENES, LlmCallContext } from '../usage/llm-call-context.js';
import { errorText } from '../common/errors.js';

const TITLE_TIMEOUT_MS = 30_000;
const NORMAL_PLACEHOLDER = '未命名会话';
const SIDE_TASK_PLACEHOLDER = '任务';
const IMAGE_TITLE = '图片消息';

/**
 * 关键词必须靠结构化输出拿：要求「两行纯文本」时模型常常只输出标题、或把关键词写成
 * 3~4 字的长词，parseTitleResponse 判不合格后整场会话退化成「标题前两字」头像
 * （2026-12-05 排查）。JSON 对象下同一模型稳定给出符合要求的词。
 * 2 个字概括不精准时允许 4 个字，客户端按两行（每行 2 字）显示。
 */
const SYSTEM_PROMPT = `你是会话标题生成器。根据用户首次消息提炼标题与关键词，只输出一个 JSON 对象。
要求：
- title：长度不超过15个字符，保留核心动作和对象，删除寒暄、语气词和背景赘述，跟随用户消息的主要语言，不使用“关于”“用户想要”“请求”等空泛前缀，不使用句号、问号、感叹号；
- mark：会话关键词，只能是 2 个字或 4 个字。2 个字能准确概括就用 2 个字；2 个字太笼统（如“排查”“检查”“工作”）时用 4 个字，4 个字会按两行、每行 2 个字显示（如“本地目录”“头像排查”）；中文用汉字，英文用大写字母（2 个或 4 个）；不要 3 个字、5 个字或更长的词；
- 只输出 JSON，形如 {"title":"整理需求文档","mark":"需求"} 或 {"title":"排查本地目录不显示","mark":"本地目录"}，不要 Markdown 代码块、不要解释。
输入可能包含【群内最近消息】【引用的消息】等背景段与【用户消息】请求段：以用户消息要办的事为主提炼，背景仅用于理解语境；用户消息只是 @提及 时，从背景段里找它实际要办的任务。`;

interface TitleRegistry {
  send(userId: number, event: ReturnType<typeof wsEvent>): unknown;
}

interface ModelLookup {
  selectById(id: number): Promise<LlmModel | null>;
  selectDefault(): Promise<LlmModel | null>;
}

interface SettingLookup {
  getValue(key: string): Promise<string | null>;
}

interface AgentLookup {
  findById(id: number): Promise<{ defaultModelId?: number | null } | null>;
}

export class SessionTitleService {
  constructor(
    private readonly sessionRepo: SessionRepository,
    private readonly messageRepo: MessageRepository,
    private readonly userCommandService: UserCommandLookup,
    private readonly llmAdapter: LlmAdapter,
    private readonly modelLookup: ModelLookup,
    private readonly settingLookup: SettingLookup,
    private readonly agentLookup: AgentLookup,
    private readonly registry: TitleRegistry,
    private readonly executor: (fn: () => void | Promise<void>) => unknown,
  ) {}

  scheduleForFirstUserMessage(sessionId: number, messageId: number | null | undefined, content: unknown): void {
    if (messageId == null) return;
    try {
      this.executor(() => this.generateAndApply(sessionId, messageId, content));
    } catch (error) {
      console.warn(`[session-title] submit failed sessionId=${sessionId}: ${errorMessage(error)}`);
    }
  }

  async generateAndApply(sessionId: number, messageId: number, content: unknown): Promise<void> {
    const startedAt = Date.now();
    let modelId: number | null = null;
    try {
      const session = await this.sessionRepo.findById(sessionId);
      if (!session || !this.isEligible(session)) return;
      // 忽略复制来的用户消息：分叉边路任务的历史用户消息全是复制来的，首条提问才该触发命名
      if (await this.messageRepo.hasOwnEarlierUserMessage(sessionId, messageId)) return;

      const rawText = extractText(content);
      const hasImage = containsImage(content);
      const preprocessed = await this.preprocess(rawText, session.userId);
      if (!preprocessed) {
        if (hasImage) {
          await this.applyTitle(session, IMAGE_TITLE, modelId, startedAt, 'generated', null, '图片');
        }
        return;
      }

      const model = await this.resolveTitleModel(session);
      modelId = model?.id ?? null;

      let title: string | null = null;
      let titleMark: string | null = null;
      let result: 'generated' | 'fallback' = 'generated';
      let failureReason: string | null = null;
      if (model) {
        try {
          const parsed = parseTitleResponse(await this.invoke(preprocessed, model, session));
          title = parsed.title;
          titleMark = parsed.titleMark;
          if (!title) failureReason = 'empty_response';
        } catch (error) {
          failureReason = errorMessage(error);
        }
      } else {
        failureReason = 'model_unavailable';
      }
      if (!title) {
        title = TitleGenerator.generate(preprocessed);
        result = 'fallback';
      }
      if (!title) return;
      await this.applyTitle(session, title, modelId, startedAt, result, failureReason, titleMark);
    } catch (error) {
      console.warn(`[session-title] failed sessionId=${sessionId} modelId=${modelId ?? 'null'} durationMs=${Date.now() - startedAt}: ${errorMessage(error)}`);
    }
  }

  /**
   * 为外部通道（飞书新会话）生成短标题文本：复用标题模型解析、LLM 调用与本地降级，
   * 不落库也不推事件——是否应用由调用方按待命名标志与默认标题判定。
   */
  async generateExternalTitle(sessionId: number, text: string): Promise<string | null> {
    const session = await this.sessionRepo.findById(sessionId);
    if (session == null) return null;
    const preprocessed = await this.preprocess(text, session.userId);
    if (preprocessed === '') return null;
    const model = await this.resolveTitleModel(session);
    if (model != null) {
      try {
        const parsed = parseTitleResponse(await this.invoke(preprocessed, model, session));
        if (parsed.title != null) return parsed.title;
      } catch (error) {
        console.warn(`[session-title] external generate failed sessionId=${sessionId}: ${errorMessage(error)}`);
      }
    }
    return TitleGenerator.generate(preprocessed);
  }

  /**
   * 显式标题模型优先。留空、无效或模型已不在时，使用这场会话实际对话的模型：
   * 会话 modelId →（列为空时）Agent 默认模型 → 系统默认模型。
   * 会话列上的模型已不可解析时不改用别的模型，与 HarnessService.buildContext 一致。
   */
  private async resolveTitleModel(session: Session): Promise<LlmModel | null> {
    const configured = await this.lookupConfiguredTitleModel();
    if (configured) return configured;
    return this.resolveConversationModel(session);
  }

  private async lookupConfiguredTitleModel(): Promise<LlmModel | null> {
    const configured = await this.settingLookup.getValue(SESSION_TITLE_MODEL_ID_KEY);
    if (!hasText(configured)) return null;
    const parsed = Number(configured!.trim());
    if (!Number.isSafeInteger(parsed)) {
      console.warn(`[session-title] invalid title model config: ${configured}, fallback to session model`);
      return null;
    }
    const model = await this.modelLookup.selectById(parsed);
    if (!model) {
      console.warn(`[session-title] configured title model ${configured} not found, fallback to session model`);
    }
    return model;
  }

  private async resolveConversationModel(session: Session): Promise<LlmModel | null> {
    if (session.modelId != null) {
      const model = await this.modelLookup.selectById(session.modelId);
      if (!model) {
        console.warn(`[session-title] session model ${session.modelId} not found`);
      }
      return model;
    }
    const agentId = session.agentId;
    if (agentId != null) {
      try {
        const agent = await this.agentLookup.findById(agentId);
        const defaultModelId = agent?.defaultModelId;
        if (defaultModelId != null) {
          const model = await this.modelLookup.selectById(defaultModelId);
          if (model) return model;
          console.warn(`[session-title] agent default model ${defaultModelId} not found, fallback to system default`);
        }
      } catch (error) {
        console.warn(`[session-title] agent lookup failed agentId=${agentId}: ${errorMessage(error)}`);
      }
    }
    return this.modelLookup.selectDefault();
  }

  private isEligible(session: Session): boolean {
    if (session.sessionType === 'NORMAL' || session.sessionType == null) {
      return session.title == null || session.title.trim() === '' || session.title === NORMAL_PLACEHOLDER;
    }
    if (session.sessionType === 'SIDE_TASK') {
      return session.title == null || session.title.trim() === '' || session.title === SIDE_TASK_PLACEHOLDER;
    }
    return false;
  }

  private async preprocess(text: string, userId: number): Promise<string> {
    let commands: Record<string, string> = {};
    if (text.includes('#{')) {
      try {
        const available = await this.userCommandService.listAvailableForUser(userId);
        commands = Object.fromEntries(available.map((command) => [command.name, command.content]));
      } catch (error) {
        console.warn(`[session-title] command preprocessing failed userId=${userId}: ${errorMessage(error)}`);
      }
    }
    return TitleGenerator.preprocessForTitle(text, commands)?.replace(/\s+/g, ' ').trim() ?? '';
  }

  private async invoke(text: string, model: LlmModel, session: Session): Promise<string> {
    const cancelFlag = new AtomicBoolean(false);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        cancelFlag.set(true);
        reject(new Error('timeout'));
      }, TITLE_TIMEOUT_MS);
    });
    try {
      const response = await Promise.race([
        LlmCallContext.runAsync({
          scene: LLM_CALL_SCENES.SESSION_TITLE,
          userId: session.userId ?? null,
          sessionId: session.id ?? null,
          agentId: session.agentId ?? null,
        }, async () => this.llmAdapter.chat({
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: text },
          ],
          tools: [],
          stream: false,
          temperature: 0.2,
          reasoning: { effort: MINIMAL_REASONING_EFFORT },
          thinking: { type: 'disabled' },
          enableThinking: false,
        }, llmModelToConfig(model), cancelFlag)),
        timeout,
      ]);
      return responseText(response);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async applyTitle(
    session: Session,
    title: string,
    modelId: number | null,
    startedAt: number,
    result: 'generated' | 'fallback',
    failureReason: string | null = null,
    titleMark: string | null = null,
  ): Promise<void> {
    const sessionId = session.id!;
    const placeholder = session.sessionType === 'SIDE_TASK' ? SIDE_TASK_PLACEHOLDER : NORMAL_PLACEHOLDER;
    const updated = await this.sessionRepo.updateTitleIfPlaceholder(
      sessionId,
      session.sessionType ?? 'NORMAL',
      placeholder,
      title,
      nowSql(),
      ...(titleMark ? [titleMark] : []),
    );
    if (updated === 0) return;
    this.registry.send(session.userId!, wsEvent('session_title_updated', sessionId, {
      title,
      ...(titleMark ? { titleMark } : {}),
      parentSessionId: session.parentSessionId ?? null,
      sessionType: session.sessionType ?? 'NORMAL',
    }));
    const reason = failureReason ? ` reason=${failureReason}` : '';
    // mark 缺失时头像会退化成标题前两字：记一行，避免下次只能靠猜模型输出
    const markNote = titleMark ? ` mark=${titleMark}` : ' mark=missing';
    console.info(`[session-title] ${result} sessionId=${sessionId} modelId=${modelId ?? 'null'} durationMs=${Date.now() - startedAt}${markNote}${reason}`);
  }
}

export function cleanModelTitle(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const line = raw.replace(/\r\n?/g, '\n').split('\n').map((item) => item.trim()).find(Boolean);
  if (!line) return null;
  let title = line.replace(/^(?:#{1,6}\s*|[-*+]\s+|\d+[.)]\s+)/, '').trim();
  const pairs: Array<[string, string]> = [['"', '"'], ["'", "'"], ['`', '`'], ['“', '”'], ['‘', '’'], ['《', '》']];
  for (let i = 0; i < 3; i++) {
    const before = title;
    title = title.replace(/^(?:标题|会话标题|title)\s*[:：]\s*/i, '').trim();
    for (const [left, right] of pairs) {
      if (title.startsWith(left) && title.endsWith(right) && title.length >= left.length + right.length) {
        title = title.slice(left.length, title.length - right.length).trim();
        break;
      }
    }
    if (title === before) break;
  }
  title = title.replace(/[。？！.!?]+$/u, '').trim();
  return title || null;
}

/**
 * 标题模型输出解析：优先解析 JSON 对象 `{title, mark}`（当前提示词要求的形式），
 * 兼容历史的两行纯文本（第一行标题、第二行关键词）。
 * JSON 的 mark 接受 2 个字或 4 个字；纯文本兼容路径仍只认 2 个字——第二行没有结构锚点，
 * 「这是解释」这类 4 字说明句会被误当关键词。不合格就留空，由客户端按「标题前两字」兜底。
 */
export function parseTitleResponse(raw: string | null | undefined): { title: string | null; titleMark: string | null } {
  if (!raw || raw.trim() === '') return { title: null, titleMark: null };
  const json = parseJsonTitle(raw);
  if (json != null) {
    const title = cleanModelTitle(typeof json.title === 'string' ? json.title : null);
    return { title, titleMark: title ? normalizeTitleMark(pickJsonMark(json), true) : null };
  }
  // 疑似 JSON（去围栏后以 { / [ 开头）却解析失败：内嵌未转义引号 / 截断 / 尾随逗号等。
  // 不得降级进纯文本分支——lines[0] 就是整段坏 JSON，cleanModelTitle 剥不掉，会被当标题落库
  // 且因「占位标题」条件不再成立而永久留存。返回空标题，交给 generateAndApply 的
  // TitleGenerator 本地兜底。
  if (looksLikeJson(raw)) {
    return { title: null, titleMark: null };
  }
  const lines = raw.replace(/\r\n?/g, '\n').split('\n').map((item) => item.trim()).filter(Boolean);
  return {
    title: cleanModelTitle(lines[0] ?? ''),
    titleMark: normalizeTitleMark(lines[1] ?? '', false),
  };
}

/** 去 ```json 围栏后是否以 JSON 容器开头（用于识别「疑似 JSON」的模型输出）。 */
function looksLikeJson(raw: string): boolean {
  const body = raw.replace(/^\s*```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  return body.startsWith('{') || body.startsWith('[');
}

/** 从 JSON 输出里剔掉 ```json 围栏并截取最外层对象；解析失败降到纯文本分支。 */
function parseJsonTitle(raw: string): Record<string, unknown> | null {
  const body = raw.replace(/^\s*```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  const parsed = parseJsonSafe(body.slice(start, end + 1));
  return parsed.ok && isPlainObject(parsed.value) ? parsed.value : null;
}

/** 模型对字段名的写法不完全可控：兼容 mark / keyword / 关键词 三种常见变体。 */
function pickJsonMark(json: Record<string, unknown>): string | null {
  for (const key of ['mark', 'keyword', '关键词']) {
    const value = json[key];
    if (typeof value === 'string') return value;
  }
  return null;
}

/**
 * 关键词归一：2 个字（单行显示）总合法；allowFour 时 4 个字也合法（两行，每行 2 个字）。
 * 其他长度（3、5+）一律判不合格，交给客户端「标题前两字」兜底。
 */
export function normalizeTitleMark(raw: string | null | undefined, allowFour = true): string | null {
  if (!raw) return null;
  const compact = raw
    .replace(/^(?:关键词|keyword)\s*[:：]\s*/i, '')
    .replace(/[\s。？！.!?，,、"'“”‘’`]/g, '');
  const chars = Array.from(compact);
  const validLength = chars.length === 2 || (allowFour && chars.length === 4);
  if (!validLength) return null;
  const mark = chars.join('');
  return /^[\p{L}\p{N}]{2}(?:[\p{L}\p{N}]{2})?$/u.test(mark) ? mark : null;
}

function responseText(response: ChatResponse): string {
  const content = response.choices?.[0]?.message?.content;
  return typeof content === 'string' ? content : '';
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((item): item is Record<string, unknown> => item != null && typeof item === 'object')
    .filter((item) => item.type === 'text' && item.text != null)
    // 剥离图片 URL 注入行（技术方案 2026-10-22 §5.4）：注入行只服务于模型下载文件本体，
    // 进入标题输入会把 URL 片段带进标题
    .map((item) => stripImageUrlLines(String(item.text)))
    .filter((t) => t.trim() !== '')
    .join(' ');
}

function containsImage(content: unknown): boolean {
  return Array.isArray(content) && content.some((item) => {
    if (!item || typeof item !== 'object') return false;
    const type = (item as Record<string, unknown>).type;
    return type === 'image_url' || type === 'image';
  });
}

function errorMessage(error: unknown): string {
  return errorText(error);
}
