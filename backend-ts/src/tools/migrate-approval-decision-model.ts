import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../config/app-config.js';
import { createPool, Db, dbTimeoutsFromConfig } from '../db/db.js';
import { MysqlLlmModelRepository } from '../model/model.repository.js';
import type { LlmModel } from '../model/types.js';
import { APPROVAL_DECISION_MODEL_ID_KEY } from '../settings/settings.service.js';
import { MysqlSystemSettingRepository } from '../settings/settings.repository.js';
import type { SystemSetting, SystemSettingRepository } from '../settings/types.js';
import { decryptAesGcm, encryptAesGcmNonNull } from '../crypto/aes-gcm.js';

const LEGACY_ENDPOINT_KEY = 'approval.jev.endpoint';
const LEGACY_MODEL_KEY = 'approval.jev.model';
const LEGACY_API_KEY_KEY = 'approval.jev.apiKey';
const LEGACY_KEYS = [LEGACY_ENDPOINT_KEY, LEGACY_MODEL_KEY, LEGACY_API_KEY_KEY] as const;
const DEFAULT_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
const DEFAULT_MODEL = 'jev-latest';
const MIGRATION_MODEL_NAME = 'Jev 前置决策（迁移）';

export interface LegacyConfig {
  endpoint: string;
  model: string;
  apiKeyRaw: string;
}

export type ForwardPlan =
  | { kind: 'already'; modelId: number }
  | { kind: 'disabled' }
  | { kind: 'create'; provider: string; endpoint: string; model: string };

export function planForwardMigration(input: {
  decisionModelId: string | null;
  legacy: LegacyConfig;
  existingModelValid: boolean;
}): ForwardPlan {
  const id = Number((input.decisionModelId ?? '').trim());
  if (Number.isInteger(id) && id > 0) {
    if (!input.existingModelValid) throw new Error(`approval.decisionModelId=${id} 指向的模型不可用，已中止`);
    return { kind: 'already', modelId: id };
  }
  if (input.legacy.apiKeyRaw.trim() === '') return { kind: 'disabled' };
  const endpoint = input.legacy.endpoint.trim() || DEFAULT_ENDPOINT;
  const model = input.legacy.model.trim() || DEFAULT_MODEL;
  let host = '';
  try {
    host = new URL(endpoint).hostname;
  } catch {
    host = '';
  }
  const provider = host.includes('openrouter.ai') ? 'openrouter' : (host || 'typesafe').slice(0, 64);
  return { kind: 'create', provider, endpoint, model };
}

export function isMigrationModel(model: LlmModel | null): boolean {
  return model != null && model.name === MIGRATION_MODEL_NAME && (model.modelType ?? '') === 'decision';
}

export function resolveSettingsSecret(env: NodeJS.ProcessEnv = process.env): string {
  const direct = (env.SETTINGS_SECRET ?? '').trim();
  if (direct !== '') return direct;
  const dir = (env.MAO_SECRETS_DIR ?? '/opt/mao-data/secrets').trim();
  const file = join(dir, 'SETTINGS_SECRET');
  if (!existsSync(file)) return '';
  return readFileSync(file, 'utf8').trim();
}

function parseLegacyRaw(raw: string, secret: string): string {
  const value = raw.trim();
  if (value === '') return '';
  if (secret === '') throw new Error('SETTINGS_SECRET 未配置，无法解密 approval.jev.apiKey');
  try {
    return decryptAesGcm(value, secret, 'approval.jev.apiKey 解密失败');
  } catch {
    throw new Error('approval.jev.apiKey 解密失败（SETTINGS_SECRET 不匹配？），已中止且未写库');
  }
}

