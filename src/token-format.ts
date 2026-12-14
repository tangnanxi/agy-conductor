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

export function formatCostGateHint(stats: TokenStatsSummary, runnerName = "Codex"): string {
  const costs: string[] = [];
  if (stats.avgTokensPerRun !== undefined) costs.push(`${formatTokenCount(stats.avgTokensPerRun)} tokens`);
  if (stats.avgQuotaDeltaPerRun !== undefined) costs.push(`${stats.avgQuotaDeltaPerRun}% 额度`);
  const reference = costs.length
    ? `派单成本参考（实测均值）：单次约 ${costs.join(" / ")}；1~3 步轻活（如建表、单点小改、少于 50 行）`
    : "派单成本参考：暂无历史实测均值；1~3 步轻活（如建表、单点小改）";
  return reference + `建议主 Agent 直接完成，多文件改动/长文档/多轮测试/盲审再派 ${runnerName}。`;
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
