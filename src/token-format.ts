import type { summarizeTokenStats } from "./token-stats.js";

export type TokenStatsSummary = ReturnType<typeof summarizeTokenStats>;

export function quotaWindowLabel(minutes: number): string {
  if (minutes === 7 * 24 * 60) return "周额度";
  return minutes % 60 === 0 ? `${minutes / 60} 小时额度` : `${minutes} 分钟额度`;
}

export function remainingQuotaPercent(usedPercent: number): number {
  return Number((100 - usedPercent).toFixed(10));
}

export function formatQuotaSummary(stats: TokenStatsSummary): string {
  const parts = [];
  if (stats.quotaMeasuredRuns) parts.push(`额度累计消耗 ${stats.quotaDeltaPercent} 个百分点`);
  const latest = stats.latestQuota;
  if (latest) parts.push(`${quotaWindowLabel(latest.windowMinutes)}剩余 ${latest.remainingPercent}%`);
  return parts.join(" · ");
}

export function formatTokenCount(n: number): string {
  return n.toLocaleString("en-US");
}

export function formatBytes(bytes: number): string {
  // Use a larger unit only when it represents the stored byte count exactly.
  for (const [size, unit] of [[1_000_000, "MB"], [1000, "KB"]] as const) {
    if (bytes >= size && bytes % (size / 10) === 0) return `${formatTokenCount(bytes / size)} ${unit}`;
  }
  return `${formatTokenCount(bytes)} B`;
}

export function formatMeasuredTokens(stats: TokenStatsSummary): string {
  if (!stats.measuredRuns) return "未返回 usage";
  const coverage = stats.measuredRuns === stats.runCount ? "" : `（${stats.measuredRuns} 次有 usage）`;
  return `实耗 ${formatTokenCount(stats.totalTokens)} tokens${coverage}`;
}