async function readLegacy(repo: SystemSettingRepository): Promise<LegacyConfig> {
  const [endpoint, model, apiKey] = await Promise.all([
    repo.findByKey(LEGACY_ENDPOINT_KEY),
    repo.findByKey(LEGACY_MODEL_KEY),
    repo.findByKey(LEGACY_API_KEY_KEY),
  ]);
  return {
    endpoint: endpoint?.value ?? '',
    model: model?.value ?? '',
    apiKeyRaw: apiKey?.value ?? '',
  };
}

async function deleteLegacyRows(db: Db): Promise<number> {
  const result = await db.execute(
    `DELETE FROM system_setting WHERE setting_key IN (?,?,?)`,
    [...LEGACY_KEYS],
  );
  return Number(result.affectedRows ?? 0);
}

function buildModel(legacy: LegacyConfig, apiKey: string): LlmModel {
  const endpoint = legacy.endpoint.trim() || DEFAULT_ENDPOINT;
  const modelId = legacy.model.trim() || DEFAULT_MODEL;
  let host = '';
  try {
    host = new URL(endpoint).hostname;
  } catch {
    host = '';
  }
  return {
    name: MIGRATION_MODEL_NAME,
    provider: (host.includes('openrouter.ai') ? 'openrouter' : (host || 'typesafe')).slice(0, 64),
    baseUrl: endpoint,
    apiKey,
    modelId,
    modelType: 'decision',
    apiProtocol: '',
    effort: '',
    clientImpersonation: 'none',
    authType: 'api_key',
    isDefault: 0,
    clientVisible: 1,
    supportsVision: 0,
    contextWindowTokens: null,
    maxRequestBodyBytes: null,
    priceInput: null,
    priceCacheRead: null,
    priceCacheWrite: null,
    priceOutput: null,
    status: 1,
  };
}

async function validateExistingModel(repo: MysqlLlmModelRepository, id: number): Promise<boolean> {
  const model = await repo.findById(id);
  return model != null && model.deleted !== 1 && model.status === 1
    && (model.modelType ?? '') === 'decision' && model.authType === 'api_key'
    && (model.baseUrl ?? '').trim() !== ''
    && (model.modelId ?? '').trim() !== ''
    && (model.apiKey ?? '').trim() !== '';
}

interface ForwardState {
  decisionRow: SystemSetting;
  legacy: LegacyConfig;
  plan: ForwardPlan;
}

/** forUpdate=true 时对设置行加锁（真实执行）；dry-run 走无锁只读，不占用事务与行锁。 */
async function readForwardState(db: Db, forUpdate: boolean): Promise<ForwardState> {
  const settings = new MysqlSystemSettingRepository(db);
  const models = new MysqlLlmModelRepository(db);
  const decisionRow = forUpdate
    ? await db.queryOne<SystemSetting>(
      'SELECT * FROM system_setting WHERE setting_key = ? FOR UPDATE',
      [APPROVAL_DECISION_MODEL_ID_KEY],
    )
    : await db.queryOne<SystemSetting>(
      'SELECT * FROM system_setting WHERE setting_key = ?',
      [APPROVAL_DECISION_MODEL_ID_KEY],
    );
  if (!decisionRow) {
    throw new Error('缺少 approval.decisionModelId（V228 未执行或连错库），已中止');
  }
  const legacy = await readLegacy(settings);
  const currentId = Number((decisionRow.value ?? '').trim());
  const existingValid = Number.isInteger(currentId) && currentId > 0
    ? await validateExistingModel(models, currentId)
    : false;
  return {
    decisionRow,
    legacy,
    plan: planForwardMigration({
      decisionModelId: decisionRow.value ?? null,
      legacy,
      existingModelValid: existingValid,
    }),
  };
}

