import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { handleError } from '../common/http-error.js';
import { encryptAesCbc } from '../crypto/aes-cbc.js';
import type { Db } from '../db/db.js';
import { GitCredentialService } from './git-credential.service.js';
import { registerAdminGitCredentialRoutes, registerGitCredentialRoutes } from './git-credential.routes.js';

const secret = 'git-secret-key-for-tests';
const plain = 'ghp_super_secret_token';

function makeApp() {
  const db = {
    query: vi.fn(async () => [{
      id: 1,
      userId: 3,
      domain: 'github.com',
      accessToken: encryptAesCbc(plain, secret),
      description: '个人',
      createdAt: '2026-10-21 11:21:00',
      updatedAt: '2026-10-21 11:21:00',
    }]),
    queryOne: vi.fn(),
    insert: vi.fn(),
    updateById: vi.fn(),
    execute: vi.fn(),
  } as unknown as Db;
  const service = new GitCredentialService(db, secret);
  const fastify = Fastify();
  fastify.setErrorHandler(handleError);
  fastify.addHook('preHandler', (req, _reply, done) => {
    (req as unknown as { userId: number }).userId = 3;
    done();
  });
  registerGitCredentialRoutes(fastify, service);
  registerAdminGitCredentialRoutes(fastify, {
    gitCredentialService: service,
    permissionService: { hasPermission: vi.fn(async () => true) },
  });
  return { fastify };
}

describe('git credential routes token hint', () => {
  it('个人列表回前 4 位和后 4 位，不回明文', async () => {
    const { fastify } = makeApp();
    const res = await fastify.inject({ method: 'GET', url: '/v1/user/git-credentials' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: Array<{ accessToken: string; domain: string }> };
    expect(body.data[0]?.accessToken).toBe('ghp_****oken');
    expect(body.data[0]?.domain).toBe('github.com');
    expect(res.body).not.toContain(plain);
    expect(res.body).not.toContain('super_secret');
    await fastify.close();
  });

  it('管理端查看他人凭证同样只回前后缀，不回明文', async () => {
    const { fastify } = makeApp();
    const res = await fastify.inject({ method: 'GET', url: '/v1/admin/users/3/git-credentials' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data: Array<{ accessToken: string }> };
    expect(body.data[0]?.accessToken).toBe('ghp_****oken');
    expect(res.body).not.toContain(plain);
    expect(res.body).not.toContain('super_secret');
    await fastify.close();
  });
});
