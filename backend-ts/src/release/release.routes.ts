import '@fastify/multipart';
import type { FastifyInstance } from 'fastify';
import { BusinessException } from '../common/business-exception.js';
import { bodyOf, queryMap } from '../common/request.js';
import { requireRequestPermission, sendOk } from '../common/http-error.js';
import { ErrorCode } from '../common/error-code.js';
import type { JwtService } from '../crypto/jwt.service.js';
import type { ReleaseService } from './release.service.js';

const PERMISSION = 'release:write';

export interface ReleaseRouteDeps {
  jwt: JwtService;
  release: ReleaseService;
  permissionService: { hasPermission(userId: number, code: string): Promise<boolean> };
}

interface CommitBody {
  token?: unknown;
}

/**
 * 客户端发布工作台管理端点。两阶段：stage 流式暂存（不进公开静态树）→ commit
 * 校验清单 sha512 后「安装包先、清单最后」落位。全部在 /v1/admin 前缀下，自动审计。
 */
export function registerReleaseRoutes(app: FastifyInstance, deps: ReleaseRouteDeps): void {
  app.get('/v1/admin/releases', async (req, reply) => {
    await requireRequestPermission(deps.permissionService, req, PERMISSION);
    sendOk(reply, deps.release.list());
  });

  // 追加会话用 query.token；multipart 里的标量字段顺序不可控，放 query 更稳。
  app.post('/v1/admin/releases/stage', async (req, reply) => {
    await requireRequestPermission(deps.permissionService, req, PERMISSION);
    const queryToken = queryMap(req).token;
    let token: string | null = queryToken && queryToken.length > 0 ? queryToken : null;
    try {
      for await (const part of req.parts()) {
        if (part.type !== 'file') continue;
        if (part.fieldname !== 'files' && part.fieldname !== 'file') continue;
        if (token == null) token = deps.release.createStage();
        await deps.release.stageFile(token, part.filename ?? '', part.file);
      }
    } catch (err) {
      if (err instanceof BusinessException) throw err;
      // 真实原因必须可见：axios 误用 json 头传 FormData、请求中断等都在 message 里
      console.error(`[release] stage failed:`, err);
      throw new BusinessException(
        ErrorCode.RELEASE_PUBLISH_FAILED,
        `上传失败：${err instanceof Error ? err.message : '未知错误'}`,
      );
    }
    if (token == null) throw new BusinessException(ErrorCode.PARAM_INVALID, '没有收到任何文件');
    sendOk(reply, { token, files: deps.release.listStaged(token) });
  });

  app.post('/v1/admin/releases/commit', async (req, reply) => {
    await requireRequestPermission(deps.permissionService, req, PERMISSION);
    const body = bodyOf<CommitBody>(req);
    if (typeof body.token !== 'string' || body.token.length === 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '缺少暂存令牌 token');
    }
    sendOk(reply, await deps.release.commit(body.token));
  });

  app.delete('/v1/admin/releases/stage/:token', async (req, reply) => {
    await requireRequestPermission(deps.permissionService, req, PERMISSION);
    deps.release.cancelStage((req.params as { token: string }).token ?? '');
    sendOk(reply, { canceled: true });
  });

  app.delete('/v1/admin/releases/:name', async (req, reply) => {
    await requireRequestPermission(deps.permissionService, req, PERMISSION);
    deps.release.remove((req.params as { name: string }).name ?? '');
    sendOk(reply, { deleted: true });
  });
}
