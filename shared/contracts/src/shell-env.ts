// 会话 shell 环境包——CLOUD / LOCAL 统一注入面（技术方案 2026-12-04）。
//
// 服务端在派发时构建（与容器 RuntimeEnvelope 同源取数），随 `tool_execute` 帧 /
// 中继 `open` 帧下发，桌面 Electron、桌面内嵌终端、中继终端、mao-agent 四条
// LOCAL 链路共用同一份形状；本机 `HOME` / `PATH` / `process.env` 不入包。
//
// 注意：`env` 的值是明文凭据（MAO_TOKEN 为 shell JWT、ECP_TOKEN 等），
// 只允许经既有鉴权 WS / IPC 通道传输，禁止落盘与日志。

export interface SessionShellEnv {
  sessionId: number;
  workspace: string | null;
  /**
   * `MAO_TOKEN` 的过期时刻（epoch 毫秒）。客户端缓存不得超过它：
   * 过期即弃用并等下一次派发重新取，与 CLOUD 每条命令现签的口径对齐。
   */
  expiresAt: number;
  /** 需要 `export` 的键（凭据 + 站点地址 + 任务名 + 三级环境变量）。 */
  env: Record<string, string>;
  /**
   * 需要 `unset` 的键：与 CLOUD `injectMaoToken` 的清除语义一致
   * （如 `COMPANY_SSO_TOKEN` 查到为空时显式清除，避免常驻 shell 残留上一张票）。
   */
  unset: string[];
  /**
   * git askpass 脚本内容（`common/git-askpass.ts` 的 `ASKPASS`，靠 `GIT_TOKEN_*` 反查 token）。
   * 非空时客户端把它写到**本机**临时目录，并把 `GIT_ASKPASS` 指向该绝对路径；
   * 服务端不提供路径（LOCAL 上无意义），也不落盘。
   */
  gitAskpassScript: string | null;
}
