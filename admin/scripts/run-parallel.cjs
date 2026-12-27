#!/usr/bin/env node
/**
 * 并行执行多条命令：全部成功才退出 0；任一失败立即终止其余命令并以非 0 退出。
 * 用法：node scripts/run-parallel.cjs "<cmd1>" "<cmd2>"
 *
 * 构建脚本用：vue-tsc 类型检查与 vite 打包互不依赖，并行跑墙钟取两者较大值；
 * 两者都通过才继续后面的产物校验与发布（任一失败即中止）。
 */
const { spawn } = require('node:child_process')

const cmds = process.argv.slice(2)
if (cmds.length === 0) {
  console.error('用法：node scripts/run-parallel.cjs "<cmd1>" "<cmd2>"')
  process.exit(2)
}

const children = []
let remaining = cmds.length
let exitCode = 0

function killOthers(except) {
  for (const child of children) {
    if (child === except || child.exitCode !== null || child.signalCode !== null) continue
    try {
      child.kill('SIGTERM')
    } catch {
      // 进程可能已退出
    }
  }
}

function finish(code) {
  if (exitCode === 0) exitCode = code === 0 ? 0 : (code ?? 1)
  remaining -= 1
  if (remaining <= 0) process.exit(exitCode)
}

for (const cmd of cmds) {
  const child = spawn(cmd, { shell: true, stdio: 'inherit', env: process.env })
  children.push(child)
  child.on('error', (err) => {
    console.error(`[run-parallel] 启动失败：${cmd}\n${err.message}`)
    killOthers(child)
    finish(1)
  })
  child.on('exit', (code, signal) => {
    if (code !== 0) {
      console.error(`[run-parallel] 命令失败（${signal ?? code}）：${cmd}`)
      killOthers(child)
      finish(code ?? 1)
    } else {
      finish(0)
    }
  })
}

// Ctrl+C / 终止信号：连带结束子进程
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    killOthers(null)
    process.exit(130)
  })
}
