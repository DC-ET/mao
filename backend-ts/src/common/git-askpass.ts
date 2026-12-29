/**
 * git askpass 脚本模板与 GIT_TOKEN_* 变量名规则（多注入通道共用）。
 *
 * 独立 leaf 模块的原因：容器模块不得 import git 域 / file 域服务
 * （container-import-constraints.spec.ts 强制），而脚本探针容器侧需要同样的
 * askpass 内容与域名→变量名映射；此处零依赖，宿主与容器两侧均可安全引用。
 * 变量名权威口径仍是 GitCredentialService.envVarNameForDomain，两者必须同式。
 */

/**
 * askpass 脚本内容：从 GIT_TOKEN_{host} 反查 token，用户名固定回 oauth2。
 *
 * 纯 bash 内建（参数展开 / case），不依赖 grep / sed / tr：LOCAL 执行端（尤其
 * Windows 上 Electron 拉起的 Git for Windows）PATH 不一定带 usr/bin，外部命令
 * 找不到时脚本会静默输出空串导致认证失败。
 */
export const ASKPASS = `#!/bin/bash
PROMPT="$1"
case "$PROMPT" in
  *[Uu][Ss][Ee][Rr][Nn][Aa][Mm][Ee]*)
    echo "oauth2"
    exit 0
    ;;
esac
URL="\${PROMPT#*\\'}"
URL="\${URL%%\\'*}"
case "$URL" in
  http://*|https://*) ;;
  *) exit 1 ;;
esac
HOST="\${URL#*://}"
HOST="\${HOST##*@}"
HOST="\${HOST%%/*}"
HOST="\${HOST%%:*}"
VARNAME="GIT_TOKEN_\${HOST//./_}"
VARNAME="\${VARNAME//-/_}"
VALUE="\${!VARNAME}"
if [ -n "$VALUE" ]; then
  echo "$VALUE"
fi
`;

/** git 域名 → GIT_TOKEN_* 环境变量名（`.`/`-` 归一为 `_`）。 */
export function gitTokenEnvKey(domain: string): string {
  return `GIT_TOKEN_${domain.replace(/[.-]/g, '_')}`;
}

/**
 * 注入 GIT_ASKPASS 时必须同时带上的非交互 env（Windows 必需）：
 *
 * Git for Windows 默认安装 Git Credential Manager（`credential.helper=manager`，
 * GUI 助手）；git 取凭据先问 credential.helper、拿不到才回落 GIT_ASKPASS。GCM 无
 * 缓存凭据时会弹自己的图形登录框并挂住命令，`GIT_TERMINAL_PROMPT=0` 只能禁终端
 * 提示、拦不住它。
 * - `GCM_INTERACTIVE=never`：强制 GCM 非交互，不弹任何窗口；
 * - `GIT_CONFIG_PARAMETERS`：在 git 配置最高优先级把 credential.helper 清空（空值
 *   即重置 helper 列表），不让本机 helper 抢在 askpass 前执行（同时确保只用平台按
 *   Agent 允许域下发的 GIT_TOKEN_*）。不用 GIT_CONFIG_COUNT / KEY / VALUE：那组里
 *   的 VALUE 必须是空字符串，而 LOCAL 环境包下发协议会丢弃空值键；该变量整串非空，
 *   经 bash / PowerShell 引号包装后仍解析为 `credential.helper=''`。
 */
export const GIT_ASKPASS_ENV: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  GIT_CONFIG_PARAMETERS: "'credential.helper'=''",
};

/** GIT_ASKPASS_ENV 的新对象副本（调用方直接写入 env map，避免改坏共享常量）。 */
export function gitAskpassEnv(): Record<string, string> {
  return { ...GIT_ASKPASS_ENV };
}
