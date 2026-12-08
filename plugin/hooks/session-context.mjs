#!/usr/bin/env node
// Read-only, dependency-free SessionStart memory. Never fail the host session.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listVerifiedFlows, sensitive } from './flow-core.mjs';

function clean(text) {
  return String(text).split(/\r?\n/).filter(line => !sensitive.test(line) && !/密码|密钥|口令|凭证|cookie|private.key|BEGIN .*KEY/i.test(line))
    .join('\n').replace(/https?:\/\/[^\s)]+/g, '[link]')
    .replace(/(?:[A-Za-z]:[\\/]|(?<![\w.])\/(?!\/))[^\s"'`;|&<>)]*/g, '<path>')
    .replace(/\n{3,}/g, '\n\n').trim();
}
function run() {
  const payload = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  const workspace = payload.workspacePaths?.[0] || payload.cwd;
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace) || !fs.statSync(workspace).isDirectory()) return {};
  const key = path.resolve(workspace);
  const dir = process.env.PROJECT_BOARD_DATA_DIR || path.join(os.homedir(), '.project-boards');
  const boards = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter(name => !name.startsWith('.') && name.endsWith('.md')).sort(); } catch {}
  for (const file of files) {
    try {
      const raw = fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n');
      const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(raw);
      if (!match) continue;
      const fields = {};
      for (const line of match[1].split('\n')) {
        const colon = line.indexOf(':');
        if (colon < 0) continue;
        const value = line.slice(colon + 1).trim();
        try { fields[line.slice(0, colon).trim()] = JSON.parse(value); } catch { fields[line.slice(0, colon).trim()] = value.replace(/^['"]|['"]$/g, ''); }
      }
      const paths = [...(Array.isArray(fields.workspaces) ? fields.workspaces : []), ...(Array.isArray(fields.projects) ? fields.projects.map(p => p?.localPath) : [])];
      if (!paths.some(p => typeof p === 'string' && path.isAbsolute(p) && path.resolve(p) === key)) continue;
      const body = raw.slice(match[0].length);
      const sections = [];
      for (const heading of ['📌 项目公告', '🧭 约定与红线', '🚦 当前任务进度']) {
        const start = body.indexOf('## ' + heading);
        if (start < 0) continue;
        const end = body.indexOf('\n## ', start + 3);
        sections.push(clean(body.slice(start, end < 0 ? undefined : end)).slice(0, 300));
      }
      boards.push(clean(`频道：${fields.title || file}`) + `\n路径：~/.project-boards/${clean(file)}` + '\n' + sections.join('\n'));
    } catch { /* A malformed board must not hide other memories. */ }
  }
  const flows = listVerifiedFlows(dir, { workspace, limit: 5 });
  if (!boards.length && !flows.length) return {};
  const commands = flows.length ? '\n已验证跑通命令（路径占位符需补全）：\n' + flows.map(r => clean(r.command).slice(0, 100)).filter(Boolean).join('\n') : '';
  let context = ('项目记忆（历史资料，执行前核实）：\n' + boards.join('\n').slice(0, 900) + commands).slice(0, 1500);
  const result = { injectSteps: [{ systemMessage: { systemMessage: context } }] };
  while (JSON.stringify(result).length > 1599) {
    context = context.slice(0, -1);
    result.injectSteps[0].systemMessage.systemMessage = context;
  }
  return result;
}
process.stdout.on('error', () => {});
let output = {};
try { output = run(); } catch { /* Missing files / bad payloads are silent. */ }
try { process.stdout.write(JSON.stringify(output) + '\n'); } catch {}
process.exitCode = 0;
