/**
 * Agent 管理契约。
 * 注意：Agent 实体（含 configJson、systemPrompt 等内部字段）保留在后端，这里仅共享视图对象。
 */
/** Agent 特色工具（管理后台多选）：一个值可对应一个或多个内置工具。 */
export type AgentFeaturedTool = 'image_generation' | 'text_to_speech';

export interface ExperienceVO {
  id?: number;
  content?: string;
  sortOrder?: number | null;
  enabled?: boolean;
}

export interface AgentAvatarUploadVO {
  avatarUrl: string;
}

export interface SuggestedQuestionVO {
  id?: number;
  content?: string;
  sortOrder?: number | null;
}

/**
 * toVO（agent.routes.ts）无条件赋值的字段一律必填（OD-32 白名单收口）；仍可选的字段
 * 都有真实缺省场景：id/description/creatorId 源自可空实体列，creatorName 仅 creator
 * 存在时赋值，skillNames/mcpServerIds/httpToolIds/gitAllowedDomains 条件赋值。
 */
export interface AgentVO {
  id?: number;
  name: string;
  description?: string | null;
  /** Same-origin PNG upload URL; null means no custom avatar. */
  avatarUrl: string | null;
  systemPrompt: string;
  creatorId?: number | null;
  creatorName?: string | null;
  isDefault: boolean;
  /** false 表示已停用。使用侧列表不返回停用项；管理端 includeDisabled 时才会看到 */
  enabled: boolean;
  /** false = 客户端「新建会话」的智能体列表不展示；不影响已绑定会话与按 agentId 指定的入口 */
  clientVisible: boolean;
  /** false = 不启用团队经验库（不挂载 团队经验/、不注入路标节）；true = CLOUD 会话挂载并注入 */
  experienceLibraryEnabled: boolean;
  /** Agent 默认模型 ID：会话未显式选模型时的优先回退（null=未配置，再回退全局默认模型） */
  defaultModelId: number | null;
  /** 该 Agent 共用的系统技能名（管理员在 Agent 表单多选）；空 = 无共用系统技能，不回退全量；实际可用还会叠加角色授权 */
  skillNames?: string[];
  mcpServerIds?: number[];
  /** 关联的自定义 HTTP 工具 ID 列表（管理员在 Agent 表单多选；该 Agent 的会话可调用） */
  httpToolIds?: number[];
  /** 特色工具（管理后台多选）：[] = 未启用 */
  featuredTools: AgentFeaturedTool[];
  /** 问题上报（report_issue）按 Agent 开关（2026-11-27）：false=该 Agent 会话不提供上报工具；缺省 true */
  reportIssueEnabled: boolean;
  /** 指定文生图模型 id（2026-11-27 特色工具模型绑定）；null=跟随图片默认模型 */
  imageModelId: number | null;
  /** 指定语音模型 id（2026-11-27 特色工具模型绑定）；null=跟随语音默认模型 */
  audioModelId: number | null;
  /**
   * Git 凭据域白名单（技术方案 2026-11-06）：
   * null=未配置（跟随全局策略 gitToken.scopePolicy），[]=禁止注入任何 Git 凭据，非空=白名单。
   * 仅对具备 agent:read / agent:write 权限的调用方返回（最小暴露）。
   */
  gitAllowedDomains?: string[] | null;
  /**
   * 客户端可见角色 id。仅管理口径返回；空数组 = 全员可见。
   * 普通客户端列表 / 详情不带此字段。
   */
  visibleRoleIds?: number[];
  /** 与 visibleRoleIds 对应的角色名，按名称升序。仅管理口径返回。 */
  visibleRoleNames?: string[];
  experiences: ExperienceVO[];
  suggestedQuestions: SuggestedQuestionVO[];
  createdAt: string | null;
}
