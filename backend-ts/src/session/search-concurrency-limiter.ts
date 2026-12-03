import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';

/**
 * 会话搜索的进程内并发闸门：搜索是只读操作，但不允许慢查询占满共享连接池。
 * 同一 key（同一用户，或管理端同一次查询身份）最多 3 个在途搜索；全进程合计 5，
 * 留出余量，避免单个用户占满 3 个后其他用户完全无法搜索。
 * 多实例部署时每实例独立计数；MySQL MAX_EXECUTION_TIME 仍是每条查询的服务端硬上限。
 */
export class SearchConcurrencyLimiter {
  private active = 0;
  private readonly activeByKey = new Map<string, number>();

  constructor(
    private readonly globalLimit: number = 5,
    private readonly perKeyLimit: number = 3,
  ) {}

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const keyActive = this.activeByKey.get(key) ?? 0;
    if (this.active >= this.globalLimit || keyActive >= this.perKeyLimit) {
      throw new BusinessException(ErrorCode.SEARCH_BUSY);
    }
    this.active += 1;
    this.activeByKey.set(key, keyActive + 1);
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = (this.activeByKey.get(key) ?? 1) - 1;
      if (next <= 0) this.activeByKey.delete(key);
      else this.activeByKey.set(key, next);
    }
  }
}
