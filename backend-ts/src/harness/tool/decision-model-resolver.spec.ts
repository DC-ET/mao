import { describe, expect, it, vi } from 'vitest';
import { DecisionModelResolver } from './decision-model-resolver.js';
import type { LlmModel } from '../../model/types.js';

function model(overrides: Partial<LlmModel> = {}): LlmModel {
  return {
    id: 7,
    name: 'Jev',
    baseUrl: 'https://api.example.com/v1/systemone',
    apiKey: 'sk-test',
    modelId: 'jev-latest',
    modelType: 'decision',
    authType: 'api_key',
    status: 1,
    deleted: 0,
    ...overrides,
  } as LlmModel;
}

describe('DecisionModelResolver', () => {
  it('returns null when not configured', async () => {
    const resolver = new DecisionModelResolver(async () => null, async () => null);
    expect(await resolver.resolve()).toBeNull();
  });

  it('returns null on invalid id', async () => {
    const resolver = new DecisionModelResolver(async () => 'abc', async () => model());
    expect(await resolver.resolve()).toBeNull();
  });

  it.each([
    ['missing', null],
    ['deleted', model({ deleted: 1 })],
    ['disabled', model({ status: 0 })],
    ['wrong type', model({ modelType: 'text' })],
    ['ecp', model({ authType: 'ecp' })],
    ['empty key', model({ apiKey: '' })],
  ])('returns null for %s', async (_label, candidate) => {
    const resolver = new DecisionModelResolver(async () => '7', async () => candidate as LlmModel | null);
    expect(await resolver.resolve()).toBeNull();
  });

  it('returns config with modelRowId', async () => {
    const resolver = new DecisionModelResolver(async () => '7', async () => model());
    expect(await resolver.resolve()).toEqual({
      modelRowId: 7,
      endpoint: 'https://api.example.com/v1/systemone',
      model: 'jev-latest',
      apiKey: 'sk-test',
    });
  });

  it('returns null when setting read throws', async () => {
    const resolver = new DecisionModelResolver(async () => { throw new Error('db down'); }, async () => model());
    expect(await resolver.resolve()).toBeNull();
  });

  it('returns null when model lookup throws', async () => {
    const resolver = new DecisionModelResolver(async () => '7', async () => { throw new Error('db down'); });
    expect(await resolver.resolve()).toBeNull();
  });
});
