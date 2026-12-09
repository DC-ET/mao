import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import TurndownService from 'turndown';
import { BaseTool } from '../tool.js';
import { asText, parseObject, toJson } from '../json.js';
import { harnessLog } from '../../log.js';

export interface WebPageConfig {
  connectTimeout: number;
  readTimeout: number;
  maxRawBytes: number;
  maxOutputLength: number;
  userAgent: string;
}

const WECHAT_JS_CONTENT_PATTERN = /id=["']js_content["'][^>]*>(.*?)<\/div>\s*<script/is;
const WECHAT_RICH_MEDIA_PATTERN = /class=["'][^"']*rich_media_content[^"']*["'][^>]*>(.*?)<\/div>\s*<script/is;
const OG_TITLE_PATTERN = /<meta[^>]+property=["']og:title["'][^>]+content=["'](.*?)["'][^>]*>/is;
const OG_TITLE_ALT_PATTERN = /<meta[^>]+content=["'](.*?)["'][^>]+property=["']og:title["'][^>]*>/is;

/** 追加在截断后的正文末尾，让模型立刻知道「后面还有内容、去哪读」。 */
const TRUNCATION_NOTICE = '\n\n... [内容已截断，完整内容见 full_content_file 字段给出的文件路径，'
  + '请用 read_file（支持 offset/limit 分页）或 grep_search 读取被截断部分，不要重新抓取该网页]';

/** 原始响应被 maxRawBytes 截断、且没有完整文件可落盘时的提示。 */
const RAW_TRUNCATION_NOTICE = '\n\n... [目标页面原始响应超过抓取上限，正文可能不完整，请勿把当前内容当作全文]';

/** 供 OpenWebPageTool 落盘全文所需的最小 runtime 能力（避免直接依赖实现类）。 */
export interface WebPageCacheLocator {
  resolveWebPageCacheDir(userId: number, sessionId: number): string;
}

/** LOCAL 执行模式探测：由 ToolDispatcher 等服务端执行入口注入；默认按 CLOUD 处理。 */
export type WebPageExecutionModeProbe = (sessionId: number | null) => Promise<boolean>;

export class OpenWebPageTool extends BaseTool {
  private readonly turndown = new TurndownService();

  constructor(
    private readonly webPage: WebPageConfig,
    private readonly cacheLocator: WebPageCacheLocator | null = null,
    private readonly localModeProbe: WebPageExecutionModeProbe | null = null,
  ) { super(); }

  getName(): string { return 'open_web_page'; }
  getDescription(): string {
    return '打开指定 URL 对应的网页，提取正文内容并以 Markdown 格式返回。帮助 Agent 获取外部网页的详细内容。引用本工具结果时使用 [^n^] 标记（编号规则见系统提示词引用规范；只在被支撑的句末插标记，不要在回复里写 URL 或 `[^n^]: 链接` 脚注定义行，来源列表由系统自动生成）。';
  }
  getToolPrompt(): string | null {
    return `## open_web_page 工具使用指南

- open_web_page 用于打开指定 URL 并获取网页的 Markdown 格式正文内容。
- 当需要阅读某篇具体文章、文档页面、API 参考等网页的详细内容时使用。
- 网页内容会经过正文提取（去除导航栏、广告等干扰内容）后转为 Markdown。
- 如果页面需要 JavaScript 渲染（SPA 应用），提取的内容可能不完整。
- 建议配合 web_search 使用：先用 web_search 发现相关页面，再用 open_web_page 获取详情。
- 正文超过输出上限、或目标页面原始响应超过抓取上限时，返回的 JSON 里 truncated=true，并在 message 说明截断情况。
  正文超限且完整内容成功落盘时，full_content_file 会给出文件路径；此时不要重新抓取同一网页，
  用 read_file（可传 offset/limit 分页）或 grep_search 读取该文件获取被截断的部分。
`;
  }
  getInputSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: { url: { type: 'string', description: '目标网页 URL（需包含协议，如 https://...）' } },
      required: ['url'],
    };
  }
  getOutputSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: {
        url: { type: 'string' },
        title: { type: 'string' },
        content: { type: 'string' },
        content_length: { type: 'integer' },
        truncated: { type: 'boolean' },
        full_content_file: { type: 'string', description: '仅「正文超过输出上限且成功落盘」时存在：抽取后完整正文的文件路径' },
        message: { type: 'string', description: '仅 truncated=true 时存在：截断原因与后续读取方式（原始响应截断时可能没有完整文件可读）' },
      },
    };
  }

  protected async executeWithUser(
    argumentsJson: string,
    sessionId: number | null,
    userId: number | null,
    _workspace: string | null,
  ): Promise<string> {
    let url: string;
    try {
      const args = this.parseArgsOrError(argumentsJson);
      url = asText(args.url) ?? '';
      if (!url.trim()) return errorJson('URL 不能为空', '');
    } catch (e) {
      return errorJson('参数解析失败：' + (e as Error).message, '');
    }
    const lower = url.toLowerCase();
    if (!lower.startsWith('http://') && !lower.startsWith('https://')) {
      return errorJson('不支持的协议，仅支持 http:// 和 https://', url);
    }
    return this.fetchAndExtract(url, sessionId, userId);
  }

  /**
   * 抓取并抽取正文。超过 maxOutputLength 时截断返回，同时把完整内容落到 runtime 目录，
   * 让 Agent 用 read_file / grep_search 按需回读，避免「截断即丢失」。
   */
  private async fetchAndExtract(url: string, sessionId: number | null, userId: number | null): Promise<string> {
    try {
      const { html, contentType, rawTruncated } = await fetchHtml(url, this.webPage);
      if (contentType && !contentType.includes('text/html') && contentType.trim() !== '') {
        return errorJson('不支持的内容类型：' + contentType + '，仅支持 text/html', url);
      }
      const extracted = this.extract(html, url);
      const fullContent = extracted.content;
      const outputTruncated = fullContent.length > this.webPage.maxOutputLength;
      const truncated = rawTruncated || outputTruncated;
      let content = outputTruncated ? fullContent.slice(0, this.webPage.maxOutputLength) : fullContent;
      let fullContentFile: string | null = null;
      const messages: string[] = [];
      if (outputTruncated) {
        fullContentFile = await this.writeFullContent(userId, sessionId, url, extracted.title, fullContent);
        content += TRUNCATION_NOTICE;
        messages.push(fullContentFile != null
          ? `网页正文超过 ${this.webPage.maxOutputLength} 字符，已截断。完整内容已保存到 ${fullContentFile}，`
            + '如需被截断部分，请用 read_file（可传 offset/limit 分页）或 grep_search 读取该文件，不要重新抓取。'
          : `网页正文超过 ${this.webPage.maxOutputLength} 字符，已截断，且完整内容未能落盘，被截断部分本次不可恢复。`);
      }
      if (rawTruncated) {
        if (!outputTruncated) content += RAW_TRUNCATION_NOTICE;
        messages.push(`目标页面原始响应超过 ${this.webPage.maxRawBytes} 字节，已截断，`
          + (outputTruncated
            ? '已落盘的完整内容也可能缺失原文后半段，解读时请注意。'
            : '抽取出的正文可能不完整，请勿当作全文。'));
      }
      const message = messages.length > 0 ? messages.join(' ') : null;
      return toJson({
        url,
        title: extracted.title,
        content,
        content_length: content.length,
        truncated,
        ...(truncated && fullContentFile != null ? { full_content_file: fullContentFile } : {}),
        ...(truncated ? { message } : {}),
      });
    } catch (e) {
      harnessLog('error', 'OpenWebPageTool failed', e);
      return errorJson((e as Error).message, url);
    }
  }

  /**
   * LOCAL 模式不落盘：全文落在服务端磁盘，而 LOCAL 会话的 read_file 在桌面端执行，
   * 拿到服务端路径也永远读不到，反而把模型引进「读不到又禁止重抓」的死路；
   * 此时返回 null 走「未能落盘」文案分支。写盘失败只告警，不阻断主流程。
   */
  private async writeFullContent(
    userId: number | null,
    sessionId: number | null,
    url: string,
    title: string,
    fullContent: string,
  ): Promise<string | null> {
    if (this.cacheLocator == null || userId == null || sessionId == null) return null;
    if (this.localModeProbe != null) {
      try {
        if (await this.localModeProbe(sessionId)) return null;
      } catch (e) {
        harnessLog('warn', `Failed to probe execution mode for web page cache: sessionId=${sessionId}`, e);
        return null;
      }
    }
    try {
      const dir = this.cacheLocator.resolveWebPageCacheDir(userId, sessionId);
      mkdirSync(dir, { recursive: true });
      // 文件名带 URL 标识：Agent 可按需检索，也便于人工排查来源。
      const stem = urlSlug(url) || 'page';
      const finalPath = join(dir, `${stem}.md`);
      const header = `<!-- source: ${url} -->\n<!-- title: ${title} -->\n<!-- full_length: ${fullContent.length} -->\n\n`;
      writeFileSync(finalPath, header + fullContent, 'utf8');
      return finalPath;
    } catch (e) {
      harnessLog('warn', `Failed to write full web page content: sessionId=${sessionId}, url=${url}`, e);
      return null;
    }
  }

  extract(html: string, url: string): { title: string; content: string } {
    const wechat = extractWechat(html);
    if (wechat) {
      return { title: extractOgTitle(html) || url, content: this.turndown.turndown(wechat) };
    }
    try {
      const dom = new JSDOM(html, { url });
      const article = new Readability(dom.window.document).parse();
      if (article?.content) {
        return {
          title: article.title || extractOgTitle(html) || url,
          content: this.turndown.turndown(article.content),
        };
      }
    } catch (e) {
      harnessLog('debug', 'Readability failed, falling back', e);
    }
    return { title: extractOgTitle(html) || url, content: this.turndown.turndown(html) };
  }
}

