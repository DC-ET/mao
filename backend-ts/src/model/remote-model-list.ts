import type { ClientImpersonation } from '@mao/contracts';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { applyClientImpersonationHeaders } from '../harness/llm/client-impersonation-headers.js';

export interface RemoteModelListFetchParams {
  baseUrl: string;
  /** 归一后的协议 code：'' / openai-compatible / anthropic / openai-responses / openai-speech。 */
  apiProtocol: string;
  apiKey: string;
  clientImpersonation?: ClientImpersonation | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * 向供应商拉取模型列表（GET {baseUrl}/models）。
 * - Anthropic 协议：x-api-key + anthropic-version（与 AnthropicChatClient 同口径）；
 * - 其余（OpenAI 兼容 / Responses / 文生图固定 OpenAI Images）：Bearer 鉴权。
 *
 * 解析保持宽松：接受 { data: [...] }（OpenAI / Anthropic 标准形状）、{ models: [...] }
 * 或直接数组；元素取 id，其次 name。无法解析时报可读错误，不抛出底层 SyntaxError。
 */
export async function fetchRemoteModelList(params: RemoteModelListFetchParams): Promise<string[]> {
  const baseUrl = params.baseUrl.replace(/\/+$/, '');
  const url = `${baseUrl}/models`;
  const headers: Record<string, string> = {};
  if (params.apiProtocol === 'anthropic') {
    headers['x-api-key'] = params.apiKey;
    headers.Authorization = `Bearer ${params.apiKey}`;
    headers['anthropic-version'] = '2023-06-01';
  } else {
    headers.Authorization = `Bearer ${params.apiKey}`;
  }
  applyClientImpersonationHeaders(headers, params.clientImpersonation);

  const fetchImpl = params.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let text: string;
  try {
    const response = await fetchImpl(url, { method: 'GET', headers, signal: controller.signal });
    text = await response.text();
    if (!response.ok) {
      const snippet = text.length > 300 ? text.slice(0, 300) : text;
      throw new BusinessException(
        ErrorCode.PARAM_INVALID.code,
        `拉取模型列表失败: HTTP ${response.status}${snippet ? ` ${snippet}` : ''}`,
      );
    }
  } catch (err) {
    if (err instanceof BusinessException) throw err;
    if (err instanceof Error && err.name === 'AbortError') {
      throw new BusinessException(ErrorCode.PARAM_INVALID.code, '拉取模型列表超时，请检查 API 地址和网络');
    }
    throw new BusinessException(
      ErrorCode.PARAM_INVALID.code,
      `拉取模型列表失败: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    clearTimeout(timer);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new BusinessException(ErrorCode.PARAM_INVALID.code, '供应商未返回可识别的模型列表（非 JSON 响应）');
  }
  const items = extractModelArray(raw);
  if (items == null) {
    throw new BusinessException(ErrorCode.PARAM_INVALID.code, '供应商未返回可识别的模型列表');
  }
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of items) {
    const id = extractModelId(item);
    if (id == null || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function extractModelArray(raw: unknown): unknown[] | null {
  if (Array.isArray(raw)) return raw;
  if (raw == null || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.data)) return obj.data;
  if (Array.isArray(obj.models)) return obj.models;
  return null;
}

function extractModelId(item: unknown): string | null {
  if (typeof item === 'string') {
    const trimmed = item.trim();
    return trimmed === '' ? null : trimmed;
  }
  if (item == null || typeof item !== 'object') return null;
  const obj = item as Record<string, unknown>;
  const candidate = typeof obj.id === 'string'
    ? obj.id
    : (typeof obj.name === 'string' ? obj.name : null);
  if (candidate == null) return null;
  const trimmed = candidate.trim();
  return trimmed === '' ? null : trimmed;
}
