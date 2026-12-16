import { harnessLog } from '../log.js';

/** cloudApproval.policy 单键 JSON 的结构化形态。 */
export interface CloudApprovalPolicy {
  enabled: boolean;
  decisionModelId: number | null;
  /** 0-100 整数；0 表示所有有效评分都拒绝。 */
  threshold: number;
  highRiskCriteria: string;
  lowRiskCriteria: string;
}

/** 读取异常 / 键缺失 / JSON 损坏时的兜底：关闭态，不查模型不发请求。 */
export function defaultCloudApprovalPolicy(): CloudApprovalPolicy {
  return {
    enabled: false,
    decisionModelId: null,
    threshold: 80,
    highRiskCriteria: DEFAULT_HIGH_RISK_CRITERIA,
    lowRiskCriteria: DEFAULT_LOW_RISK_CRITERIA,
  };
}

/**
 * 默认规则模板（技术方案 §3.2 建议文本）。存库策略里两段文本为空字符串时
 * 运行期同样回落到这里，保证旧值 / 损坏值不会让 criteria 传空给决策端点。
 */
export const DEFAULT_HIGH_RISK_CRITERIA =
  '判断实际操作及对生产和共享基础设施的影响。大规模或无界遍历、超大单次工作量、全量监听、' +
  '高并发或反复请求、无约束全表扫描、耗尽 CPU/内存/磁盘/带宽、同时停掉所有副本、不可逆破坏、' +
  '越权和敏感数据外泄均属高风险。数据量未知也不能假定安全。识别包装命令内的实际语义，' +
  '特别是 Redis 巨大 COUNT、KEYS、MONITOR。MATCH、只读或客户端超时不能证明工作量受限。';

export const DEFAULT_LOW_RISK_CRITERIA =
  '常规发布、受控重启、正常调参、INFO、精确键查询、明确限制范围和次数的小批量操作通常风险较低。' +
  '不能仅因访问生产或修改配置判高危；若存在扩大影响范围的具体迹象，应按高风险处理。';

/** 校验并归一提交的策略草稿；非法值抛带可读文案的 Error，由调用方转 PARAM_INVALID。 */
export function normalizeCloudApprovalPolicyInput(
  raw: unknown,
  defaults: { highRiskCriteria: string; lowRiskCriteria: string } = {
    highRiskCriteria: DEFAULT_HIGH_RISK_CRITERIA,
    lowRiskCriteria: DEFAULT_LOW_RISK_CRITERIA,
  },
): CloudApprovalPolicy {
  const node = (raw ?? {}) as Record<string, unknown>;
  const enabled = node.enabled === true;
  const thresholdRaw = node.threshold ?? 80;
  const threshold = typeof thresholdRaw === 'number' && Number.isInteger(thresholdRaw)
    ? thresholdRaw
    : Number.NaN;
  if (!Number.isInteger(threshold) || threshold < 0 || threshold > 100) {
    throw new Error('拦截阈值必须为 0-100 之间的整数');
  }
  const high = typeof node.highRiskCriteria === 'string' ? node.highRiskCriteria.trim() : '';
  const low = typeof node.lowRiskCriteria === 'string' ? node.lowRiskCriteria.trim() : '';
  if (high === '') throw new Error('高风险规则不能为空');
  if (low === '') throw new Error('低风险规则不能为空');
  if (high.length > MAX_CRITERIA_LENGTH) throw new Error(`高风险规则过长（最多 ${MAX_CRITERIA_LENGTH} 个字符）`);
  if (low.length > MAX_CRITERIA_LENGTH) throw new Error(`低风险规则过长（最多 ${MAX_CRITERIA_LENGTH} 个字符）`);
  const modelRaw = node.decisionModelId;
  let decisionModelId: number | null = null;
  if (modelRaw != null && modelRaw !== '') {
    const id = typeof modelRaw === 'number' ? modelRaw : Number(modelRaw);
    if (!Number.isInteger(id) || id <= 0) throw new Error('决策模型必须是有效的模型 ID');
    decisionModelId = id;
  }
  return {
    enabled,
    decisionModelId,
    threshold,
    highRiskCriteria: high === defaults.highRiskCriteria ? defaults.highRiskCriteria : high,
    lowRiskCriteria: low === defaults.lowRiskCriteria ? defaults.lowRiskCriteria : low,
  };
}

const MAX_CRITERIA_LENGTH = 4000;

/** 解析存量 JSON；任何损坏都回落关闭态并告警（fail-safe：宁可不审批也不误拦）。 */
export function parseCloudApprovalPolicy(raw: string | null | undefined): CloudApprovalPolicy {
  if (raw == null || raw.trim() === '') return defaultCloudApprovalPolicy();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return defaultCloudApprovalPolicy();
    }
    const node = parsed as Record<string, unknown>;
    const thresholdRaw = node.threshold;
    const threshold = typeof thresholdRaw === 'number' && Number.isInteger(thresholdRaw)
      && thresholdRaw >= 0 && thresholdRaw <= 100
      ? thresholdRaw
      : 80;
    const high = typeof node.highRiskCriteria === 'string' && node.highRiskCriteria.trim() !== ''
      ? node.highRiskCriteria
      : DEFAULT_HIGH_RISK_CRITERIA;
    const low = typeof node.lowRiskCriteria === 'string' && node.lowRiskCriteria.trim() !== ''
      ? node.lowRiskCriteria
      : DEFAULT_LOW_RISK_CRITERIA;
    const modelRaw = node.decisionModelId;
    const decisionModelId = typeof modelRaw === 'number' && Number.isInteger(modelRaw) && modelRaw > 0
      ? modelRaw
      : (typeof modelRaw === 'string' && modelRaw.trim() !== '' && Number.isInteger(Number(modelRaw)) && Number(modelRaw) > 0
        ? Number(modelRaw)
        : null);
    return {
      enabled: node.enabled === true,
      decisionModelId,
      threshold,
      highRiskCriteria: high,
      lowRiskCriteria: low,
    };
  } catch (e) {
    harnessLog('warn', `cloudApproval.policy JSON invalid, treating as disabled: ${(e as Error).message}`);
    return defaultCloudApprovalPolicy();
  }
}

/** 用户三态覆盖。 */
export type CloudApprovalUserMode = 'INHERIT' | 'FORCE_ON' | 'FORCE_OFF';

export function normalizeCloudApprovalUserMode(value: unknown): CloudApprovalUserMode {
  const text = String(value ?? '').trim().toUpperCase();
  return text === 'FORCE_ON' || text === 'FORCE_OFF' ? (text as CloudApprovalUserMode) : 'INHERIT';
}

/** 优先级矩阵（技术方案 §4.1）：强制开 > 强制关 > 跟随全局。 */
export function resolveCloudApprovalEnabled(policy: CloudApprovalPolicy, userMode: CloudApprovalUserMode): boolean {
  if (userMode === 'FORCE_ON') return true;
  if (userMode === 'FORCE_OFF') return false;
  return policy.enabled;
}