function extractWechat(html: string): string | null {
  const m = html.match(WECHAT_JS_CONTENT_PATTERN) ?? html.match(WECHAT_RICH_MEDIA_PATTERN);
  return m ? m[1] : null;
}

function extractOgTitle(html: string): string {
  const m = html.match(OG_TITLE_PATTERN) ?? html.match(OG_TITLE_ALT_PATTERN);
  return m ? decodeHtml(m[1]) : '';
}

function decodeHtml(s: string): string {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
}

function errorJson(message: string, url: string): string {
  return toJson({ error: message, url });
}

/**
 * 由 URL 生成稳定简短的文件名主干（host + 路径末段 + URL 短哈希）：
 * 同一 URL 反复抓取哈希一致，覆盖同一文件；不同 URL 哈希不同，不互相覆盖。
 * 主干（host + 末段）只服务人工排查可读性，唯一性由哈希保证。
 */
function urlSlug(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return '';
  }
  const seg = u.pathname.split('/').filter(Boolean).pop() ?? '';
  const base = (seg.replace(/\.[a-z0-9]{1,8}$/i, '') || u.hostname.replace(/^www\./, ''))
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  // URL 短哈希保证不同 URL 不碰撞（8 hex = 32bit，会话级抓取量下碰撞概率可忽略）
  const hash = createHash('sha1').update(u.toString()).digest('hex').slice(0, 8);
  return base !== '' ? `${base}-${hash}` : `page-${hash}`;
}