function describeForwardPlan(state: ForwardState): void {
  const { legacy, plan } = state;
  const endpoint = legacy.endpoint.trim() || DEFAULT_ENDPOINT;
  const model = legacy.model.trim() || DEFAULT_MODEL;
  const apiKeyState = legacy.apiKeyRaw.trim() === '' ? '未配置' : '已配置（加密）';
  console.info(`[migrate] 旧配置：endpoint=${endpoint} model=${model} apiKey=${apiKeyState}`);
  if (plan.kind === 'already') {
    console.info(`[migrate] 计划：已完成（approval.decisionModelId=${plan.modelId}），仅清理旧配置行`);
  } else if (plan.kind === 'disabled') {
    console.info('[migrate] 计划：旧配置未启用（apiKey 为空），前置决策保持关闭，仅清理旧配置行');
  } else {
    console.info(`[migrate] 计划：创建 decision 模型 ${plan.model} @ ${plan.endpoint}（provider=${plan.provider}）`);
  }
}

async function forward(db: Db, secret: string, dryRun: boolean): Promise<void> {
  const preview = await readForwardState(db, false);
  describeForwardPlan(preview);
  if (dryRun) {
    console.info('[migrate] --dry-run：未写库');
    return;
  }
  await db.transaction(async (txDb) => {
    // 事务内重新读取并加锁，避免预读与实际写入之间的并发改动。
    const state = await readForwardState(txDb, true);
    const { decisionRow, legacy, plan } = state;
    if (plan.kind === 'already') {
      const deleted = await deleteLegacyRows(txDb);
      console.info(`[migrate] 已完成：approval.decisionModelId=${plan.modelId} 指向可用 decision 模型，跳过创建；清理旧配置 ${deleted} 行`);
      return;
    }
    if (plan.kind === 'disabled') {
      const deleted = await deleteLegacyRows(txDb);
      console.info(`[migrate] 旧配置未启用（apiKey 为空），前置决策保持关闭；清理旧配置 ${deleted} 行`);
      return;
    }

    const apiKey = parseLegacyRaw(legacy.apiKeyRaw, secret);
    const models = new MysqlLlmModelRepository(txDb);
    const settings = new MysqlSystemSettingRepository(txDb);
    const inserted: LlmModel = buildModel(legacy, apiKey);
    const modelId = await models.insert(inserted);
    decisionRow.value = String(modelId);
    await settings.updateById(decisionRow);
    const deleted = await deleteLegacyRows(txDb);
    console.info(`[migrate] 完成：模型 id=${modelId}，清理旧配置 ${deleted} 行`);
  });
}

interface RollbackState {
  decisionRow: SystemSetting;
  legacy: LegacyConfig;
  targetId: number | null;
  model: LlmModel | null;
}

async function readRollbackState(db: Db, forUpdate: boolean, explicitModelId: number | null): Promise<RollbackState> {
  const settings = new MysqlSystemSettingRepository(db);
  const models = new MysqlLlmModelRepository(db);
  const decisionRow = forUpdate
    ? await db.queryOne<SystemSetting>(
      'SELECT * FROM system_setting WHERE setting_key = ? FOR UPDATE',
      [APPROVAL_DECISION_MODEL_ID_KEY],
    )
    : await db.queryOne<SystemSetting>(
      'SELECT * FROM system_setting WHERE setting_key = ?',
      [APPROVAL_DECISION_MODEL_ID_KEY],
    );
  if (!decisionRow) throw new Error('缺少 approval.decisionModelId（V228 未执行或连错库），已中止');
  const currentId = Number((decisionRow.value ?? '').trim());
  const currentValid = Number.isInteger(currentId) && currentId > 0 ? currentId : null;
  if (explicitModelId != null && currentValid != null && explicitModelId !== currentValid) {
    throw new Error(
      `--model-id=${explicitModelId} 与当前 approval.decisionModelId=${currentValid} 不一致，拒绝回滚；`
      + '请先确认系统设置指向该模型，或清空设置后再试',
    );
  }
  const targetId = explicitModelId ?? currentValid;
  const legacy = await readLegacy(settings);
  const model = targetId == null ? null : await models.findById(targetId);
  return { decisionRow, legacy, targetId, model };
}

