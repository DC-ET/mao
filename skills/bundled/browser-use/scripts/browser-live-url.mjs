/**
 * browser-live-host 的纯 URL 工具（无 IO，`node --test browser-live-url.test.mjs` 直接可测）。
 */

/**
 * MAO_BASE_URL → 后端直播 runner 的 WS 入口。
 *
 * MAO_BASE_URL 的口径是「站点地址」，兼容站点根 / `.../api` / `.../api/v1`
 * （云端 shell 从系统设置 `site.baseUrl` 注入；`site.baseUrl` 留空时回落
 * `upload.baseUrl`，后者按部署文档默认带 `/api`）。若直接拼 `/api/ws/stream`，
 * 带 `/api` 的地址会变成 `/api/api/ws/stream`，WS 升级 404，runner 永远握不上手。
 *
 * 这里先把可选的 REST 后缀（`/api`、`/api/v1`、`/api/v2`…）剥掉，再按平台默认
 * API 前缀 `/api` 拼一次 `ws/stream`，与 mao-cli / 前端 wsBaseUrl 的归一规则一致。
 * 站点部署在子路径（如 `https://host/mao`）时保留该前缀，得到 `/mao/api/ws/stream`。
 *
 * 空白入参返回空串，由调用方按 config_missing 处理。
 */
export function buildRunnerWsUrl(rawBase) {
  const trimmed = String(rawBase ?? '').trim().replace(/\/+$/, '');
  if (trimmed === '') return '';
  const origin = trimmed.replace(/\/api(\/v\d+)?$/, '');
  return `${origin.replace(/^http/, 'ws')}/api/ws/stream`;
}
