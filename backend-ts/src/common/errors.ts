/**
 * 未知异常 → 可展示文本（OD-6 防御工具收口）。
 * 此前 backend 全仓有 160+ 处逐字相同的 `instanceof Error ? message : String(e)` 三元
 * 与 3 份互不复用的私有 helper（errorMessage / errText / describeError），统一到这里。
 * 注意：只做字符串化，不判断空串、不脱敏——需要空值回退的调用方自行 `|| '…'`。
 */
export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
