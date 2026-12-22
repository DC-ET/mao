/**
 * 快捷指令面板「唯一匹配」判据（输入框 Enter 回填，见 composables/useEditorTagPanels.ts）：
 * 面板列表恰好只剩一条、且该条目的名称以过滤词开头时，用户此刻的输入已唯一指向这条指令，
 * 未按方向键浏览的 Enter 也应当回填而不是把前缀当消息发出去。
 *
 * 为什么要求名称前缀（而不是像展示过滤那样「名称或描述 includes」）：
 * 正文里出现 run / review / deploy 这类常见词时，只靠描述命中也会剩单条，
 * 那种「单条」不是用户的指向，抢 Enter 会重新引入输入框无法正常发送的问题。
 */
export function isSingleNamePrefixMatch(items: ReadonlyArray<{ name: string }>, filter: string): boolean {
  if (items.length !== 1) return false
  const q = filter.trim().toLowerCase()
  if (!q) return false
  return items[0].name.toLowerCase().startsWith(q)
}
