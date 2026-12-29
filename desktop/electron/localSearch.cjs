'use strict'

// glob_search / grep_search 领域逻辑（自 main.cjs 抽出，技术方案 2026-11-19 §5.2）。
// 不依赖 Electron：rg 探测缓存与 execFile 都在工厂闭包内，单测可注入假 execFile 走 Node 回退；
// 路径解析与 currentWorkspace 由调用方注入（D3：模块不持有可变工作区状态）。

const fs = require('fs')
const path = require('path')

function createLocalSearch({ resolveWorkspacePath, getCurrentWorkspace, execFileImpl } = {}) {
  const execFile = execFileImpl || require('child_process').execFile

  let rgAvailable = null
  async function isRgAvailable() {
    if (rgAvailable !== null) return rgAvailable
    try {
      await new Promise((resolve, reject) => {
        execFile('rg', ['--version'], { windowsHide: true }, (err) => err ? reject(err) : resolve())
      })
      rgAvailable = true
    } catch {
      rgAvailable = false
    }
    return rgAvailable
  }

  async function handleLocalGlobSearch(args, workspace, maoSessionId) {
    const pattern = args.pattern
    if (!pattern) return { files: [], error: 'pattern is required' }

    const headLimit = args.head_limit || 100
    const resolvedPath = args.path
      ? resolveWorkspacePath(args.path, workspace, maoSessionId)
      : (workspace || getCurrentWorkspace() || '.')

    try {
      const scope = resolveSearchScope(resolvedPath)
      let files = []
      if (await isRgAvailable()) {
        files = await globWithRg(pattern, scope, headLimit)
      } else {
        files = globWithNode(pattern, scope, headLimit)
      }

      const truncated = files.length >= headLimit
      return {
        files,
        search_root: scope.cwd,
        truncated,
        total_matched: files.length
      }
    } catch (e) {
      return { files: [], error: e.message }
    }
  }

  function globWithRg(pattern, scope, headLimit) {
    return new Promise((resolve, reject) => {
      execFile('rg', ['--files', '--glob', pattern, scope.rgTarget], { cwd: scope.cwd, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
        if (err && !stdout) return reject(err)
        const lines = (stdout || '').split('\n').filter(Boolean).slice(0, headLimit)
        resolve(lines.map(l => relativizeRgPath(l, scope.cwd)))
      })
    })
  }

  async function handleLocalGrepSearch(args, workspace, maoSessionId) {
    const pattern = args.pattern
    if (!pattern) return { matches: [], error: 'pattern is required' }

    const glob = args.glob || null
    const ignoreCase = args.ignore_case || false
    const contextLines = args.context_lines || 0
    const maxOutputChars = args.max_output_chars || 10000
    const resolvedPath = args.path
      ? resolveWorkspacePath(args.path, workspace, maoSessionId)
      : (workspace || getCurrentWorkspace() || '.')
    const workspaceRoot = workspace || getCurrentWorkspace() || '.'

    try {
      const scope = resolveSearchScope(resolvedPath)
      if (await isRgAvailable()) {
        return await grepWithRg(pattern, scope, workspaceRoot, glob, ignoreCase, contextLines, maxOutputChars)
      } else {
        return grepWithNode(pattern, scope, workspaceRoot, glob, ignoreCase, contextLines, maxOutputChars)
      }
    } catch (e) {
      return { matches: [], error: e.message }
    }
  }

  function grepWithRg(pattern, scope, workspaceRoot, glob, ignoreCase, contextLines, maxOutputChars) {
    return new Promise((resolve) => {
      // --json 输出为结构化事件（match/context 各自带 path/line_number/lines），
      // 规避文本输出中「路径/内容含冒号或短横线」的歧义，并直接区分命中与上下文。
      const cmd = ['--json']
      if (ignoreCase) cmd.push('--ignore-case')
      if (contextLines > 0) { cmd.push('--context'); cmd.push(String(contextLines)) }
      if (glob) { cmd.push('--glob'); cmd.push(glob) }
      cmd.push('-e', pattern)
      cmd.push(scope.rgTarget)

      execFile('rg', cmd, { cwd: scope.cwd, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
        if (err && !stdout) return resolve({ matches: [], truncated: false, total_matches: 0 })

        const { matches, truncated, totalMatches } = parseRgJsonOutput(
          stdout || '', scope, workspaceRoot, contextLines, maxOutputChars,
        )
        resolve({ matches, truncated, total_matches: totalMatches })
      })
    })
  }

  return {
    handleGlobSearch: handleLocalGlobSearch,
    handleGrepSearch: handleLocalGrepSearch,
  }
}

function resolveSearchScope(resolvedPath) {
  let stat
  try {
    stat = fs.statSync(resolvedPath)
  } catch {
    throw new Error(`Search path does not exist or is not accessible: ${resolvedPath}`)
  }
  if (stat.isFile()) {
    const cwd = path.dirname(resolvedPath)
    return { cwd, rgTarget: path.basename(resolvedPath), singleFile: resolvedPath }
  }
  return { cwd: resolvedPath, rgTarget: '.', singleFile: null }
}

function outputFilePath(scope, rgFilePath, workspaceRoot) {
  if (scope.singleFile) {
    const normalized = path.normalize(scope.singleFile)
    if (workspaceRoot && normalized.startsWith(path.normalize(workspaceRoot))) {
      return toPosixPath(path.relative(workspaceRoot, normalized))
    }
    return toPosixPath(path.basename(normalized))
  }
  return relativizeRgPath(rgFilePath, scope.cwd)
}

