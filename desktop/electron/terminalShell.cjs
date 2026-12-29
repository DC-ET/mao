'use strict'

/**
 * 内嵌终端（本机 IPC / 中继主机）的默认 shell 探测。
 *
 * Windows 没有 POSIX shell，系统 PATH 里也不存在 /bin/bash，统一走 PowerShell
 * （与 Agent 命令执行壳同口径）；其它平台沿用 SHELL 优先、darwin /bin/zsh、
 * 其余 /bin/bash。Windows 上忽略 SHELL（从 Git Bash 启动时它可能是 MSYS 路径）。
 */
function detectShell(platform = process.platform, env = process.env) {
  if (platform === 'win32') return 'powershell.exe'
  if (env.SHELL) return env.SHELL
  return platform === 'darwin' ? '/bin/zsh' : '/bin/bash'
}

module.exports = { detectShell }
