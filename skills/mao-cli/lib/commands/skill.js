'use strict';

const fs = require('fs');
const path = require('path');
const {
  createCliError,
  requireString,
  requireNumber,
  requireSessionId,
  optionalString,
  optionalNumber,
  optionalBoolean,
  hasHelp,
} = require('../args');
const { request, uploadMultipart, downloadToFile } = require('../http');
const { outputResult, outputBinarySaved } = require('../output');

const HELP = `用法:
  mao skill list
  mao skill get --name <名称> [--folder <绝对路径>]
  mao skill upload --dir <技能目录>
  mao skill delete --name <名称> [--folder <绝对路径>]
  mao skill sync-package --session-id <id|current> [--out <路径>]
  mao skill bundle-get --name <名称> [--owner <用户id>] [--out <路径>]
  mao skill bundle-import --bundle-file <路径>|--bundle-json '<JSON>' [--confirm true|false]

说明:
  --folder  列表行级「路径」（绝对），仅查看/删除有效。同一用户存在多个
            frontmatter 同名技能目录时，不传会返回 409 并列全部候选目录，
            带上它才精确寻址到要操作的那一个。
  bundle-get / bundle-import 为 mao-skill-bundle v1 导出/导入：
  --owner 缺省=系统技能（需 skill:read）；导出本人技能无需管理员权限。
  导入写系统技能目录，需 skill:write；--confirm false 时只预览不落盘。
`;

function collectSkillFiles(dirPath) {
  const abs = path.resolve(dirPath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    throw createCliError(`技能目录不存在: ${abs}`);
  }

  const skillMd = path.join(abs, 'SKILL.md');
  if (!fs.existsSync(skillMd)) {
    throw createCliError(`目录缺少 SKILL.md: ${abs}`);
  }

  const skillName = path.basename(abs);
  const files = [];

  function walk(current, relativeBase) {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(current, entry.name);
      const rel = relativeBase ? `${relativeBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        files.push({
          fieldName: 'files',
          filePath: full,
          filename: `${skillName}/${rel}`,
        });
      }
    }
  }

  walk(abs, '');
  if (files.length === 0) {
    throw createCliError('技能目录为空');
  }
  return files;
}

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
    case 'list': {
      const result = await request({ ...common, method: 'GET', path: '/user-skills' });
      outputResult(result, globals);
      return;
    }
    case 'get': {
      const name = requireString(flags, 'name', '技能名称');
      const folder = optionalString(flags, 'folder');
      const result = await request({
        ...common,
        method: 'GET',
        path: `/user-skills/${encodeURIComponent(name)}`,
        query: { folder },
      });
      outputResult(result, globals);
      return;
    }
    case 'upload': {
      const dir = requireString(flags, 'dir', '技能目录路径');
      const files = collectSkillFiles(dir);
      const result = await uploadMultipart({
        ...common,
        method: 'POST',
        path: '/user-skills/upload',
        files,
      });
      outputResult(result, globals);
      return;
    }
    case 'delete': {
      const name = requireString(flags, 'name', '技能名称');
      // folder：列表行级 folderPath，同一用户存在多个 frontmatter 同名技能目录时按名删除会 409，
      // 带上它才精确落到要删的那一个
      const folder = optionalString(flags, 'folder');
      const result = await request({
        ...common,
        method: 'DELETE',
        path: `/user-skills/${encodeURIComponent(name)}`,
        query: { folder },
      });
      outputResult(result, globals);
      return;
    }
    case 'sync-package': {
      const sessionId = requireSessionId(flags);
      const out = optionalString(flags, 'out') || `skills-sync-${sessionId}.zip`;
      const saved = await downloadToFile({
        ...common,
        method: 'POST',
        path: '/skills/sync-package',
        query: { sessionId },
        outPath: path.resolve(out),
      });
      if (globals.json) {
        outputResult({ path: saved.path, bytes: saved.bytes, contentType: saved.contentType }, { json: true });
      } else {
        outputBinarySaved(saved.path, saved.bytes);
      }
      return;
    }
    case 'bundle-get': {
      const name = requireString(flags, 'name', '技能名称');
      const owner = optionalNumber(flags, 'owner');
      const result = await request({
        ...common,
        method: 'GET',
        path: `/skill-bundles/${encodeURIComponent(name)}`,
        query: owner === undefined ? undefined : { owner },
      });
      const out = optionalString(flags, 'out');
      if (out !== undefined) {
        // 导出包是 JSON 文档；--out 便于把 bundle 存盘后随包分发。
        const target = path.resolve(out);
        fs.writeFileSync(target, JSON.stringify(result, null, 2));
        if (globals.json) {
          outputResult({ path: target, bytes: Buffer.byteLength(JSON.stringify(result)) }, { json: true });
        } else {
          process.stdout.write(`已保存 ${target}\n`);
        }
        return;
      }
      outputResult(result, globals);
      return;
    }
    case 'bundle-import': {
      const bundleFile = optionalString(flags, 'bundle-file');
      const bundleJson = optionalString(flags, 'bundle-json');
      if ((bundleFile === undefined) === (bundleJson === undefined)) {
        throw createCliError('请二选一传入 --bundle-file 或 --bundle-json');
      }
      let bundle;
      if (bundleFile !== undefined) {
        try {
          bundle = JSON.parse(fs.readFileSync(path.resolve(bundleFile), 'utf8'));
        } catch (e) {
          throw createCliError(`读取 bundle 文件失败: ${e.message}`);
        }
      } else {
        try {
          bundle = JSON.parse(bundleJson);
        } catch {
          throw createCliError('--bundle-json 必须是合法 JSON');
        }
      }
      const confirm = optionalBoolean(flags, 'confirm');
      const result = await request({
        ...common,
        method: 'POST',
        path: '/skill-bundle/import',
        body: { bundle, confirm: confirm === true },
      });
      outputResult(result, globals);
      return;
    }
    default:
      throw createCliError(`未知 skill 子命令: ${subcommand}\n${HELP}`);
  }
}

module.exports = { handle, HELP };
