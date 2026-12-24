import { describe, expect, it } from 'vitest';
import {
  ProbeValueError,
  WATCHER_PROMPT_MAX_LENGTH,
  buildDiff,
  computeValueHash,
  extractJsonPath,
  renderWatcherPrompt,
  valueTextForDiff,
} from './watcher.logic.js';

describe('extractJsonPath', () => {
  const root = {
    data: { items: [{ price: 10 }, { price: 20 }], name: 'widget' },
    count: 2,
    nested: { deep: { deeper: { value: 'x' } } },
  };

  it('reads nested object fields', () => {
    expect(extractJsonPath(root, 'data.name')).toBe('widget');
    expect(extractJsonPath(root, 'count')).toBe(2);
  });

  it('reads array elements by index', () => {
    expect(extractJsonPath(root, 'data.items.0.price')).toBe(10);
    expect(extractJsonPath(root, 'data.items.1.price')).toBe(20);
  });

  it('reads deeply nested values', () => {
    expect(extractJsonPath(root, 'nested.deep.deeper.value')).toBe('x');
  });

  it('throws on missing segment', () => {
    expect(() => extractJsonPath(root, 'data.missing')).toThrow(ProbeValueError);
  });

  it('throws on array index out of range', () => {
    expect(() => extractJsonPath(root, 'data.items.5.price')).toThrow(ProbeValueError);
  });

  it('throws on non-numeric array index', () => {
    expect(() => extractJsonPath(root, 'data.items.first')).toThrow(ProbeValueError);
  });

  it('throws on null or undefined leaf', () => {
    expect(() => extractJsonPath({ a: null }, 'a')).toThrow(ProbeValueError);
    expect(() => extractJsonPath({}, 'a')).toThrow(ProbeValueError);
  });

  it('throws on empty path, empty segment and over-long path', () => {
    expect(() => extractJsonPath(root, '')).toThrow(ProbeValueError);
    expect(() => extractJsonPath(root, 'data..name')).toThrow(ProbeValueError);
    const long = Array.from({ length: 20 }, () => 'a').join('.');
    expect(() => extractJsonPath(root, long)).toThrow(ProbeValueError);
  });

  it('keeps falsy but present values (0 / false / empty string)', () => {
    expect(extractJsonPath({ a: 0 }, 'a')).toBe(0);
    expect(extractJsonPath({ a: false }, 'a')).toBe(false);
    expect(extractJsonPath({ a: '' }, 'a')).toBe('');
  });
});

