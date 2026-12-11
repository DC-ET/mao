import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isMigrationModel,
  parseCliOptions,
  planForwardMigration,
  resolveSettingsSecret,
} from './migrate-approval-decision-model.js';
import type { LlmModel } from '../model/types.js';

const legacy = { endpoint: '', model: '', apiKeyRaw: 'ciphertext' };

function migrationModel(overrides: Partial<LlmModel> = {}): LlmModel {
  return {
    id: 7,
    name: 'Jev 前置决策（迁移）',
    modelType: 'decision',
    baseUrl: 'https://api.typesafe.ai/v1/systemone',
    modelId: 'jev-latest',
    apiKey: 'sk',
    authType: 'api_key',
    status: 1,
    ...overrides,
  };
}

describe('planForwardMigration', () => {
  it('已有可用 decision 模型 → already', () => {
    expect(planForwardMigration({
      decisionModelId: '7',
      legacy,
      existingModelValid: true,
    })).toEqual({ kind: 'already', modelId: 7 });
  });

  it('decisionModelId 指向不可用模型 → 中止', () => {
    expect(() => planForwardMigration({
      decisionModelId: '7',
      legacy,
      existingModelValid: false,
    })).toThrow('指向的模型不可用');
  });

  it('旧 apiKey 为空 → disabled（前置决策保持关闭）', () => {
    expect(planForwardMigration({
      decisionModelId: '',
      legacy: { ...legacy, apiKeyRaw: '   ' },
      existingModelValid: false,
    })).toEqual({ kind: 'disabled' });
  });

  it('旧配置存在 → create，endpoint/model 为空时回落默认值', () => {
    expect(planForwardMigration({
      decisionModelId: '',
      legacy,
      existingModelValid: false,
    })).toEqual({
      kind: 'create',
      provider: 'api.typesafe.ai',
      endpoint: 'https://api.typesafe.ai/v1/systemone',
      model: 'jev-latest',
    });
  });

  it('OpenRouter 端点归一 provider=openrouter', () => {
    expect(planForwardMigration({
      decisionModelId: '',
      legacy: {
        endpoint: 'https://openrouter.ai/api/alpha/decisions',
        model: 'typesafe/jev-1.13',
        apiKeyRaw: 'ciphertext',
      },
      existingModelValid: false,
    })).toMatchObject({ kind: 'create', provider: 'openrouter', model: 'typesafe/jev-1.13' });
  });

  it('非法 endpoint 回落 typesafe provider', () => {
    expect(planForwardMigration({
      decisionModelId: '',
      legacy: { ...legacy, endpoint: 'not a url' },
      existingModelValid: false,
    })).toMatchObject({ kind: 'create', provider: 'typesafe', endpoint: 'not a url' });
  });
});

describe('isMigrationModel', () => {
  it('必须同时匹配名称与 decision 类型', () => {
    expect(isMigrationModel(migrationModel())).toBe(true);
    expect(isMigrationModel(migrationModel({ modelType: 'text' }))).toBe(false);
    expect(isMigrationModel(migrationModel({ name: '普通模型' }))).toBe(false);
    expect(isMigrationModel(null)).toBe(false);
  });
});

describe('parseCliOptions', () => {
  it('缺省：正向迁移', () => {
    expect(parseCliOptions([])).toEqual({ dryRun: false, rollback: false, modelId: null, help: false });
  });

  it('识别 --dry-run / --rollback / --help', () => {
    expect(parseCliOptions(['--dry-run']).dryRun).toBe(true);
    expect(parseCliOptions(['--rollback']).rollback).toBe(true);
    expect(parseCliOptions(['--help']).help).toBe(true);
    expect(parseCliOptions(['-h']).help).toBe(true);
  });

  it('支持 --model-id 5 与 --model-id=5（仅回滚）', () => {
    expect(parseCliOptions(['--rollback', '--model-id', '5']))
      .toEqual({ dryRun: false, rollback: true, modelId: 5, help: false });
    expect(parseCliOptions(['--rollback', '--model-id=5']).modelId).toBe(5);
  });

  it('拒绝未知参数（避免 --dryrun 之类拼错静默执行真实迁移）', () => {
    expect(() => parseCliOptions(['--dryrun'])).toThrow('未知参数');
    expect(() => parseCliOptions(['--dry-run=true'])).toThrow('不接受取值');
    expect(() => parseCliOptions(['--rollback=true'])).toThrow('不接受取值');
    expect(() => parseCliOptions(['-x'])).toThrow('未知参数');
  });

  it('--model-id 缺值 / 非正整数 / 非回滚使用均报错', () => {
    expect(() => parseCliOptions(['--rollback', '--model-id'])).toThrow('缺少取值');
    expect(() => parseCliOptions(['--rollback', '--model-id', '--dry-run'])).toThrow('缺少取值');
    expect(() => parseCliOptions(['--rollback', '--model-id', 'abc'])).toThrow('正整数');
    expect(() => parseCliOptions(['--rollback', '--model-id', '0'])).toThrow('正整数');
    expect(() => parseCliOptions(['--model-id=5'])).toThrow('仅用于 --rollback');
  });
});

describe('resolveSettingsSecret', () => {
  it('优先环境变量', () => {
    expect(resolveSettingsSecret({ SETTINGS_SECRET: ' direct ', MAO_SECRETS_DIR: '/nonexistent' }))
      .toBe('direct');
  });

  it('环境变量缺失时读取 MAO_SECRETS_DIR/SETTINGS_SECRET', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mao-migrate-secret-'));
    writeFileSync(join(dir, 'SETTINGS_SECRET'), 'from-file\n', 'utf8');
    expect(resolveSettingsSecret({ MAO_SECRETS_DIR: dir })).toBe('from-file');
  });

  it('都缺失时返回空串', () => {
    expect(resolveSettingsSecret({ MAO_SECRETS_DIR: '/nonexistent' })).toBe('');
  });
});
