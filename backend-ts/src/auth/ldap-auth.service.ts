import { Client } from 'ldapts';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { JwtService } from '../crypto/jwt.service.js';
import { hasText } from '../common/case.js';
import type { LdapSettings } from '../settings/types.js';
import type { LoginVO, User, UserRepository, UserRoleRepository } from '../user/types.js';
import type { DefaultUserAvatarFactory } from '../user/default-avatar.js';
import { UserService } from '../user/user.service.js';
import { formatNow } from './auth.service.js';
import { errorText } from '../common/errors.js';

export class LdapAuthService {
  constructor(
    private readonly userRepo: UserRepository,
    private readonly userRoleRepo: UserRoleRepository,
    private readonly jwtService: JwtService,
    private readonly getConfig: () => Promise<LdapSettings>,
    /** 首次建号没有头像时生成默认头像，缺省不生成。 */
    private readonly defaultAvatar?: DefaultUserAvatarFactory,
  ) {}

  async isConfigured(): Promise<boolean> {
    const cfg = await this.getConfig();
    return cfg.enabled && hasText(cfg.url);
  }

  async authenticate(username: string, password: string): Promise<LoginVO> {
    const cfg = await this.getConfig();
    if (!(cfg.enabled && hasText(cfg.url))) {
      throw new BusinessException(5003, 'LDAP 未配置');
    }
    const admin = new Client({ url: cfg.url });
    try {
      await admin.bind(cfg.userDn, cfg.password);
      const searchBase = `${cfg.userSearchBase},${cfg.baseDn}`;
      const { searchEntries } = await admin.search(searchBase, {
        scope: 'sub',
        filter: `(sAMAccountName=${escapeFilter(username)})`,
        attributes: ['dn', 'cn', 'mail'],
      });
      await admin.unbind();
      if (searchEntries.length === 0) {
        throw new BusinessException(5004, 'LDAP 用户不存在');
      }
      const entry = searchEntries[0];
      const userDnPath = String(entry.dn);
      const userClient = new Client({ url: cfg.url });
      try {
        await userClient.bind(userDnPath, password);
        const displayName = attr(entry, 'cn') ?? username;
        const email = attr(entry, 'mail');
        let user = await this.userRepo.findByUsername(username);
        if (!user) {
          user = {
            username,
            displayName,
            email,
            status: 1,
          };
          const avatarUrl = this.defaultAvatar?.(username, displayName);
          if (avatarUrl !== undefined) user.avatarUrl = avatarUrl;
          await this.userRepo.insert(user);
          await this.userRoleRepo.insert({ userId: user.id!, roleId: 2 });
        } else {
          if (user.status != null && user.status === 0) {
            throw new BusinessException(ErrorCode.ACCOUNT_DISABLED);
          }
          user.displayName = displayName;
          user.email = email;
          user.lastLoginAt = formatNow();
          await this.userRepo.updateById(user);
        }
        return {
          accessToken: this.jwtService.generateToken(user.id!, user.username),
          refreshToken: this.jwtService.generateRefreshToken(user.id!, user.username),
          expiresIn: 86400,
          user: {
            id: user.id,
            username: user.username,
            displayName: user.displayName,
            email: user.email,
            avatarUrl: user.avatarUrl,
            authSource: UserService.resolveAuthSource(user),
          },
        };
      } finally {
        try {
          await userClient.unbind();
        } catch {
          /* ignore */
        }
      }
    } catch (e) {
      if (e instanceof BusinessException) {
        throw e;
      }
      console.error(`LDAP authentication failed for user: ${username}`, e);
      throw new BusinessException(5004, `LDAP 认证失败: ${errorText(e)}`);
    }
  }
}

function attr(entry: Record<string, unknown>, name: string): string | undefined {
  const v = entry[name];
  if (Array.isArray(v)) {
    return v[0] != null ? String(v[0]) : undefined;
  }
  return v != null ? String(v) : undefined;
}

function escapeFilter(value: string): string {
  return value.replace(/[\\*()\0]/g, (c) => {
    const map: Record<string, string> = { '\\': '\\5c', '*': '\\2a', '(': '\\28', ')': '\\29', '\0': '\\00' };
    return map[c] ?? c;
  });
}
