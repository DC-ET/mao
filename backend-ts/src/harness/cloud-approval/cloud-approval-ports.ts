/** 云端审批门的最小端口：只读用户归属，不写用户。 */
export interface CloudApprovalUserRecord {
  cloudApprovalMode?: string | null;
}

export interface UserRepository {
  findById(id: number): Promise<CloudApprovalUserRecord | null>;
  /** userId 缺失时按会话回查归属人（harness-service 同款口径：session.userId）。 */
  findOwnerIdBySessionId(sessionId: number): Promise<number | null>;
}
