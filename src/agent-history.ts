import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {classifyVerifiedCommand, listVerifiedFlows, safeCommand, workspaceKey, type FlowOptions, type FlowSource, type FlowCategory} from './verified-flows.js';
export interface HistoryFlow {command: string; workspace: string; category: FlowCategory; source: FlowSource; verifiedAt: string; origin: 'verified' | 'history'}
export interface AgentHistoryAdapter {source: FlowSource; search(options: FlowOptions): HistoryFlow[]}
function files(root: string): string[] {
  const found: {file:string; time:number}[] = [];
  function walk(dir: string) { try { for (const e of fs.readdirSync(dir, {withFileTypes:true})) { const f = path.join(dir,e.name); if (e.isDirectory()) walk(f); else if (e.isFile() && e.name.endsWith('.jsonl')) found.push({file:f,time:fs.statSync(f).mtimeMs}); } } catch {} }
  walk(root); return found.sort((a,b)=>b.time-a.time).slice(0,40).map(x=>x.file);
}
function parse(value: any): any { if (typeof value !== 'string') return value || {}; try {return JSON.parse(value);} catch {return {output:value};} }
function success(value: any): boolean {
  const v = parse(value), s = JSON.stringify(v);
  if (v.is_error || v.error || /(?:exit(?:ed)?(?: with)? (?:code|status)|exit_code)\s*["':= ]*-[1-9]\d*|(?:exit(?:ed)?(?: with)? (?:code|status)|exit_code)\s*["':= ]*[1-9]\d*/i.test(s)) return false;
  const code = v.exit_code ?? v.exitCode ?? v.ExitCode;
  return code != null ? Number(code) === 0 : /(?:exit(?:ed)?(?: with)? (?:code|status)|exit_code)\s*["':= ]*0\b|Script completed/i.test(s) || v.is_error === false;
}
function extractExec(input: string): string[] {
  const out:string[]=[];
  for (const m of input.matchAll(/\b(?:cmd|command)\s*:\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g)) {
    try {out.push(m[1][0] === '"' ? JSON.parse(m[1]) : m[1].slice(1,-1).replace(/\\'/g,"'"));} catch {}
  } return out;
}
function adapter(source: FlowSource, root: string): AgentHistoryAdapter {
  return {source, search(options) {
    const results: HistoryFlow[]=[];
    for (const file of files(root)) {
      if (source === 'antigravity' && !file.endsWith(path.join('.system_generated','logs','transcript.jsonl'))) continue;
      let cwd='', pending=new Map<string,{commands:string[];cwd:string;at:string}>();
      let lines: string[]; try { if(fs.statSync(file).size > 32*1024*1024) continue; lines=fs.readFileSync(file,'utf8').split('\n'); } catch {continue;}
      for (const line of lines) { try {
        const row=JSON.parse(line), p=row.payload || row;
        cwd = row.cwd || p.cwd || cwd;
        if(row.type === 'turn_context') {cwd=p.cwd || cwd; continue;}
        const at=typeof row.timestamp === 'string' ? row.timestamp : fs.statSync(file).mtime.toISOString();
        const calls = source === 'claude' ? row.message?.content || [] : [p];
        for (const c of calls) {
          const name=c.name || c.tool_name || c.toolCall?.name;
          const id=c.call_id || c.id || c.tool_use_id;
          if ((c.type === 'function_call' && /^(exec_command|shell|shell_command|bash|run_command)$/.test(name)) || (c.type === 'tool_use' && name === 'Bash') || name === 'run_command') {
            const a=parse(c.arguments || c.input || c.toolCall?.args || c.args);
            const cmd=a.cmd || a.command || a.CommandLine;
            if(typeof cmd==='string' && id) pending.set(id,{commands:[cmd],cwd:a.workdir || cwd,at});
          } else if (c.type === 'custom_tool_call' && c.name === 'exec' && id) pending.set(id,{commands:extractExec(c.input || ''),cwd,at});
          const outputId=c.call_id || c.tool_use_id || c.id;
          if ((/output$/.test(c.type || '') || c.type === 'tool_result' || c.exitCode != null || c.exit_code != null) && pending.has(outputId)) {
            const call=pending.get(outputId)!; pending.delete(outputId);
            const output=c.type==='tool_result' ? {...parse(c.content),is_error:c.is_error === true} : c.output ?? c;
            if (!success(output) || !call.cwd || (options.workspace && workspaceKey(call.cwd)!==workspaceKey(options.workspace))) continue;
            for(const command of call.commands) { const category=classifyVerifiedCommand(command), clean=safeCommand(command);
              if(category && clean && (!options.category || options.category===category) && (!options.query || clean.toLowerCase().includes(options.query.toLowerCase()))) results.push({command:clean,workspace:workspaceKey(call.cwd),category,source,verifiedAt:call.at,origin:'history'});
            }
          }
        }
      } catch {} }
    } return results;
  }};
}
export function searchAgentHistory(dataDir: string, options: FlowOptions & {sources?: FlowSource[]} = {}): HistoryFlow[] {
  const home=os.homedir();
  const adapters=[adapter('codex',path.join(home,'.codex','sessions')),adapter('claude',path.join(home,'.claude','projects')),adapter('antigravity',path.join(home,'.gemini','antigravity','brain'))];
  const sources=options.sources || ['codex','claude','antigravity'];
  const verified=listVerifiedFlows(dataDir,{...options,limit:900}).filter(r=>!options.sources || sources.includes(r.source)).map(r=>({...r,origin:'verified' as const}));
  const history=adapters.filter(a=>sources.includes(a.source)).flatMap(a=>a.search(options)).sort((a,b)=>b.verifiedAt.localeCompare(a.verifiedAt));
  const seen=new Set<string>();
  return [...verified,...history].filter(r=>{const key=r.workspace+':'+r.category+':'+r.command.replace(/\s+/g,' ');if(seen.has(key))return false;seen.add(key);return true;}).slice(0,Math.min(100,Math.max(1,options.limit || 20)));
}
