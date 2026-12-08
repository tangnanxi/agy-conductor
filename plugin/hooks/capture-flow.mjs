#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {classifyVerifiedCommand, recordVerifiedFlow, workspaceKey, readJson, atomicJson, sensitive} from './flow-core.mjs';
const srcIdx = process.argv.indexOf('--source');
const explicitSource = srcIdx >= 0 && /^(codex|claude|antigravity|cli)$/.test(process.argv[srcIdx + 1] || '') ? process.argv[srcIdx + 1] : '';
try {
  const p = JSON.parse(fs.readFileSync(0, 'utf8'));
  const name = p.tool_name || p.toolCall?.name || '';
  if (/^(?:Bash|bash|exec_command|shell|shell_command|run_command)$/.test(name)) {
    const input = p.tool_input || p.toolCall?.args || {};
    const command = input.command || input.cmd || input.CommandLine;
    const workspace = p.cwd || p.workspacePaths?.[0];
    if (typeof command === 'string' && typeof workspace === 'string' && !sensitive.test(command)) {
      const dir = path.join(os.homedir(), '.project-boards');
      const file = path.join(dir, '.flow-hook-state.json');
      const key = workspaceKey(workspace) + ':' + workspaceKey(String(p.session_id || p.conversationId || 'default'));
      const state = readJson(file, {});
      let response = p.tool_response ?? p.tool_result ?? {};
      if (typeof response === 'string') { try { response = JSON.parse(response); } catch { response = {output:response}; } }
      const code = p.exitCode ?? response.exitCode ?? response.exit_code ?? response.code;
      const text = JSON.stringify(response);
      const failed = Boolean(p.error || response.error || response.is_error || p.is_error) || (code != null && Number(code) !== 0) || /(?:exited with (?:code|status)|exit code|Process exited with code)\s*[:=]?\s*-?[1-9]\d*/i.test(text);
      const success = !failed && (Number(code) === 0 || /(?:exited with (?:code|status)|exit code|Process exited with code)\s*[:=]?\s*0\b/i.test(text) || p.tool_response != null || p.tool_result != null);
      const previous = state[key];
      if (failed) state[key] = Date.now();
      else if (success) {
        const category = classifyVerifiedCommand(command, typeof previous === 'number' && Date.now()-previous < 600000);
        if (category) { recordVerifiedFlow(dir, {workspace, command, category, source: explicitSource || (name === 'run_command' ? 'antigravity' : name === 'Bash' ? 'claude' : 'codex')}); delete state[key]; }
      }
      atomicJson(file, Object.fromEntries(Object.entries(state).filter(([,v]) => typeof v === 'number' && Date.now()-v < 600000).slice(-100)));
    }
  }
} catch {}
process.stdout.write('{}\n');
process.exitCode = 0;
