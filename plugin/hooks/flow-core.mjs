import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
const categories = ['build','test','flash','deploy','script','recovered'];
const sources = ['codex','claude','antigravity','cli'];
export const sensitive = /password|passwd|token|secret|authorization|bearer|api_key|(?:sk-|AKIA)[a-z0-9]{12,}|:\/\/[^\s/]+:[^\s/]+@/i;
export function workspaceKey(value = '') {
  if (/^ws:[a-f0-9]{32}$/.test(value)) return value;
  return 'ws:' + createHash('sha256').update(path.resolve(value.replace(/^~(?=\/|$)/, os.homedir()))).digest('hex').slice(0,32);
}
export function safeCommand(command) {
  if (typeof command !== 'string' || sensitive.test(command)) return null;
  return command.replace(/(?:[A-Za-z]:[\\/]|(?<![\w.])\/(?!\/))[^\s"'`;|&<>)]*/g, '<path>').slice(0, 1000).trim();
}
export function classifyVerifiedCommand(command, prevFailed = false) {
  if (!safeCommand(command)) return null;
  const parts = command.split(/&&|\|\||[;|\n]/).map(s => s.trim()).filter(Boolean);
  const noise = /^(?:(?:command|env)\s+)?(?:ls|cat|head|tail|sed|awk|grep|rg|find|pwd|echo|which|wc|stat|file|git\s+(?:status|diff|log|show|branch))\b/i;
  const active = parts.filter(s => !noise.test(s) && !/^cd\s/.test(s));
  if (!active.length) return null;
  for (const s of active) {
    // Match executable/subcommands, never words embedded in quoted read-only output.
    const c = s.replace(/^(?:(?:\w+=[^\s]+|sudo|command|env|npx)\s+)*/, '');
    if (/^(?:\S*\/)?(?:flash|burn|esptool(?:\.py)?|tyutool|bk_loader)\b|^(?:clix|\S+)\s+(?:flash|burn)\b/i.test(c)) return 'flash';
    if (/^(?:deploy|kubectl|helm|scp|rsync)\b|^(?:gh\s+release|docker\s+push)\b|^(?:npm|pnpm|yarn)\s+(?:run\s+)?deploy\b/i.test(c)) return 'deploy';
    if (/^(?:pytest|vitest|jest)\b|^(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b|^(?:go|cargo)\s+test\b|^(?:python3?\s+)?(?:\S*\/)?test_[\w.-]+\.py\b/i.test(c)) return 'test';
    if (/^(?:build|make|cmake|tos|tsc|esbuild)\b|^(?:cargo|go)\s+build\b|^(?:npm|pnpm|yarn)\s+(?:run\s+)?build\b/i.test(c)) return 'build';
    if (/^(?:clix\b|python3?\s+tools\/|\.\/scripts\/|(?:npm|pnpm|yarn)\s+run\b)/i.test(c)) return 'script';
  }
  return prevFailed ? 'recovered' : null;
}
export function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
export function atomicJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try { fs.writeFileSync(tmp, JSON.stringify(value), {mode:0o600}); fs.renameSync(tmp, file); }
  finally { try { fs.unlinkSync(tmp); } catch {} }
}
export function listVerifiedFlows(dataDir, options = {}) {
  const rows = readJson(path.join(dataDir, '.verified-flows.json'), []);
  if (!Array.isArray(rows)) return [];
  return rows.filter(r => r && typeof r.command === 'string' && categories.includes(r.category) && sources.includes(r.source) && /^ws:[a-f0-9]{32}$/.test(r.workspace) && safeCommand(r.command) === r.command &&
    (!options.workspace || r.workspace === workspaceKey(options.workspace)) && (!options.category || r.category === options.category) &&
    (!options.query || r.command.toLowerCase().includes(options.query.toLowerCase())))
    .map(r => ({workspace:r.workspace, category:r.category, command:r.command, signature:createHash('sha256').update(r.command.replace(/\s+/g, ' ')).digest('hex'), source:r.source, verifiedAt:Number.isNaN(Date.parse(r.verifiedAt)) ? new Date(0).toISOString() : new Date(r.verifiedAt).toISOString(), count: Number.isSafeInteger(r.count) && r.count > 0 ? r.count : 1}))
    .sort((a,b) => String(b.verifiedAt).localeCompare(String(a.verifiedAt))).slice(0, Math.min(900, Math.max(1, options.limit || 50)));
}
export function recordVerifiedFlow(dataDir, entry) {
  const command = safeCommand(entry.command);
  if (!categories.includes(entry.category) || !sources.includes(entry.source) || !command || !classifyVerifiedCommand(entry.command, entry.category === 'recovered')) return null;
  const workspace = workspaceKey(entry.workspace);
  const signature = createHash('sha256').update(command.replace(/\s+/g, ' ')).digest('hex');
  const file = path.join(dataDir, '.verified-flows.json');
  const rows = listVerifiedFlows(dataDir, {limit:900});
  const index = rows.findIndex(r => r.workspace === workspace && r.category === entry.category && r.signature === signature);
  const row = {workspace, category: entry.category, command, signature, source: entry.source, verifiedAt: new Date().toISOString(), count: index < 0 ? 1 : rows[index].count + 1};
  if (index >= 0) rows.splice(index,1);
  rows.unshift(row);
  const counts = new Map();
  atomicJson(file, rows.filter(r => { if (!counts.has(r.workspace) && counts.size >= 60) return false; const n = counts.get(r.workspace) || 0; counts.set(r.workspace,n+1); return n < 15; }));
  return row;
}

function removeOwner(lock, owner) {
  try {
    fs.unlinkSync(path.join(lock, owner));
    fs.rmdirSync(lock);
  } catch (error) {
    // Another writer may already have replaced the empty directory with its own lock.
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code ?? "")) throw error;
  }
}

export function withRecordLock(file, update) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lock = file + ".lock";
  const owner = `${process.pid}-${randomUUID()}`;
  const staging = `${lock}.${owner}`;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 5000;
  fs.mkdirSync(staging, { mode: 0o700 });
  try {
    // Publish an already populated directory. A live owner's directory cannot be replaced.
    fs.writeFileSync(path.join(staging, owner), "", { mode: 0o600 });
    for (;;) {
      try {
        fs.renameSync(staging, lock);
        break;
      } catch (error) {
        if (!["ENOTEMPTY", "EEXIST", "EPERM", "EACCES"].includes(error.code ?? "")) throw error;
      }
      let markers;
      try {
        markers = fs.readdirSync(lock);
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      for (const marker of markers) {
        const pid = /^(\d+)-[\da-f-]{36}$/.exec(marker)?.[1];
        if (!pid) continue;
        try { process.kill(Number(pid), 0); }
        catch (error) {
          if (error.code === "ESRCH") removeOwner(lock, marker);
        }
      }
      if (Date.now() >= deadline) throw new Error("记录文件繁忙，请重试");
      Atomics.wait(pause, 0, 0, 20);
    }
    try { return update(); }
    finally { removeOwner(lock, owner); }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