async function rollback(db: Db, secret: string, dryRun: boolean, explicitModelId: number | null): Promise<void> {
  const preview = await readRollbackState(db, false, explicitModelId);
  console.info(`[migrate] 当前 approval.decisionModelId=${(preview.decisionRow.value ?? '').trim() || '（空）'}`);
  if (preview.targetId == null) {
    const rawValue = (preview.decisionRow.value ?? '').trim();
    if (rawValue === '') {
      if (preview.legacy.endpoint || preview.legacy.model || preview.legacy.apiKeyRaw) {
        console.info('[migrate] decisionModelId 为空且旧配置已存在，无需回滚');
        return;
      }
      console.info('[migrate] 无可回滚模型：按「未启用」恢复旧三行');
      if (!dryRun) {
        await db.transaction(async (txDb) => {
          await restoreLegacyRows(txDb, { endpoint: DEFAULT_ENDPOINT, model: DEFAULT_MODEL, apiKeyRaw: '' }, secret);
        });
      } else {
        console.info('[migrate] --dry-run：未写库');
      }
      return;
    }
    console.info(`[migrate] approval.decisionModelId=${rawValue} 不是有效模型 ID，将清空该设置`);
    if (dryRun) {
      console.info('[migrate] --dry-run：未写库');
      return;
    }
    await db.transaction(async (txDb) => {
      const row = await txDb.queryOne<SystemSetting>(
        'SELECT * FROM system_setting WHERE setting_key = ? FOR UPDATE',
        [APPROVAL_DECISION_MODEL_ID_KEY],
      );
      if (row) {
        row.value = '';
        await new MysqlSystemSettingRepository(txDb).updateById(row);
      }
    });
    return;
  }

  const { targetId, model } = preview;
  if (!model || model.deleted === 1) {
    throw new Error(`模型 id=${targetId} 不存在或已删除，无法回滚`);
  }
  if ((model.modelType ?? '') !== 'decision') {
    throw new Error(`模型 id=${targetId} 不是 decision 模型，拒绝回滚`);
  }
  if (explicitModelId == null && !isMigrationModel(model)) {
    throw new Error(`模型 id=${targetId} 不是迁移创建的 decision 模型；如确认回滚请显式传 --model-id`);
  }
  const apiKeyState = (model.apiKey ?? '').trim() === '' ? '未配置' : '已配置';
  console.info(`[migrate] 计划回滚模型 id=${targetId}（${model.name}，endpoint=${(model.baseUrl ?? '').trim()} model=${(model.modelId ?? '').trim()} apiKey=${apiKeyState}）→ 旧三行`);
  if (dryRun) {
    console.info('[migrate] --dry-run：未写库');
    return;
  }
  await db.transaction(async (txDb) => {
    const row = await txDb.queryOne<SystemSetting>(
      'SELECT * FROM system_setting WHERE setting_key = ? FOR UPDATE',
      [APPROVAL_DECISION_MODEL_ID_KEY],
    );
    if (!row) throw new Error('缺少 approval.decisionModelId（V228 未执行或连错库），已中止');
    const txModel = await new MysqlLlmModelRepository(txDb).findById(targetId);
    if (!txModel || txModel.deleted === 1 || (txModel.modelType ?? '') !== 'decision') {
      throw new Error(`模型 id=${targetId} 状态已变化，回滚中止`);
    }
    await restoreLegacyRows(txDb, {
      endpoint: txModel.baseUrl ?? '',
      model: txModel.modelId ?? '',
      apiKeyRaw: txModel.apiKey ?? '',
    }, secret);
    row.value = '';
    await new MysqlSystemSettingRepository(txDb).updateById(row);
    await new MysqlLlmModelRepository(txDb).deleteById(targetId);
  });
  console.info('[migrate] 回滚完成：旧三行已恢复，decisionModelId 已置空，迁移模型已软删');
}

