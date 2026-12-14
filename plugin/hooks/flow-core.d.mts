export function classifyVerifiedCommand(command: string, prevFailed?: boolean): string | null;
export function recordVerifiedFlow(dataDir: string, entry: unknown): unknown;
export function listVerifiedFlows(dataDir: string, options?: unknown): unknown[];
export function workspaceKey(workspace: string): string;
export function safeCommand(command: string): string | null;
export function atomicJson(file: string, value: unknown): void;
export function withRecordLock<T>(file: string, update: () => T): T;
