import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { clipByCodePoints } from '../common/utf8.js';
import type {
  TaskPanelPreferenceSaveState,
  TaskPanelPreferenceStateWithVersion,
  UserTaskPanelPreference,
  UserTaskPanelPreferenceRepository,
} from './types.js';

/** 保存时 version 不匹配：别的端刚写过这行，客户端应重取后合并再保存。 */
export class TaskPanelPreferenceConflictException extends BusinessException {
  constructor() {
    super(ErrorCode.PREFERENCE_CONFLICT);
  }
}

export class UserTaskPanelPreferenceService {
  constructor(private readonly preferenceRepo: UserTaskPanelPreferenceRepository) {}

  async get(userId: number): Promise<TaskPanelPreferenceStateWithVersion> {
    const row = await this.preferenceRepo.findByUserId(userId);
    if (row == null) {
      return emptyState();
    }
    return {
      groupAliases: parseStringMap(row.groupAliases),
      groupAvatars: parseStringMap(row.groupAvatars),
      foldedGroups: parseStringList(row.foldedGroups),
      version: Number(row.version ?? 0),
    };
  }

  /**
   * 保存任务面板偏好。
   *
   * 带 `expectedVersion` 时走乐观锁：若这期间别的端已写过同一行，抛冲突异常而不是
   * 用旧快照覆盖（读-改-整行写本身不是原子的，没有版本号就只能靠 last-write-wins）。
   */
  async save(userId: number, state: TaskPanelPreferenceSaveState): Promise<TaskPanelPreferenceStateWithVersion> {
    const normalized = normalize(state);
    const row = await this.preferenceRepo.findByUserId(userId);
    // 旧客户端不传 groupAliases / groupAvatars / foldedGroups（undefined）时保留已有值；显式传 {} / [] 才是清空。
    const aliasesJson =
      normalized.groupAliases !== undefined
        ? writeStringMap(normalized.groupAliases)
        : (row?.groupAliases != null ? row.groupAliases : writeStringMap({}));
    const avatarsJson =
      normalized.groupAvatars !== undefined
        ? writeStringMap(normalized.groupAvatars)
        : (row?.groupAvatars != null ? row.groupAvatars : writeStringMap({}));
    const foldedJson =
      normalized.foldedGroups !== undefined
        ? writeStringList(normalized.foldedGroups)
        : (row?.foldedGroups != null ? row.foldedGroups : writeStringList([]));
    const expectedVersion = state.expectedVersion == null ? null : Number(state.expectedVersion);
    const saved: TaskPanelPreferenceStateWithVersion = {
      groupAliases: parseStringMap(aliasesJson),
      groupAvatars: parseStringMap(avatarsJson),
      foldedGroups: parseStringList(foldedJson),
      version: 0,
    };
    if (row == null) {
      // 空表语义版本为 0：客户端带非 0 期望版本说明它基于一份已存在的行（或行在并发中被删），
      // 此时继续 INSERT 等于用过期快照覆盖别端先行写入，必须按冲突处理让客户端重取合并。
      if (expectedVersion != null && expectedVersion !== 0) {
        throw new TaskPanelPreferenceConflictException();
      }
      const created: UserTaskPanelPreference = {
        userId,
        groupAliases: aliasesJson,
        groupAvatars: avatarsJson,
        foldedGroups: foldedJson,
        version: 0,
      };
      try {
        await this.preferenceRepo.insert(created);
      } catch (error) {
        // 并发首存：双端都读到 null、都走 INSERT，后到者撞 user_id 唯一键（ER_DUP_ENTRY）。
        // 转成冲突让客户端重取合并，而不是把 1062 冒泡成 500。
        if (isDuplicateKeyError(error)) {
          throw new TaskPanelPreferenceConflictException();
        }
        throw error;
      }
      return saved;
    }
    if (expectedVersion != null && expectedVersion !== Number(row.version ?? 0)) {
      throw new TaskPanelPreferenceConflictException();
    }
    row.groupAliases = aliasesJson;
    row.groupAvatars = avatarsJson;
    row.foldedGroups = foldedJson;
    const updated = await this.preferenceRepo.updateByUserId(row);
    if (!updated) {
      // SELECT 与 UPDATE 之间被并发写入抢先：同样按冲突处理，让客户端重取合并。
      throw new TaskPanelPreferenceConflictException();
    }
    saved.version = (row.version ?? 0) + 1;
    return saved;
  }
}

export function emptyState(): TaskPanelPreferenceStateWithVersion {
  return { groupAliases: {}, groupAvatars: {}, foldedGroups: [], version: 0 };
}

/** 唯一键冲突（并发首存撞 user_id 主键）：mysql2 抛 ER_DUP_ENTRY / errno 1062。 */
function isDuplicateKeyError(error: unknown): boolean {
  if (typeof error !== 'object' || error == null) return false;
  const row = error as { code?: unknown; errno?: unknown };
  return row.code === 'ER_DUP_ENTRY' || row.errno === 1062;
}

