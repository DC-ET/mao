/**
 * 聊天正文链接落点分类（2026-12-01 安卓点文档链接白屏反馈）。
 *
 * 聊天正文由 Markdown 渲染，链接只注册了外链委托（http/https/mailto 交给系统浏览器）。
 * 站内相对路径（如 Agent 给出的 `docs/patent/规则.md`）此前无人接管，WebView / 浏览器
 * 会按当前路由把它解析成 `/tasks/docs/...` 并整页导航；Nginx SPA 回退仍返回 index.html，
 * 应用落在不存在的路由上 → 白屏。这里把非外链 href 分成：
 *
 * - external：外链，沿用既有 document 级委托；
 * - anchor：# 锚点，保留页内滚动；
 * - route：命中应用内已知路由，走 router.push；
 * - file：落在会话工作区内，交给中心区文件预览；
 * - blocked：其余（javascript:/data:、越界路径等），调用方必须阻止默认导航。
 */
import { isExternalMarkdownLink } from './markdown-link'
import { isAbsolutePath, resolveWithinWorkspace, toRelativeWorkspacePath } from './workspace-path'

export type ChatLinkTarget =
  | { kind: 'external' }
  | { kind: 'anchor' }
  | { kind: 'route'; href: string }
  | { kind: 'file'; path: string }
  | { kind: 'blocked' }

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i
const NULL_BYTE_RE = /\u0000/
/** 生产单域名下归 admin / API / 上传的站内前缀（与 utils/login-redirect.ts 同口径） */
const RESERVED_SITE_PREFIX_RE = /^\/(admin|api|uploads)(\/|$)/i
/** 末段带扩展名（如 `/docs/a.md`）优先按工作区文件解析，避免被 `/docs/:slug?` 路由吞掉 */
const FILE_EXT_RE = /\.[a-z0-9]{1,8}$/i

function decodePath(path: string): string {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

/**
 * @param workspace 消息所属会话的工作区根目录（CLOUD 为服务端绝对路径）
 * @param isAppRoute 判断绝对路径是否为应用内已知路由（由调用方用 router.resolve 提供，
 *                   避免纯函数依赖 vue-router 实例）
 */
export function resolveChatLinkTarget(
  href: string,
  workspace: string | undefined,
  isAppRoute: (path: string) => boolean,
): ChatLinkTarget {
  const raw = href.trim()
  // 空 href 的 <a> 点击会重载当前文档，必须拦截
  if (!raw) return { kind: 'blocked' }
  if (raw.startsWith('#')) return { kind: 'anchor' }
  // 协议相对 URL（//host）会跳出站点，useMarkdown 已不渲染；这里再兜一层
  if (raw.startsWith('//')) return { kind: 'blocked' }
  if (isExternalMarkdownLink(raw)) return { kind: 'external' }
  // javascript: / data: / file: 等一律不跳
  if (SCHEME_RE.test(raw)) return { kind: 'blocked' }

  const hashIndex = raw.indexOf('#')
  const withoutHash = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw
  const queryIndex = withoutHash.indexOf('?')
  const pathOnly = (queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash).trim()
  if (!pathOnly) return { kind: 'blocked' }

  const decoded = decodePath(pathOnly)
  if (NULL_BYTE_RE.test(decoded)) return { kind: 'blocked' }

  // 生产单域名下这些前缀不属于桌面 SPA：交给系统浏览器，而不是当成工作区文件
  if (RESERVED_SITE_PREFIX_RE.test(decoded)) return { kind: 'external' }

  const lastSegment = decoded.split('/').pop() ?? ''
  if (decoded.startsWith('/') && !FILE_EXT_RE.test(lastSegment) && isAppRoute(decoded)) {
    return { kind: 'route', href: raw }
  }

  if (!workspace) return { kind: 'blocked' }

  // 站内绝对路径既可能是工作区内的绝对文件路径（/opt/...），也可能是相对工作区根的写法（/docs/...）
  const resolved = resolveWithinWorkspace(workspace, decoded)
    ?? (decoded.startsWith('/') ? resolveWithinWorkspace(workspace, decoded.replace(/^\/+/, '')) : null)
  if (!resolved) return { kind: 'blocked' }

  const relative = toRelativeWorkspacePath(workspace, resolved)
  // 工作区根本身 / 归一化失败都不能当文件打开
  if (!relative || relative === resolved || isAbsolutePath(relative)) return { kind: 'blocked' }
  return { kind: 'file', path: relative }
}