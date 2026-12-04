const pty = require('node-pty')
const os = require('os')

class TerminalManager {
  constructor() {
    /** @type {Map<string, {pty: import('node-pty').IPty, shell: string, cwd: string, createdAt: number}>} */
    this.sessions = new Map()
    this.nextId = 1
    /** @type {(() => Promise<object>)|null} */
    this.envProvider = null
  }

  /**
   * Set environment provider function
   * @param {() => Promise<object>} provider
   */
  setEnvProvider(provider) {
    this.envProvider = provider
  }

  /**
   * 创建新的终端会话
   * @param {object} options
   * @param {string} [options.cwd] - 初始工作目录
   * @param {number} [options.cols] - 列数
   * @param {number} [options.rows] - 行数
   * @param {string} [options.shell] - 指定 shell 路径
   * @param {object} [options.shellEnv] - 会话 shell 环境包（服务端下发，技术方案 2026-12-04），
   *   由主进程用 localShell 的 mergeSessionShellEnv 合并后再传入 options.env
   * @returns {Promise<{ id: string, shell: string, cwd: string }>}
   */
  async create(options = {}) {
    const id = `term_${this.nextId++}`
    const shell = options.shell || this._detectShell()
    const cwd = options.cwd || os.homedir()

    const baseEnv = this.envProvider ? await this.envProvider() : process.env
    // 会话环境包（技术方案 2026-12-04）：由 main.cjs 的 mergeEnv 预先合并成 options.env；
    // 独立使用时也可以直接传 options.env。TERM / COLORTERM 永远最后覆盖。
    const sessionEnv = options.env && typeof options.env === 'object' ? options.env : {}
    const ptyProcess = pty.spawn(shell, [], {
      name: 'xterm-256color',
      cols: options.cols || 80,
      rows: options.rows || 24,
      cwd,
      env: {
        ...baseEnv,
        ...sessionEnv,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
      },
    })

    const session = {
      id,
      pty: ptyProcess,
      shell,
      cwd,
      createdAt: Date.now(),
    }

    this.sessions.set(id, session)
    return { id, shell, cwd }
  }

  /**
   * 向终端写入数据（键盘输入）
   * @param {string} id
   * @param {string} data
   */
  write(id, data) {
    const session = this.sessions.get(id)
    if (session) {
      session.pty.write(data)
    }
  }

  /**
   * 调整终端尺寸
   * @param {string} id
   * @param {number} cols
   * @param {number} rows
   */
  resize(id, cols, rows) {
    const session = this.sessions.get(id)
    if (session) {
      session.pty.resize(cols, rows)
    }
  }

  /**
   * 关闭终端会话
   * @param {string} id
   */
  kill(id) {
    const session = this.sessions.get(id)
    if (session) {
      session.pty.kill()
      this.sessions.delete(id)
    }
  }

  /**
   * 关闭所有终端会话（应用退出时调用）
   */
  killAll() {
    for (const [, session] of this.sessions) {
      session.pty.kill()
    }
    this.sessions.clear()
  }

  /**
   * 检测用户默认 shell
   * @returns {string}
   */
  _detectShell() {
    if (process.env.SHELL) {
      return process.env.SHELL
    }
    return process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash'
  }

  /**
   * 获取终端会话列表
   * @returns {Array<{id: string, shell: string, cwd: string, createdAt: number}>}
   */
  list() {
    return Array.from(this.sessions.values()).map(s => ({
      id: s.id,
      shell: s.shell,
      cwd: s.cwd,
      createdAt: s.createdAt,
    }))
  }
}

module.exports = { TerminalManager }
