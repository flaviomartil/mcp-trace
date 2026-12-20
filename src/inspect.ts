import { readFile } from "node:fs/promises";
import {
  bold,
  dim,
  green,
  red,
  resolveColorPreference,
  type ColorPreference,
} from "./color.js";
import type { ToolStats, TraceRecord, TraceSummary } from "./types.js";

export { hasNoColorEnv, resolveUseColor, shouldUseColor } from "./color.js";
export type { ColorOptions, ColorPreference } from "./color.js";

export function parseTraceLines(content: string): TraceRecord[] {
  const records: TraceRecord[] = [];
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === "object" && "direction" in parsed && "kind" in parsed) {
        records.push(parsed as TraceRecord);
      }
    } catch {
      // Skip corrupted lines rather than aborting inspection.
    }
  }
  return records;
}

export function filterTraceRecords(records: TraceRecord[], term: string): TraceRecord[] {
  const query = term.toLowerCase();
  return records.filter((record) =>
    (typeof record.method === "string" && record.method.toLowerCase().includes(query))
    || (typeof record.toolName === "string" && record.toolName.toLowerCase().includes(query)),
  );
}

export function filterErrorRecords(records: TraceRecord[]): TraceRecord[] {
  const pending = new Map<string | number, number>();
  const keepIndices = new Set<number>();

  for (let i = 0; i < records.length; i++) {
    const r = records[i]!;
    const hasId = r.id !== undefined && r.id !== null;
    if (r.kind === "request" && hasId) {
      pending.set(r.id!, i);
    } else if (r.kind === "response" && hasId) {
      pending.delete(r.id!);
    } else if (r.kind === "error") {
      keepIndices.add(i);
      if (hasId) {
        const reqIdx = pending.get(r.id!);
        if (reqIdx !== undefined) {
          keepIndices.add(reqIdx);
          pending.delete(r.id!);
        }
      }
    }
  }

  return records.filter((_, i) => keepIndices.has(i));
}

// Nearest-rank / inclusive p95: index ceil(0.95 * n) - 1 on a sorted copy, clamped to the last sample.
function computeP95(samples: number[]): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(Math.max(Math.ceil(0.95 * sorted.length) - 1, 0), sorted.length - 1);
  return sorted[idx]!;
}

export function summarizeTrace(records: TraceRecord[]): TraceSummary {
  let requests = 0;
  let responses = 0;
  let notifications = 0;
  let errors = 0;
  const latencies: number[] = [];
  const toolMap = new Map<string, { calls: number; errors: number; totalMs: number; maxMs: number; samples: number[] }>();

  for (const r of records) {
    if (r.kind === "request") requests++;
    else if (r.kind === "response") responses++;
    else if (r.kind === "notification") notifications++;
    else if (r.kind === "error") errors++;

    if (r.direction === "server->client" && typeof r.durationMs === "number") {
      latencies.push(r.durationMs);
    }

    if (r.direction === "server->client" && r.toolName) {
      const entry = toolMap.get(r.toolName) ?? { calls: 0, errors: 0, totalMs: 0, maxMs: 0, samples: [] };
      entry.calls++;
      if (r.kind === "error") entry.errors++;
      if (typeof r.durationMs === "number") {
        entry.totalMs += r.durationMs;
        entry.samples.push(r.durationMs);
        if (r.durationMs > entry.maxMs) entry.maxMs = r.durationMs;
      }
      toolMap.set(r.toolName, entry);
    }
  }

  const avgLatencyMs =
    latencies.length > 0 ? latencies.reduce((a, b) => a + b, 0) / latencies.length : 0;
  const p95LatencyMs = computeP95(latencies);
  const maxLatencyMs = latencies.length > 0 ? Math.max(...latencies) : 0;

  const tools: ToolStats[] = [...toolMap.entries()]
    .map(([name, s]) => ({
      name,
      calls: s.calls,
      errors: s.errors,
      avgMs: s.calls > 0 ? s.totalMs / s.calls : 0,
      p95Ms: computeP95(s.samples),
      maxMs: s.maxMs,
    }))
    .sort((a, b) => b.calls - a.calls);

  return {
    totalRecords: records.length,
    requests,
    responses,
    notifications,
    errors,
    avgLatencyMs,
    p95LatencyMs,
    maxLatencyMs,
    tools,
  };
}

export function formatSummary(summary: TraceSummary, color?: ColorPreference): string {
  const enabled = resolveColorPreference(color, process.stdout.isTTY);
  const lines = [
    bold(`MCP Trace Summary`, enabled),
    dim(
      `  Records:       ${summary.totalRecords} (${summary.requests} req, ${summary.responses} res, ${summary.notifications} notif, ${summary.errors} err)`,
      enabled,
    ),
    `  Latency:       avg ${summary.avgLatencyMs.toFixed(1)}ms | p95 ${summary.p95LatencyMs.toFixed(1)}ms | max ${summary.maxLatencyMs.toFixed(1)}ms`,
  ];

  if (summary.tools.length > 0) {
    lines.push("", bold("  Tools:", enabled));
    for (const t of summary.tools) {
      const text = `- ${t.name}: ${t.calls} calls, ${t.errors} errors, avg ${t.avgMs.toFixed(1)}ms, p95 ${t.p95Ms.toFixed(1)}ms, max ${t.maxMs.toFixed(1)}ms`;
      lines.push(`    ${t.errors > 0 ? red(text, enabled) : green(text, enabled)}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export async function inspectTraceFile(
  filePath: string,
  asJson = false,
  filterTerm?: string,
  errorsOnly = false,
  color?: ColorPreference,
): Promise<string> {
  const content = await readFile(filePath, "utf8");
  const parsedRecords = parseTraceLines(content);
  let records = errorsOnly ? filterErrorRecords(parsedRecords) : parsedRecords;
  if (filterTerm) records = filterTraceRecords(records, filterTerm);
  const summary = summarizeTrace(records);
  // JSON output is never coloured, so it stays machine-parseable.
  if (asJson) return `${JSON.stringify(summary, null, 2)}\n`;
  const enabled = resolveColorPreference(color, process.stdout.isTTY);
  if (errorsOnly && summary.errors === 0) {
    return `${bold("MCP Trace Summary", enabled)}\n  No errors found in trace.\n`;
  }
  return formatSummary(summary, enabled);
}