const MAX_REDIRECTS = 5;

function isWechatHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'weixin.qq.com' || host.endsWith('.weixin.qq.com');
}

function fetchHtml(
  url: string,
  cfg: WebPageConfig,
  redirects = 0,
): Promise<{ html: string; contentType: string; rawTruncated: boolean }> {
  return new Promise((resolve, reject) => {
    if (redirects > MAX_REDIRECTS) {
      reject(new Error('重定向次数过多'));
      return;
    }
    let settled = false;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (
      err: Error | null,
      value?: { html: string; contentType: string; rawTruncated: boolean },
    ) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value!);
    };

    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      hostname: u.hostname,
      port: u.port ? Number(u.port) : undefined,
      path: `${u.pathname}${u.search}`,
      method: 'GET',
      family: isWechatHost(u.hostname) ? 4 : undefined,
      headers: {
        'User-Agent': cfg.userAgent,
        Accept: 'text/html,application/xhtml+xml',
      },
    }, (res) => {
      if (connectTimer) clearTimeout(connectTimer);
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      if (status >= 300 && status < 400 && location) {
        res.resume();
        const next = new URL(location, url).toString();
        fetchHtml(next, cfg, redirects + 1).then(
          (value) => finish(null, value),
          (err: Error) => finish(err),
        );
        return;
      }

      const chunks: Buffer[] = [];
      let size = 0;
      let rawTruncated = false;
      const readTimer = setTimeout(() => {
        req.destroy();
        finish(new Error('请求超时，目标网站无响应'));
      }, cfg.readTimeout);

      const complete = () => {
        clearTimeout(readTimer);
        if (status < 200 || status >= 300) {
          finish(new Error(`HTTP ${status}：请求失败`));
          return;
        }
        finish(null, {
          html: Buffer.concat(chunks).toString('utf8'),
          contentType: String(res.headers['content-type'] ?? ''),
          rawTruncated,
        });
      };

      res.on('data', (chunk: Buffer) => {
        const room = cfg.maxRawBytes - size;
        if (room <= 0) {
          // 已经读满上限又收到新数据：响应被截断
          rawTruncated = true;
          res.destroy();
          complete();
          return;
        }
        if (chunk.length >= room) {
          chunks.push(chunk.subarray(0, room));
          size = cfg.maxRawBytes;
          // 恰好读满时先不判定，等下一个 data（说明还有内容）或 end（说明刚好读完）
          if (chunk.length > room) {
            rawTruncated = true;
            res.destroy();
            complete();
          }
          return;
        }
        chunks.push(chunk);
        size += chunk.length;
      });
      res.on('end', complete);
      res.on('error', (err) => {
        clearTimeout(readTimer);
        if (size >= cfg.maxRawBytes) {
          complete();
          return;
        }
        finish(err);
      });
    });

    connectTimer = setTimeout(() => {
      req.destroy();
      finish(new Error('请求超时，目标网站无响应'));
    }, cfg.connectTimeout);

    req.on('error', (err) => finish(err));
    req.end();
  });
}
