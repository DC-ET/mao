/**
 * 用户偏好契约。
 */
export interface WeixinPreferenceVO {
  voiceReply?: boolean;
}

export interface TaskPanelPreferenceState {
  groupOrder: string[];
  collapsedGroups: string[];
  groupAliases: Record<string, string>;
  /** 分组 key → 自定义头像 URL。按用户保存，不随工作区共享。 */
  groupAvatars: Record<string, string>;
  /** 折叠的工作区（分组）key 列表。按用户保存，不随工作区共享。 */
  foldedGroups: string[];
}