/**
 * 结果里的相对路径统一成正斜杠。rg 在 Windows 上输出反斜杠，而 minimatch 的目录限定 pattern、
 * 单测与下游展示都按正斜杠口径；不统一的话 Windows 上 Node 回退的 `deep/*.txt` 这类 pattern 永远不命中。
 */
function toPosixPath(p) {
  return path.sep === '\\' ? p.replace(/\\/g, '/') : p
}

function relativizeRgPath(filePath, searchRoot) {
  const trimmed = filePath.startsWith('./') ? filePath.slice(2) : filePath
  if (path.isAbsolute(trimmed)) {
    const normalized = path.normalize(trimmed)
    return toPosixPath(normalized.startsWith(searchRoot) ? path.relative(searchRoot, normalized) : normalized)
  }
  return toPosixPath(path.normalize(trimmed))
}

function globWithNode(pattern, scope, headLimit) {
  const { minimatch } = require('minimatch')
  const files = []
  const searchRoot = scope.cwd

  function walk(dir) {
    if (files.length >= headLimit) return
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (files.length >= headLimit) return
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        walk(fullPath)
      } else if (entry.isFile()) {
        const relative = toPosixPath(path.relative(searchRoot, fullPath))
        if (minimatch(relative, pattern) || minimatch(entry.name, pattern)) {
          files.push(relative)
        }
      }
    }
  }

  walk(searchRoot)
  return files
}

function parseRgJsonOutput(stdout, scope, workspaceRoot, contextLines, maxOutputChars) {
  const lineContentByFile = new Map()
  const matches = []

  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (event == null || (event.type !== 'match' && event.type !== 'context')) continue
    const data = event.data
    const rawPath = data?.path?.text
    if (typeof rawPath !== 'string' || !Number.isInteger(data?.line_number)) continue
    const file = outputFilePath(scope, rawPath, workspaceRoot)
    const content = typeof data.lines?.text === 'string' ? data.lines.text.replace(/\r?\n$/, '') : ''
    let lines = lineContentByFile.get(file)
    if (!lines) {
      lines = new Map()
      lineContentByFile.set(file, lines)
    }
    lines.set(data.line_number, content)
    if (event.type === 'match') {
      matches.push({ file, line: data.line_number, content })
    }
  }

  if (contextLines > 0) {
    for (const match of matches) {
      const lines = lineContentByFile.get(match.file)
      if (!lines) continue
      const before = []
      for (let line = match.line - contextLines; line < match.line; line++) {
        if (lines.has(line)) before.push(lines.get(line))
      }
      const after = []
      for (let line = match.line + 1; line <= match.line + contextLines; line++) {
        if (lines.has(line)) after.push(lines.get(line))
      }
      if (before.length > 0) match.context_before = before
      if (after.length > 0) match.context_after = after
    }
  }

  const out = []
  let totalMatches = 0
  let charsUsed = 0
  let truncated = false
  for (const match of matches) {
    const entrySize = JSON.stringify(match).length
    if (charsUsed + entrySize > maxOutputChars) {
      truncated = true
      break
    }
    out.push(match)
    totalMatches++
    charsUsed += entrySize
  }
  return { matches: out, truncated, totalMatches }
}

function grepWithNode(pattern, scope, workspaceRoot, glob, ignoreCase, contextLines, maxOutputChars) {
  const { minimatch } = require('minimatch')
  const flags = ignoreCase ? 'i' : ''
  let regex
  try {
    regex = new RegExp(pattern, flags)
  } catch {
    return { matches: [], error: 'Invalid regex pattern: ' + pattern }
  }

  const matches = []
  let totalMatches = 0
  let charsUsed = 0
  let truncated = false

  function scanFile(fullPath) {
    if (truncated) return
    if (glob && !minimatch(path.basename(fullPath), glob)) return

    let lines
    try { lines = fs.readFileSync(fullPath, 'utf-8').split('\n') } catch { return }

    const relative = outputFilePath(scope, fullPath, workspaceRoot)

    for (let i = 0; i < lines.length; i++) {
      if (regex.test(lines[i])) {
        const match = { file: relative, line: i + 1, content: lines[i] }

        if (contextLines > 0) {
          const before = []
          for (let c = Math.max(0, i - contextLines); c < i; c++) before.push(lines[c])
          const after = []
          for (let c = i + 1; c <= Math.min(lines.length - 1, i + contextLines); c++) after.push(lines[c])
          if (before.length > 0) match.context_before = before
          if (after.length > 0) match.context_after = after
        }

        const entrySize = JSON.stringify(match).length
        if (charsUsed + entrySize > maxOutputChars) {
          truncated = true
          break
        }

        matches.push(match)
        totalMatches++
        charsUsed += entrySize
      }
    }
  }

  function walk(dir) {
    if (truncated) return
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }

    for (const entry of entries) {
      if (truncated) return
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        walk(fullPath)
      } else if (entry.isFile()) {
        scanFile(fullPath)
      }
    }
  }

  if (scope.singleFile) {
    scanFile(scope.singleFile)
  } else {
    walk(scope.cwd)
  }
  return { matches, truncated, total_matches: totalMatches }
}

module.exports = { createLocalSearch }
