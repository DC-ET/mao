/**
 * 普通对象判定（OD-5 防御工具收口）：排除 null / 数组 / 原始值。
 * 各域此前有 5 份逐字相同的私有实现（harness/llm/json.ts、两个 LLM adapter、
 * no-progress-notice、todo-state-notice），统一从这里 import。
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}
