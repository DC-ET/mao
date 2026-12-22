import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ClientImpersonation } from '@mao/contracts';
import { BaseTool } from '../tool.js';
import { asText, parseObject, toJson } from '../json.js';
import { harnessLog } from '../../log.js';
import type { LlmAdapter } from '../../llm/chat-request.js';
import { normalizeModelAuthType, type LlmModel } from '../../../model/types.js';
import { LLM_CALL_SCENES, LlmCallContext } from '../../../usage/llm-call-context.js';
import { toStaticUploadBase } from './generate-image-tool.js';
import { errorText } from '../../../common/errors.js';

/** 单次 TTS 文本上限（产品保护值，不是上游硬限制）。 */
export const TTS_MAX_TEXT_CHARS = 2000;
/** 微信 / 钉钉通道单文件上限（20MB）：超出时提前提示，避免「已生成但发不出去」。 */
export const TTS_CHANNEL_WARN_BYTES = 20 * 1024 * 1024;
/** 工具入参 voice 上限（与 llm_model.tts_voice VARCHAR(64) 同口径）。 */
export const TTS_VOICE_MAX_CHARS = 64;
export const TTS_SPEED_MIN = 0.25;
export const TTS_SPEED_MAX = 4;

/**
 * 语音模型解析端口（2026-11-27 默认模型 + Agent 指定模型）：按 agentId 解析
 * 「Agent 绑定 → 语音默认 → 首个启用（OpenAI 兼容）」；null = 本会话该能力不可用（fail-closed）。
 * 实现为 FeaturedModelResolver（与门控同实例，口径一致）。
 */
export interface AudioModelLookup {
  findAudioModel(agentId: number | null): Promise<LlmModel | null>;
}

function toClientImpersonation(value: string | null | undefined): ClientImpersonation {
  if (value === 'codex' || value === 'claude_code') return value;
  return 'none';
}

function normalizeAudioFormat(format: string | null | undefined): string {
  const raw = (format ?? '').trim().toLowerCase().replace(/^audio\//, '');
  // 扩展名只接受短字母数字：既防路径穿越，也避免上游返回超长垃圾串。
  return /^[a-z0-9]{1,8}$/.test(raw) ? raw : 'wav';
}

/** 兼容部分网关把 audio.data 包成 data URI 的形态；纯 base64 原样返回。 */
function stripDataUri(data: string): string {
  const text = data.trim();
  if (!text.toLowerCase().startsWith('data:')) return text;
  const comma = text.indexOf(',');
  return comma >= 0 ? text.slice(comma + 1) : text;
}

function errorJson(message: string, errorCode: string): string {
  return toJson({ error: message, error_code: errorCode });
}

type ArgResult<T> = { value: T } | { error: string };

/** voice 入参校验：缺省/null/空串视为未传；非字符串或 trim 后码点长度 >64 返回 invalid_voice。 */
function parseVoiceArg(raw: unknown): ArgResult<string | undefined> {
  if (raw === undefined || raw === null) return { value: undefined };
  if (typeof raw !== 'string') {
    return { error: errorJson('voice 必须为字符串', 'invalid_voice') };
  }
  const trimmed = raw.trim();
  if (trimmed === '') return { value: undefined };
  if ([...trimmed].length > TTS_VOICE_MAX_CHARS) {
    return { error: errorJson(`voice 过长（最多 ${TTS_VOICE_MAX_CHARS} 个字符）`, 'invalid_voice') };
  }
  return { value: trimmed };
}

/** speed 入参校验：缺省/null 视为未传；接受 number 或可转有限数的字符串，要求 0.25~4。 */
function parseSpeedArg(raw: unknown): ArgResult<number | undefined> {
  if (raw === undefined || raw === null) return { value: undefined };
  const num = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && raw.trim() !== ''
      ? Number(raw)
      : Number.NaN;
  if (!Number.isFinite(num) || num < TTS_SPEED_MIN || num > TTS_SPEED_MAX) {
    return { error: errorJson(`speed 必须为 ${TTS_SPEED_MIN}~${TTS_SPEED_MAX} 之间的有限数字`, 'invalid_speed') };
  }
  return { value: num };
}

function maskSecret(message: string, secret: string | null | undefined): string {
  let masked = message;
  if (secret != null && secret !== '') masked = masked.split(secret).join('***');
  // 适配器/网关错误可能回显其它凭证形态：URL userinfo、Bearer token、sk- key。
  return masked
    .replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, '//***:***@')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-***');
}