/** 别名 map 的存储 JSON（MySQL JSON 列，空 map 写 '{}'）。 */
function writeStringMap(values: Record<string, string> | null | undefined): string {
  return JSON.stringify(values ?? {});
}

function normalize(state: TaskPanelPreferenceSaveState): {
  groupAliases?: Record<string, string>;
  groupAvatars?: Record<string, string>;
  foldedGroups?: string[];
} {
  return {
    // undefined = 旧客户端未传，保留已有值；其余按 map 归一化。
    groupAliases:
      state.groupAliases === undefined || state.groupAliases === null
        ? undefined
        : normalizeAliases(state.groupAliases),
    groupAvatars:
      state.groupAvatars === undefined || state.groupAvatars === null
        ? undefined
        : normalizeAvatars(state.groupAvatars),
    foldedGroups:
      state.foldedGroups === undefined || state.foldedGroups === null
        ? undefined
        : dedupe(state.foldedGroups),
  };
}

/** 别名上限：分组名展示宽度有限，超长名会截断显示。 */
const GROUP_ALIAS_MAX_LENGTH = 50;
/** 头像 URL 上限：对象存储公开地址可能带查询串，超长直接丢弃，避免截断后变成坏链。 */
const GROUP_AVATAR_MAX_LENGTH = 2048;

/**
 * 只接受上传接口返回的站内路径，或对象存储的 http(s) 公开地址。
 * 拒绝 javascript:、data: 和路径穿越，避免偏好字段被写成可执行地址。
 */
export function isStoredAvatarUrl(value: string): boolean {
  if (!value || value.length > GROUP_AVATAR_MAX_LENGTH || /\s/.test(value)) return false;
  if (value.startsWith('/uploads/')) {
    return !value.includes('..') && !value.includes('\\');
  }
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function normalizeAvatars(values: Record<string, string> | null | undefined): Record<string, string> {
  if (values == null || typeof values !== 'object' || Array.isArray(values)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(values)) {
    const key = rawKey.trim();
    const value = typeof rawValue === 'string' ? rawValue.trim() : '';
    if (key.length === 0 || !isGroupRenameable(key) || !isStoredAvatarUrl(value)) {
      continue;
    }
    result[key] = value;
  }
  return result;
}

/**
 * 归一化别名 map：值 trim、截断 50 字符、剔除空 key/空值。
 * 方案 A：全部分组（含系统桶与飞书/钉钉身份分组）均允许别名，不再按 key 类型过滤。
 */
function normalizeAliases(values: Record<string, string> | null | undefined): Record<string, string> {
  if (values == null || typeof values !== 'object' || Array.isArray(values)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(values)) {
    const key = rawKey.trim();
    const value = typeof rawValue === 'string' ? rawValue.trim() : '';
    if (key.length === 0 || value.length === 0 || !isGroupRenameable(key)) {
      continue;
    }
    // 码点口径截断（clipByCodePoints）：目标第 50 位恰为 emoji 高代理时回退 1 个码元，
    // 避免孤立代理写进 MySQL JSON 列后读回 U+FFFD。
    result[key] = clipByCodePoints(value, GROUP_ALIAS_MAX_LENGTH);
  }
  return result;
}

/** 与前端 `isGroupRenameable`（desktop/src/utils/cloud-project.ts）保持同一规则：方案 A 全部放开，仅拒绝空 key。 */
export function isGroupRenameable(key: string): boolean {
  return key.trim().length > 0;
}

function dedupe(values: string[] | null | undefined): string[] {
  if (values == null || values.length === 0) {
    return [];
  }
  const result: string[] = [];
  for (const value of values) {
    if (value == null) {
      continue;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0 || result.includes(trimmed)) {
      continue;
    }
    result.push(trimmed);
  }
  return result;
}

function parseStringList(json: unknown): string[] {
  if (json == null) {
    return [];
  }
  if (Array.isArray(json)) {
    return json.filter((v): v is string => typeof v === 'string');
  }
  if (typeof json !== 'string' || json.trim().length === 0) {
    return [];
  }
  try {
    const values = JSON.parse(json) as unknown;
    return Array.isArray(values) ? values.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function writeStringList(values: string[] | null | undefined): string {
  return JSON.stringify(values ?? []);
}

function parseStringMap(json: unknown): Record<string, string> {
  if (json == null) {
    return {};
  }
  if (typeof json === 'object' && !Array.isArray(json)) {
    return toStringMap(json as Record<string, unknown>);
  }
  if (typeof json !== 'string' || json.trim().length === 0) {
    return {};
  }
  try {
    const parsed = JSON.parse(json) as unknown;
    return parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? toStringMap(parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function toStringMap(source: Record<string, unknown>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string') {
      result[key] = value;
    }
  }
  return result;
}