async function restoreLegacyRows(db: Db, legacy: LegacyConfig, secret: string): Promise<void> {
  if (legacy.apiKeyRaw !== '' && secret === '') {
    throw new Error('SETTINGS_SECRET 未配置，无法重新加密 approval.jev.apiKey');
  }
  const encrypted = legacy.apiKeyRaw === '' ? '' : encryptAesGcmNonNull(legacy.apiKeyRaw, secret);
  const rows: Array<[string, string, string, number]> = [
    [LEGACY_ENDPOINT_KEY, legacy.endpoint || DEFAULT_ENDPOINT, 'Jev 前置决策端点', 0],
    [LEGACY_MODEL_KEY, legacy.model || DEFAULT_MODEL, 'Jev 前置决策模型名', 0],
    [LEGACY_API_KEY_KEY, encrypted, 'Jev 前置决策 API Key', 1],
  ];
  for (const [key, value, description, isSecret] of rows) {
    await db.execute(
      `INSERT INTO system_setting (setting_key, value, category, description, editable, is_secret)
       VALUES (?, ?, '审批', ?, 1, ?)
       ON DUPLICATE KEY UPDATE value = VALUES(value), is_secret = VALUES(is_secret)`,
      [key, value, description, isSecret],
    );
  }
}

export interface CliOptions {
  dryRun: boolean;
  rollback: boolean;
  modelId: number | null;
  help: boolean;
}

const USAGE = [
  '用法：npm run migrate:approval-decision-model -- [--dry-run] [--rollback [--model-id <id>]]',
  '',
  '  --dry-run          只打印计划，不写库、不加锁',
  '  --rollback         回滚：恢复 approval.jev.* 三行并软删迁移模型',
  '  --model-id <id>    仅用于 --rollback，指定要回滚的 decision 模型',
  '  --help, -h         打印本说明，不连接数据库',
].join('\n');

export function parseCliOptions(argv: string[]): CliOptions {
  const options: CliOptions = { dryRun: false, rollback: false, modelId: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    const inlineValue = eq >= 0 ? arg.slice(eq + 1) : null;
    if (name === '--help' || name === '-h') {
      if (inlineValue != null) throw new Error(`${name} 不接受取值`);
      options.help = true;
      continue;
    }
    if (name === '--dry-run') {
      if (inlineValue != null) throw new Error('--dry-run 不接受取值');
      options.dryRun = true;
      continue;
    }
    if (name === '--rollback') {
      if (inlineValue != null) throw new Error('--rollback 不接受取值');
      options.rollback = true;
      continue;
    }
    if (name === '--model-id') {
      let raw = inlineValue;
      if (raw == null) {
        i += 1;
        raw = argv[i] ?? null;
        if (raw == null || raw.startsWith('--')) throw new Error('--model-id 缺少取值');
      }
      const modelId = Number(raw);
      if (raw.trim() === '' || !Number.isInteger(modelId) || modelId <= 0) {
        throw new Error('--model-id 必须是正整数');
      }
      options.modelId = modelId;
      continue;
    }
    throw new Error(`未知参数：${arg}（支持 --dry-run / --rollback / --model-id <id> / --help）`);
  }
  if (options.modelId != null && !options.rollback) {
    throw new Error('--model-id 仅用于 --rollback');
  }
  return options;
}

async function main(): Promise<void> {
  const options = parseCliOptions(process.argv.slice(2));
  if (options.help) {
    console.info(USAGE);
    return;
  }
  const cfg = loadConfig();
  const db = new Db(createPool(cfg), dbTimeoutsFromConfig(cfg));
  const secret = resolveSettingsSecret();
  try {
    if (options.rollback) {
      await rollback(db, secret, options.dryRun, options.modelId);
    } else {
      await forward(db, secret, options.dryRun);
    }
  } finally {
    await db.close().catch(() => undefined);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`[migrate] 失败：${(e as Error).message}`);
    process.exitCode = 1;
  });
}
