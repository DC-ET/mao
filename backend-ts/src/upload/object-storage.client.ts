import { createReadStream } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { Readable } from 'node:stream';
import { signCosRequest, signObsRequest, signOssRequest } from './storage-signer.js';
import type { CosSettings, ObsSettings, OssSettings } from '../settings/types.js';

export type ObjectStorageProvider = 'oss' | 'cos' | 'obs';
export type ObjectStorageConfig = OssSettings | CosSettings | ObsSettings;
export type ObjectStorageErrorKind = 'not-found' | 'auth' | 'network' | 'too-large' | 'response';

export class ObjectStorageError extends Error {
  constructor(
    message: string,
    readonly kind: ObjectStorageErrorKind,
    readonly status?: number,
    readonly contentRange?: string | null,
  ) {
    super(message);
    this.name = 'ObjectStorageError';
  }
}

export interface ObjectGetResponse {
  stream: Readable;
  size: number | null;
  status: number;
  contentRange: string | null;
  acceptRanges: string | null;
}

const PRESIGN_EXPIRES_SECONDS = 120;
const CONNECT_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 60_000;
/** 必须短于 lifecycle 30 分钟租约，保证 stale 重领时没有旧请求仍在写。 */
const PUT_DEADLINE_MS = 5 * 60_000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function responseError(status: number): ObjectStorageError {
  const kind = status === 404 ? 'not-found' : status === 401 || status === 403 ? 'auth' : 'response';
  return new ObjectStorageError(`对象存储返回 ${status}`, kind, status);
}

/** 三朵云共用的服务端对象读写；签名 URL 只在单次请求内使用，绝不返回浏览器。 */
export class ObjectStorageClient {
  async putFile(
    storage: ObjectStorageProvider,
    cfg: ObjectStorageConfig,
    key: string,
    filePath: string,
    mime: string,
    size: number,
  ): Promise<void> {
    const url = this.sign(storage, cfg, 'PUT', key, mime);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve();
      };
      const u = new URL(url);
      const lib = u.protocol === 'https:' ? https : http;
      const req = lib.request(u, {
        method: 'PUT',
        headers: { 'Content-Type': mime, 'Content-Length': String(size) },
      }, (res) => {
        res.resume();
        res.on('error', (error) => finish(error));
        res.on('end', () => {
          const status = res.statusCode ?? 500;
          if (status >= 200 && status < 300) finish();
          else finish(responseError(status));
        });
      });
      // 总时限覆盖连接 + 上传 + 响应全过程；连接成功后只放宽空闲超时，不能清掉绝对期限。
      const deadline = setTimeout(() => req.destroy(new Error('对象存储写入超过总时限')), PUT_DEADLINE_MS);
      const useIdleTimeout = () => req.setTimeout(IDLE_TIMEOUT_MS, () => req.destroy(new Error('对象存储写入超时，长时间无进展')));
      req.once('socket', (socket) => {
        if (socket.connecting) socket.once('connect', useIdleTimeout);
        else useIdleTimeout();
      });
      req.setTimeout(CONNECT_TIMEOUT_MS, () => req.destroy(new Error('对象存储写入连接超时')));
      req.on('error', (error) => finish(error));
      const src = createReadStream(filePath);
      src.on('error', (error) => {
        req.destroy();
        finish(error);
      });
      req.on('close', () => {
        clearTimeout(deadline);
        src.destroy();
      });
      src.pipe(req);
    });
  }

  async openObjectGet(
    storage: ObjectStorageProvider,
    cfg: ObjectStorageConfig,
    key: string,
    range?: string | null,
  ): Promise<ObjectGetResponse> {
    const url = this.sign(storage, cfg, 'GET', key, null);
    return new Promise<ObjectGetResponse>((resolve, reject) => {
      let settled = false;
      const finish = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      const u = new URL(url);
      const lib = u.protocol === 'https:' ? https : http;
      const req = lib.request(u, {
        method: 'GET',
        headers: range != null ? { Range: range } : {},
      }, (res) => {
        const status = res.statusCode ?? 500;
        if (status === 404) {
          res.resume();
          finish(responseError(status));
          return;
        }
        if (status !== 200 && status !== 206) {
          res.resume();
          const contentRange = typeof res.headers['content-range'] === 'string' ? res.headers['content-range'] : null;
          finish(new ObjectStorageError(`对象存储返回 ${status}`, 'response', status, contentRange));
          return;
        }
        req.setTimeout(IDLE_TIMEOUT_MS, () => res.destroy(new Error('对象存储读取超时')));
        const lengthHeader = res.headers['content-length'];
        const length = typeof lengthHeader === 'string' && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : null;
        const contentRange = typeof res.headers['content-range'] === 'string' ? res.headers['content-range'] : null;
        const acceptRanges = typeof res.headers['accept-ranges'] === 'string' ? res.headers['accept-ranges'] : null;
        settled = true;
        resolve({ stream: res, size: length, status, contentRange, acceptRanges });
      });
      req.setTimeout(CONNECT_TIMEOUT_MS, () => req.destroy(new Error('对象存储读取连接超时')));
      req.on('error', finish);
      req.end();
    });
  }

  async getObjectBuffer(
    storage: ObjectStorageProvider,
    cfg: ObjectStorageConfig,
    key: string,
    maxBytes: number,
  ): Promise<Buffer> {
    const opened = await this.openObjectGet(storage, cfg, key);
    if (opened.size != null && opened.size > maxBytes) {
      opened.stream.destroy();
      throw new ObjectStorageError('归档对象超过读取上限', 'too-large');
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of opened.stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > maxBytes) {
        throw new ObjectStorageError('归档对象超过读取上限', 'too-large');
      }
      chunks.push(buffer);
    }
    return Buffer.concat(chunks);
  }

  async deleteObject(storage: ObjectStorageProvider, cfg: ObjectStorageConfig, key: string): Promise<void> {
    const url = this.sign(storage, cfg, 'DELETE', key, null);
    const response = await fetch(url, { method: 'DELETE', signal: AbortSignal.timeout(IDLE_TIMEOUT_MS) });
    if (response.status === 404) return;
    if (response.status < 200 || response.status >= 300) throw responseError(response.status);
  }

  private sign(
    storage: ObjectStorageProvider,
    cfg: ObjectStorageConfig,
    method: 'PUT' | 'GET' | 'DELETE',
    key: string,
    contentType: string | null,
  ): string {
    const now = Date.now();
    if (storage === 'oss') {
      return signOssRequest(cfg as OssSettings, method, key, PRESIGN_EXPIRES_SECONDS, now, contentType).uploadUrl;
    }
    if (storage === 'cos') {
      return signCosRequest(cfg as CosSettings, method, key, PRESIGN_EXPIRES_SECONDS, now).uploadUrl;
    }
    return signObsRequest(cfg as ObsSettings, method, key, PRESIGN_EXPIRES_SECONDS, now, contentType ?? '').uploadUrl;
  }
}

export function joinObjectKey(prefix: string, name: string): string {
  return `${prefix.replace(/\/+$/, '')}/${name.replace(/^\/+/, '')}`;
}

export function isObjectNotFound(error: unknown): boolean {
  return error instanceof ObjectStorageError && error.kind === 'not-found';
}

export { errorText as objectStorageErrorText };