/**
 * 语音合成（技术方案 2026-11-27 §5.4）：文本进、音频文件出。
 * 复用后台 model_type=audio 模型与 LlmAdapter（RecordingLlmAdapter 自动记 llm_call）；
 * 不自动投递，需要交付时由模型把 audio_path 作为 send_file 的 file 参数。
 */
export class TextToSpeechTool extends BaseTool {
  constructor(
    private readonly modelLookup: AudioModelLookup,
    private readonly llmAdapter: LlmAdapter,
    private readonly uploadDir: string,
    private readonly getBaseUrl: () => Promise<string> = async () => '',
    private readonly contextPath: string = '/api',
  ) { super(); }

  getName(): string { return 'text_to_speech'; }

  getDescription(): string {
    return '将文字合成为语音（TTS）。基于后台配置的语音模型（model_type=audio）生成音频（默认 WAV），'
      + '返回访问 URL 与本地保存路径。适合朗读、配音、语音回复；text 请使用适合朗读的纯文本，'
      + `单次最多 ${TTS_MAX_TEXT_CHARS} 字，超长请分段调用。`
      + '可选参数：voice 指定音色（不传时用模型配置音色或 alloy）；speed 指定语速 0.25~4（仅 OpenAI 专用 TTS 协议支持，不传默认 1.0）。'
      + '需要把音频直接发给用户时，将 audio_path 的值作为 send_file 的 file 参数传入。'
      + '仅当 Agent 启用了「语音合成」特色工具且后台存在可用语音模型时才会出现。';
  }

  getInputSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: `要朗读的文本，最多 ${TTS_MAX_TEXT_CHARS} 字`,
          maxLength: TTS_MAX_TEXT_CHARS,
        },
        voice: {
          type: 'string',
          description: '可选音色名（如 alloy、nova、Cherry），不传使用模型配置音色或 alloy（默认）',
          maxLength: TTS_VOICE_MAX_CHARS,
        },
        speed: {
          type: 'number',
          description: '可选语速（0.25~4，仅 OpenAI 专用 TTS 协议支持；不传默认 1.0）',
          minimum: TTS_SPEED_MIN,
          maximum: TTS_SPEED_MAX,
        },
      },
      required: ['text'],
    };
  }

  getOutputSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: {
        audio_url: { type: 'string' },
        audio_path: { type: 'string' },
        format: { type: 'string' },
        size_bytes: { type: 'integer' },
        model: { type: 'string' },
        text_length: { type: 'integer' },
        warning: { type: 'string' },
      },
    };
  }

  protected async executeWithUser(
    argumentsJson: string,
    sessionId: number | null,
    userId: number | null,
    _workspace: string | null,
    agentId: number | null = null,
  ): Promise<string> {
    let model: LlmModel | null = null;
    try {
      const args = this.parseArgsOrError(argumentsJson);
      const text = (asText(args.text) ?? '').trim();
      if (text === '') return errorJson('text 不能为空', 'invalid_text');
      const textLength = [...text].length;
      if (textLength > TTS_MAX_TEXT_CHARS) {
        return errorJson(`text 过长（最多 ${TTS_MAX_TEXT_CHARS} 字），请分段调用`, 'text_too_long');
      }
      const voiceResult = parseVoiceArg(args.voice);
      if ('error' in voiceResult) return voiceResult.error;
      const speedResult = parseSpeedArg(args.speed);
      if ('error' in speedResult) return speedResult.error;
      const voice = voiceResult.value;
      const speed = speedResult.value;

      model = await this.modelLookup.findAudioModel(agentId);
      if (model == null) {
        return errorJson('没有可用的语音模型（未配置 OpenAI 兼容或 OpenAI 专用 TTS 的默认模型，或当前 Agent 绑定的模型不可用）', 'no_model');
      }
      const apiProtocol = (model.apiProtocol ?? '').trim();
      if (apiProtocol !== '' && apiProtocol !== 'openai-compatible' && apiProtocol !== 'openai-speech') {
        return errorJson(`语音模型协议需为 OpenAI 兼容或 OpenAI 专用 TTS（当前 ${apiProtocol}）`, 'unsupported_protocol');
      }
      if (speed !== undefined && apiProtocol !== 'openai-speech') {
        return errorJson('speed 仅支持 OpenAI 专用 TTS 协议（openai-speech）', 'unsupported_speed');
      }
      const baseUrl = (model.baseUrl ?? '').trim();
      const modelId = (model.modelId ?? '').trim();
      if (baseUrl === '' || modelId === '') {
        return errorJson('语音模型未配置 base_url / model_id', 'invalid_model_config');
      }
      const audioParams: Record<string, unknown> = { format: 'wav' };
      if (voice !== undefined) audioParams.voice = voice;
      if (speed !== undefined) audioParams.speed = speed;

      const response = await LlmCallContext.runAsync({
        scene: LLM_CALL_SCENES.VOICE_SYNTHESIS,
        userId,
        sessionId,
        agentId,
      }, async () => this.llmAdapter.chat(
        {
          messages: [{ role: 'assistant', content: text }],
          audio: audioParams,
        },
        {
          id: model!.id,
          name: model!.name,
          provider: model!.provider ?? undefined,
          apiProtocol: model!.apiProtocol ?? undefined,
          ttsVoice: model!.ttsVoice ?? undefined,
          baseUrl,
          apiKey: model!.apiKey,
          modelId,
          clientImpersonation: toClientImpersonation(model!.clientImpersonation),
          authType: normalizeModelAuthType(model!.authType),
        },
      ));

      const audio = response?.choices?.[0]?.message?.audio;
      if (audio?.data == null || audio.data.trim() === '') {
        return errorJson('语音模型未返回音频数据', 'empty_audio');
      }
      const bytes = Buffer.from(stripDataUri(audio.data), 'base64');
      if (bytes.length === 0) {
        return errorJson('语音模型未返回音频数据', 'empty_audio');
      }

      const format = normalizeAudioFormat(audio.format);
      const dir = userId != null ? path.join(this.uploadDir, String(userId)) : this.uploadDir;
      const fileName = `tts-${randomUUID()}.${format}`;
      let filePath = '';
      try {
        mkdirSync(dir, { recursive: true });
        filePath = path.join(dir, fileName);
        writeFileSync(filePath, bytes);
      } catch (e) {
        return errorJson(`音频落盘失败: ${(e as Error).message}`, 'write_failed');
      }

      let origin = '';
      try {
        origin = toStaticUploadBase(await this.getBaseUrl(), this.contextPath);
      } catch {
        origin = '';
      }
      const uidSegment = userId != null ? `${String(userId)}/` : '';
      const audioUrl = origin ? `${origin}/uploads/${uidSegment}${fileName}` : filePath;
      return toJson({
        audio_url: audioUrl,
        audio_path: filePath,
        format,
        size_bytes: bytes.length,
        model: modelId,
        text_length: textLength,
        // 通道上限提示：不阻断生成，但避免模型把超限音频直接交给 send_file 后静默失败。
        ...(bytes.length > TTS_CHANNEL_WARN_BYTES
          ? { warning: `音频超过 ${Math.floor(TTS_CHANNEL_WARN_BYTES / (1024 * 1024))}MB，微信/钉钉通道可能发送失败，建议缩短文本` }
          : {}),
      });
    } catch (e) {
      const message = maskSecret(errorText(e), model?.apiKey);
      harnessLog('error', `TextToSpeechTool failed: ${message}`);
      return errorJson(message, 'tts_failed');
    }
  }
}