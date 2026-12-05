'use strict';

/**
 * 参数解析单测（node --test 直载，零依赖）。
 * 重点：同名参数重复出现时要按顺序累加，同时 flags 保持「后者胜出」的既有语义。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseArgs, repeatedStrings } = require('../lib/args');

test('同名参数重复出现时按出现顺序保留全部取值', () => {
  const { flags, repeated } = parseArgs([
    'pref', 'task-panel', 'set',
    '--group-avatar', 'a=/uploads/1.png',
    '--group-avatar', 'b=/uploads/2.png',
  ]);
  assert.deepEqual(repeated['group-avatar'], ['a=/uploads/1.png', 'b=/uploads/2.png']);
  // flags 仍是后者胜出，老调用方行为不变
  assert.equal(flags['group-avatar'], 'b=/uploads/2.png');
});

test('--key=value 形式同样进入 repeated', () => {
  const { repeated } = parseArgs(['--group-avatar=a=/uploads/1.png', '--group-avatar=b=/uploads/2.png']);
  assert.deepEqual(repeated['group-avatar'], ['a=/uploads/1.png', 'b=/uploads/2.png']);
});

test('repeatedStrings 把裸 flag 归一成空串，未出现时返回 undefined', () => {
  const { repeated } = parseArgs(['--group-avatar']);
  assert.deepEqual(repeatedStrings(repeated, 'group-avatar'), ['']);
  assert.equal(repeatedStrings(repeated, 'group-avatars'), undefined);
  assert.equal(repeatedStrings(undefined, 'group-avatar'), undefined);
});

test('位置参数与全局 flag 解析不受影响', () => {
  const { positionals, flags } = parseArgs(['pref', 'task-panel', 'get', '--json', '--base-url', 'https://x.example']);
  assert.deepEqual(positionals, ['pref', 'task-panel', 'get']);
  assert.equal(flags.json, true);
  assert.equal(flags['base-url'], 'https://x.example');
});
