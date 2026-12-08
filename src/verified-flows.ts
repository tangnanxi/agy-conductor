import * as core from '../plugin/hooks/flow-core.mjs';
export type FlowCategory = 'build' | 'test' | 'flash' | 'deploy' | 'script' | 'recovered';
export type FlowSource = 'codex' | 'claude' | 'antigravity' | 'cli';
export interface VerifiedFlow { workspace: string; category: FlowCategory; command: string; source: FlowSource; verifiedAt: string; count: number; signature: string }
export interface FlowOptions { workspace?: string; query?: string; category?: FlowCategory; limit?: number }
export const classifyVerifiedCommand = core.classifyVerifiedCommand as (command: string, prevFailed?: boolean) => FlowCategory | null;
export const recordVerifiedFlow = core.recordVerifiedFlow as (dataDir: string, entry: Pick<VerifiedFlow, 'workspace' | 'category' | 'command' | 'source'>) => VerifiedFlow | null;
export const listVerifiedFlows = core.listVerifiedFlows as (dataDir: string, options?: FlowOptions) => VerifiedFlow[];
export const workspaceKey = core.workspaceKey as (workspace: string) => string;
export const safeCommand = core.safeCommand as (command: string) => string | null;
