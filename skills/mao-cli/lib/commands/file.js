'use strict';

const path = require('path');
const fs = require('fs');
const {
  createCliError,
  requireString,
  requireNumber,
  optionalString,
  optionalNumber,
  optionalSessionId,
  requireSessionId,
  hasHelp,
} = require('../args');
const { request, uploadMultipart, downloadToFile } = require('../http');
const { outputResult, outputBinarySaved } = require('../output');

const HELP = `用法:
  mao file upload --file <路径> [--session-id <id|current>]
  mao file list [--session-id <id|current>]
  mao file delete --id <id>
  mao file download --id <id> --out <路径>
  mao file workspace-list --session-id <id|current> [--filter] [--limit]
  mao file workspace-directory --session-id <id|current> [--dir]
  mao file workspace-read --session-id <id|current> --path <相对路径> [--offset] [--limit]
  mao file workspace-git-status --session-id <id|current>
  mao file workspace-git-diff --session-id <id|current> --path <相对路径>
  mao file project-list --project-key <key> [--filter] [--limit]
  mao file workspace-overview [--kind project|temp|other|channel]
`;

async function handle(ctx) {
  const { subcommand, flags, globals } = ctx;
  if (!subcommand || hasHelp(flags)) {
    process.stdout.write(HELP);
    return;
  }

  const common = {
    baseUrl: globals.baseUrl,
    token: globals.token,
    timeoutMs: globals.timeoutMs,
  };

  switch (subcommand) {
    case 'upload': {
      const filePath = path.resolve(requireString(flags, 'file', '本地文件路径'));
      if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        throw createCliError(`文件不存在: ${filePath}`);
      }
      const sessionId = optionalSessionId(flags);
      const fields = {};
      if (sessionId !== undefined) fields.sessionId = sessionId;
      const result = await uploadMultipart({
        ...common,
        method: 'POST',
        path: '/files/upload',
        fields,
        files: [{
          fieldName: 'file',
          filePath,
          filename: path.basename(filePath),
        }],
      });
      outputResult(result, globals);
      return;
    }
    case 'list': {
      const result = await request({
        ...common,
        method: 'GET',
        path: '/files',
        query: { sessionId: optionalSessionId(flags) },
      });
      outputResult(result, globals);
      return;
    }
    case 'delete': {
      const id = requireNumber(flags, 'id', '文件 ID');
      const result = await request({ ...common, method: 'DELETE', path: `/files/${id}` });
      outputResult(result, globals);
      return;
    }
    case 'download': {
      const id = requireNumber(flags, 'id', '文件 ID');
      const out = path.resolve(requireString(flags, 'out', '输出路径'));
      const saved = await downloadToFile({
        ...common,
        method: 'GET',
        path: `/files/${id}/download`,
        outPath: out,
      });
      if (globals.json) {
        outputResult({ path: saved.path, bytes: saved.bytes, contentType: saved.contentType }, { json: true });
      } else {
        outputBinarySaved(saved.path, saved.bytes);
      }
      return;
    }
    case 'workspace-list': {
      const sessionId = requireSessionId(flags);
      const result = await request({
        ...common,
        method: 'GET',
        path: '/files/workspace-list',
        query: {
          sessionId,
          filter: optionalString(flags, 'filter'),
          limit: optionalNumber(flags, 'limit'),
        },
      });
      outputResult(result, globals);
      return;
    }
    case 'workspace-directory': {
      const sessionId = requireSessionId(flags);
      const result = await request({
        ...common,
        method: 'GET',
        path: '/files/workspace-directory',
        query: {
          sessionId,
          dir: optionalString(flags, 'dir'),
        },
      });
      outputResult(result, globals);
      return;
    }
    case 'workspace-read': {
      const sessionId = requireSessionId(flags);
      const fileRelPath = requireString(flags, 'path', '工作区相对路径');
      const result = await request({
        ...common,
        method: 'GET',
        path: '/files/workspace-read',
        query: {
          sessionId,
          path: fileRelPath,
          offset: optionalNumber(flags, 'offset'),
          limit: optionalNumber(flags, 'limit'),
        },
      });
      outputResult(result, globals);
      return;
    }
    case 'workspace-git-status': {
      const sessionId = requireSessionId(flags);
      const result = await request({
        ...common,
        method: 'GET',
        path: '/files/workspace-git-status',
        query: { sessionId },
      });
      outputResult(result, globals);
      return;
    }
    case 'workspace-git-diff': {
      const sessionId = requireSessionId(flags);
      const fileRelPath = requireString(flags, 'path', '工作区相对路径');
      const result = await request({
        ...common,
        method: 'GET',
        path: '/files/workspace-git-diff',
        query: { sessionId, path: fileRelPath },
      });
      outputResult(result, globals);
      return;
    }
    case 'project-list': {
      const projectKey = requireString(flags, 'project-key', '云端项目 key');
      const result = await request({
        ...common,
        method: 'GET',
        path: '/files/project-list',
        query: {
          projectKey,
          filter: optionalString(flags, 'filter'),
          limit: optionalNumber(flags, 'limit'),
        },
      });
      outputResult(result, globals);
      return;
    }
    case 'workspace-overview': {
      // 2026-12：给 Agent 一个「项目 slug 从哪来」的入口（创建 SCRIPT 哨兵需要 <项目slug>/<子路径>）。
      const kind = optionalString(flags, 'kind');
      const KINDS = new Set(['project', 'temp', 'other', 'channel']);
      if (kind !== undefined && !KINDS.has(kind.toLowerCase())) {
        throw createCliError('--kind 只能是 project / temp / other / channel');
      }
      const result = await request({ ...common, method: 'GET', path: '/files/workspace-overview' });
      if (kind === undefined) {
        outputResult(result, globals);
      } else {
        // request() 返回完整信封 { code, message, data }（见 lib/http.js），entries 在 data 里；
        // 过滤后仍按信封回填，交给 outputResult 解 data。
        const normalized = kind.toLowerCase();
        const data = result?.data ?? {};
        const entries = Array.isArray(data.entries)
          ? data.entries.filter((entry) => entry?.kind === normalized)
          : [];
        outputResult({ ...result, data: { ...data, entries } }, globals);
      }
      return;
    }
    default:
      throw createCliError(`未知 file 子命令: ${subcommand}\n${HELP}`);
  }
}

module.exports = { handle, HELP };
