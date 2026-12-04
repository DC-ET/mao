import type { LlmModel } from '../domain/types.js';
import type { Session, UserCommandLookup } from './types.js';
import { AtomicBoolean } from '../harness/atomic-boolean.js';
import { hasText } from '../common/case.js';
import { llmModelToConfig } from '../harness/deps.js';
import type { ChatResponse, LlmAdapter } from '../harness/llm/chat-request.js';
import { nowSql } from '../common/datetime.js';
import type { MessageRepository, SessionRepository } from './session.repository.js';
import { SESSION_TITLE_MODEL_ID_KEY } from '../settings/settings.service.js';
import { TitleGenerator } from './util/title-generator.js';
import { stripImageUrlLines } from './util/image-url-annotation.js';
import { wsEvent } from './ws/ws-event.js';
import { LLM_CALL_SCENES, LlmCallContext } from '../usage/llm-call-context.js';

const TITLE_TIMEOUT_MS = 30_000;
const NORMAL_PLACEHOLDER = '未命名会话';
const SIDE_TASK_PLACEHOLDER = '任务';
const IMAGE_TITLE = '图片消息';

const SYSTEM_PROMPT = `你是会话标题生成器。根据用户首次消息提炼标题，并给出恰好 2 个字的关键词。
要求：
1. 只输出两行，不要引号、标签、Markdown 或解释；
2. 第一行是标题：目标长度不超过15个字符，保留核心动作和对象，删除寒暄、语气词和背景赘述，跟随用户消息的主要语言，不使用“关于”“用户想要”“请求”等空泛前缀，不使用句号、问号、感叹号；
3. 第二行是关键词：恰好2个字，概括主题，不要标点或空格；中文主题用2个汉字，英文主题用2个大写字母。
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
          reasoning: { effort: 'none' },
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
    console.info(`[session-title] ${result} sessionId=${sessionId} modelId=${modelId ?? 'null'} durationMs=${Date.now() - startedAt}${reason}`);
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

/** 标题模型两行输出：第一行标题，第二行恰好 2 个字的关键词。第二行不合格则只要标题。 */
export function parseTitleResponse(raw: string | null | undefined): { title: string | null; titleMark: string | null } {
  if (!raw) return { title: null, titleMark: null };
  const lines = raw.replace(/\r\n?/g, '\n').split('\n').map((item) => item.trim()).filter(Boolean);
  return {
    title: cleanModelTitle(lines[0] ?? ''),
    titleMark: normalizeTitleMark(lines[1] ?? ''),
  };
}

export function normalizeTitleMark(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const compact = raw
    .replace(/^(?:关键词|keyword)\s*[:：]\s*/i, '')
    .replace(/[\s。？！.!?，,、"'“”‘’`]/g, '');
  const chars = Array.from(compact);
  if (chars.length !== 2) return null;
  const mark = chars.join('');
  return /^[\p{L}\p{N}]{2}$/u.test(mark) ? mark : null;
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
  return error instanceof Error ? error.message : String(error);
}