describe('computeValueHash', () => {
  it('HASH mode hashes raw bytes', () => {
    const bytes = Buffer.from('payload', 'utf8');
    expect(computeValueHash({
      compareMode: 'HASH', httpStatus: 200, bodyBytes: bytes, body: 'payload', jsonPath: null,
    })).toBe(computeValueHash({
      compareMode: 'HASH', httpStatus: 200, bodyBytes: bytes, body: 'other', jsonPath: null,
    }));
  });

  it('HASH mode throws when body bytes are absent', () => {
    expect(() => computeValueHash({
      compareMode: 'HASH', httpStatus: 200, bodyBytes: null, body: 'x', jsonPath: null,
    })).toThrow(ProbeValueError);
  });

  it('STATUS_CODE mode hashes the status only', () => {
    const a = computeValueHash({
      compareMode: 'STATUS_CODE', httpStatus: 200, bodyBytes: null, body: 'one', jsonPath: null,
    });
    const b = computeValueHash({
      compareMode: 'STATUS_CODE', httpStatus: 200, bodyBytes: null, body: 'two', jsonPath: null,
    });
    const c = computeValueHash({
      compareMode: 'STATUS_CODE', httpStatus: 503, bodyBytes: null, body: 'one', jsonPath: null,
    });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('STATUS_CODE mode throws without a status', () => {
    expect(() => computeValueHash({
      compareMode: 'STATUS_CODE', httpStatus: null, bodyBytes: null, body: null, jsonPath: null,
    })).toThrow(ProbeValueError);
  });

  it('JSON_FIELD mode hashes the extracted value, not the whole body', () => {
    const bodyA = JSON.stringify({ v: '1', noise: 'aaa' });
    const bodyB = JSON.stringify({ v: '1', noise: 'bbb' });
    const a = computeValueHash({
      compareMode: 'JSON_FIELD', httpStatus: 200, bodyBytes: Buffer.from(bodyA), body: bodyA, jsonPath: 'v',
    });
    const b = computeValueHash({
      compareMode: 'JSON_FIELD', httpStatus: 200, bodyBytes: Buffer.from(bodyB), body: bodyB, jsonPath: 'v',
    });
    expect(a).toBe(b);
  });

  it('JSON_FIELD mode ignores object key order', () => {
    const bodyA = '{"data":{"b":1,"a":2}}';
    const bodyB = '{"data":{"a":2,"b":1}}';
    const a = computeValueHash({
      compareMode: 'JSON_FIELD', httpStatus: 200, bodyBytes: Buffer.from(bodyA), body: bodyA, jsonPath: 'data',
    });
    const b = computeValueHash({
      compareMode: 'JSON_FIELD', httpStatus: 200, bodyBytes: Buffer.from(bodyB), body: bodyB, jsonPath: 'data',
    });
    expect(a).toBe(b);
  });

  it('JSON_FIELD mode keeps array order significant', () => {
    const bodyA = '{"data":[1,2]}';
    const bodyB = '{"data":[2,1]}';
    const a = computeValueHash({
      compareMode: 'JSON_FIELD', httpStatus: 200, bodyBytes: Buffer.from(bodyA), body: bodyA, jsonPath: 'data',
    });
    const b = computeValueHash({
      compareMode: 'JSON_FIELD', httpStatus: 200, bodyBytes: Buffer.from(bodyB), body: bodyB, jsonPath: 'data',
    });
    expect(a).not.toBe(b);
  });

  it('JSON_FIELD mode throws on invalid JSON', () => {
    expect(() => computeValueHash({
      compareMode: 'JSON_FIELD', httpStatus: 200, bodyBytes: Buffer.from('nope'), body: 'nope', jsonPath: 'v',
    })).toThrow(/JSON/);
  });

  it('JSON_FIELD mode throws without a configured path', () => {
    const body = JSON.stringify({ v: 1 });
    expect(() => computeValueHash({
      compareMode: 'JSON_FIELD', httpStatus: 200, bodyBytes: Buffer.from(body), body, jsonPath: null,
    })).toThrow(ProbeValueError);
  });
});

describe('valueTextForDiff', () => {
  it('returns raw body for HASH mode', () => {
    expect(valueTextForDiff({
      compareMode: 'HASH', httpStatus: 200, bodyBytes: null, body: 'abc', jsonPath: null,
    })).toBe('abc');
  });

  it('returns the field value for JSON_FIELD mode', () => {
    const body = JSON.stringify({ v: { n: 1 } });
    expect(valueTextForDiff({
      compareMode: 'JSON_FIELD', httpStatus: 200, bodyBytes: null, body, jsonPath: 'v',
    })).toBe('{"n":1}');
  });

  it('returns the status for STATUS_CODE mode', () => {
    expect(valueTextForDiff({
      compareMode: 'STATUS_CODE', httpStatus: 503, bodyBytes: null, body: 'x', jsonPath: null,
    })).toBe('503');
  });

  it('returns empty string when JSON_FIELD extraction fails', () => {
    expect(valueTextForDiff({
      compareMode: 'JSON_FIELD', httpStatus: 200, bodyBytes: null, body: 'nope', jsonPath: 'v',
    })).toBe('');
  });
});

describe('buildDiff', () => {
  it('labels HASH mode snippets', () => {
    const diff = buildDiff({ compareMode: 'HASH', oldText: 'old', newText: 'new' });
    expect(diff).toContain('响应体前');
    expect(diff).toContain('old');
    expect(diff).toContain('new');
  });

  it('labels JSON_FIELD mode with the field path', () => {
    const diff = buildDiff({ compareMode: 'JSON_FIELD', oldText: '1', newText: '2', jsonPath: 'data.v' });
    expect(diff).toContain('data.v');
    expect(diff).toContain('旧值：1');
    expect(diff).toContain('新值：2');
  });

  it('labels STATUS_CODE mode with an arrow', () => {
    const diff = buildDiff({ compareMode: 'STATUS_CODE', oldText: '200', newText: '503' });
    expect(diff).toContain('200 → 503');
  });

  it('truncates long snippets at 500 chars', () => {
    const long = 'x'.repeat(2000);
    const diff = buildDiff({ compareMode: 'HASH', oldText: long, newText: long });
    expect(diff.length).toBeLessThan(1200);
    expect(diff).toContain('已截断');
  });
});

describe('renderWatcherPrompt', () => {
  it('substitutes all three placeholders', () => {
    const out = renderWatcherPrompt('{name} {url} {diff}', {
      name: 'watcher', url: 'https://e.com', diff: 'D',
    });
    expect(out).toBe('watcher https://e.com D');
  });

  it('does not treat $ in the template as a regex group', () => {
    const out = renderWatcherPrompt('cost $1 and $& end', {
      name: 'n', url: 'u', diff: 'd',
    });
    expect(out).toBe('cost $1 and $& end');
  });

  it('keeps literal braces other than the three placeholders', () => {
    expect(renderWatcherPrompt('{other} {url}', { name: 'n', url: 'u', diff: 'd' })).toBe('{other} u');
  });

  it('works with no placeholders at all', () => {
    expect(renderWatcherPrompt('ping', { name: 'n', url: 'u', diff: 'd' })).toBe('ping');
  });

  it('truncates the rendered result beyond the message cap', () => {
    const out = renderWatcherPrompt('{diff}', { name: 'n', url: 'u', diff: 'y'.repeat(40000) });
    // 截断后必须直接满足 OpenRun 门禁（不再是 32000 + 标记长度）
    expect(out.length).toBeLessThanOrEqual(WATCHER_PROMPT_MAX_LENGTH);
    expect(out.endsWith('…（已截断）')).toBe(true);
  });

  it('emoji 星平面字符按 UTF-16 码元截断：结果仍不超上限且不拆代理对', () => {
    const out = renderWatcherPrompt('{diff}', { name: 'n', url: 'u', diff: '🚀'.repeat(20000) });
    expect(out.length).toBeLessThanOrEqual(WATCHER_PROMPT_MAX_LENGTH);
    expect(out.isWellFormed()).toBe(true);
    expect(out.endsWith('…（已截断）')).toBe(true);
  });
});

// ===== 合并自 watcher.logic.bugcheck.spec.ts =====


describe('回归（watcher.logic）', () => {
  describe('BUG：extractJsonPath 命中原型链成员而非抛 ProbeValueError', () => {
    it('对象没有自有属性 toString，必须抛 ProbeValueError（当前返回 Object.prototype.toString）', () => {
      const root = JSON.parse('{"a":1}');
      expect(() => extractJsonPath(root, 'toString')).toThrow(ProbeValueError);
    });

    it('constructor / valueOf / hasOwnProperty / isPrototypeOf / __proto__ 同样按「段不存在」处理', () => {
      const root = JSON.parse('{}');
      for (const segment of ['constructor', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', '__proto__', 'toLocaleString']) {
        expect(() => extractJsonPath(root, segment), `路径段 ${segment} 不是自有属性，应抛 ProbeValueError`).toThrow(ProbeValueError);
      }
    });

    it('嵌套路径的中间段命中原型链同样抛错（data.constructor）', () => {
      const root = JSON.parse('{"data":{"v":1}}');
      expect(() => extractJsonPath(root, 'data.constructor')).toThrow(ProbeValueError);
    });

    it('computeValueHash(JSON_FIELD) 对原型链路径必须抛错，不能静默算出 sha256("")', () => {
      const body = JSON.stringify({ a: 1 });
      expect(() => computeValueHash({
        compareMode: 'JSON_FIELD', httpStatus: 200, bodyBytes: null, body, jsonPath: 'toString',
      })).toThrow(ProbeValueError);
    });

    it('hash 不得退化为 sha256("")：原型链路径与「取到空串」必须可区分', () => {
      // 若按空串计价，'toString' 路径与一个真的返回空串的字段拿到同一个哈希，
      // 「字段消失」被伪装成一次正常取值——正是文件头注释要避免的情况。
      const body = JSON.stringify({ a: 1 });
      let hashForProtoPath: string | null = null;
      try {
        hashForProtoPath = computeValueHash({
          compareMode: 'JSON_FIELD', httpStatus: 200, bodyBytes: null, body, jsonPath: 'toString',
        });
      } catch {
        hashForProtoPath = null;
      }
      expect(hashForProtoPath, '原型链路径必须抛错，而不是返回 sha256("")').toBeNull();
    });

    it('真实自有属性仍正常取值（修复不得误伤）', () => {
      const root = JSON.parse('{"data":{"items":[{"price":10}]}}');
      expect(extractJsonPath(root, 'data.items.0.price')).toBe(10);
      expect(extractJsonPath(root, 'data')).toEqual({ items: [{ price: 10 }] });
    });
  });
});
