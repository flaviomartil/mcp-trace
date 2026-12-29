import { readFile } from "node:fs/promises";
import {
  bold,
  dim,
  green,
  red,
  resolveColorPreference,
  type ColorPreference,
} from "./color.js";
import type { SlowCall, ToolStats, TraceRecord, TraceSummary } from "./types.js";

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

// YYYY-MM-DD, optionally followed by THH:MM[:SS[.fff]] and a Z or +HH:MM offset.
const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/**
 * Parses an ISO-8601 date or date-time into epoch milliseconds, or returns undefined when the
 * value is not one. A date-time without an offset is read as UTC, the zone the proxy records
 * `ts` in, so the same flag value selects the same records on every machine. A bare date means
 * midnight UTC at the start of that day.
 */
export function parseIsoTimestamp(value: string): number | undefined {
  const text = value.trim();
  const match = ISO_TIMESTAMP.exec(text);
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second, zone] = match;
  // Date.parse rolls impossible dates over (2026-02-30 becomes March 2), so check the calendar first.
  const calendar = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (calendar.getUTCMonth() !== Number(month) - 1 || calendar.getUTCDate() !== Number(day)) return undefined;
  if (hour !== undefined && (Number(hour) > 23 || Number(minute) > 59 || Number(second ?? 0) > 59)) return undefined;
  const ms = Date.parse(hour !== undefined && zone === undefined ? `${text}Z` : text);
  return Number.isFinite(ms) ? ms : undefined;
}

export interface TimeRange {
  sinceMs?: number;
  untilMs?: number;
}

/**
 * Records whose `ts` falls inside the range, both bounds inclusive. Once a bound is set,
 * records without a parseable `ts` are dropped, since they cannot be placed in the window.
 */
export function filterTimeRange(records: TraceRecord[], range: TimeRange): TraceRecord[] {
  const { sinceMs, untilMs } = range;
  if (sinceMs === undefined && untilMs === undefined) return records;
  return records.filter((record) => {
    const ms = typeof record.ts === "string" ? Date.parse(record.ts) : Number.NaN;
    if (!Number.isFinite(ms)) return false;
    return (sinceMs === undefined || ms >= sinceMs) && (untilMs === undefined || ms <= untilMs);
  });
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

/**
 * Server replies (responses and errors) whose measured duration is strictly above `thresholdMs`,
 * slowest first. Records without a numeric duration are skipped.
 */
export function findSlowCalls(records: TraceRecord[], thresholdMs: number): SlowCall[] {
  const slow: SlowCall[] = [];
  for (const r of records) {
    if (r.direction !== "server->client" || (r.kind !== "response" && r.kind !== "error")) continue;
    if (typeof r.durationMs !== "number") continue;
    if (r.durationMs <= thresholdMs) continue;
    const call: SlowCall = { durationMs: r.durationMs };
    // Trace lines are not schema-checked: keep only well-typed labels so text and JSON output
    // share the advertised SlowCall shape and formatting never has to coerce arbitrary values.
    if (typeof r.method === "string") call.method = r.method;
    if (typeof r.toolName === "string") call.toolName = r.toolName;
    if (typeof r.id === "string" || typeof r.id === "number") call.id = r.id;
    slow.push(call);
  }
  return slow.sort((a, b) => b.durationMs - a.durationMs);
}

// Trace files may come from untrusted servers: keep each slow-call entry on one line and
// stop control characters (newlines, ANSI escapes) in method or id from reaching the terminal.
function escapeControlChars(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function formatSlowCalls(slowCalls: SlowCall[], thresholdMs: number): string {
  if (slowCalls.length === 0) return `  Slow calls (> ${thresholdMs}ms): none\n`;
  const lines = [`  Slow calls (> ${thresholdMs}ms): ${slowCalls.length}`];
  for (const c of slowCalls) {
    const label = c.toolName ? `${c.method ?? "response"}(${c.toolName})` : (c.method ?? "response");
    // JSON-RPC ids are strings or numbers; skip anything else rather than coercing an arbitrary object.
    const id = typeof c.id === "string" || typeof c.id === "number" ? ` #${c.id}` : "";
    lines.push(`    - ${escapeControlChars(`${label}${id}`)}: ${c.durationMs.toFixed(1)}ms`);
  }
  return `${lines.join("\n")}\n`;
}

// Nearest-rank / inclusive p95: index ceil(0.95 * n) - 1 on a sorted copy, clamped to the last sample.
function computeP95(samples: number[]): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(Math.max(Math.ceil(0.95 * sorted.length) - 1, 0), sorted.length - 1);
  return sorted[idx]!;
}

type LatencyBucket = { label: string; count: number };
type InspectSummary = TraceSummary & { latencyHistogram?: LatencyBucket[] };

function histogramOf(latencies: number[]): LatencyBucket[] {
  const buckets = ["<10ms", "10-50ms", "50-200ms", "200-1000ms", ">1000ms"]
    .map((label) => ({ label, count: 0 }));
  for (const ms of latencies) {
    if (!Number.isFinite(ms) || ms < 0) continue;
    const index = ms < 10 ? 0 : ms < 50 ? 1 : ms < 200 ? 2 : ms <= 1000 ? 3 : 4;
    buckets[index]!.count++;
  }
  return buckets;
}

export function summarizeTrace(records: TraceRecord[], histogram = false): InspectSummary {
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
    ...(histogram ? { latencyHistogram: histogramOf(latencies) } : {}),
  };
}

function formatHistogram(buckets?: LatencyBucket[]): string[] {
  if (!buckets) return [];
  const maximum = Math.max(1, ...buckets.map(({ count }) => count));
  return ["", "  Latency histogram:", ...buckets.map(({ label, count }) => {
    const bar = "#".repeat(Math.ceil(count * Math.min(20, maximum) / maximum));
    return `    ${label}: ${count}${bar ? ` ${bar}` : ""}`;
  })];
}

export function formatSummary(summary: InspectSummary, color?: ColorPreference): string {
  const enabled = resolveColorPreference(color, process.stdout.isTTY);
  const lines = [
    bold(`MCP Trace Summary`, enabled),
    dim(
      `  Records:       ${summary.totalRecords} (${summary.requests} req, ${summary.responses} res, ${summary.notifications} notif, ${summary.errors} err)`,
      enabled,
    ),
    `  Latency:       avg ${summary.avgLatencyMs.toFixed(1)}ms | p95 ${summary.p95LatencyMs.toFixed(1)}ms | max ${summary.maxLatencyMs.toFixed(1)}ms`,
  ];

  lines.push(...formatHistogram(summary.latencyHistogram));

  if (summary.tools.length > 0) {
    lines.push("", bold("  Tools:", enabled));
    for (const t of summary.tools) {
      const text = `- ${t.name}: ${t.calls} calls, ${t.errors} errors, avg ${t.avgMs.toFixed(1)}ms, p95 ${t.p95Ms.toFixed(1)}ms, max ${t.maxMs.toFixed(1)}ms`;
      lines.push(`    ${t.errors > 0 ? red(text, enabled) : green(text, enabled)}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export interface InspectOptions {
  color?: ColorPreference;
  asJson?: boolean;
  filterTerm?: string;
  errorsOnly?: boolean;
  histogram?: boolean;
  slowMs?: number;
  sinceMs?: number;
  untilMs?: number;
}

export interface InspectGateOptions {
  failOnError?: boolean;
  maxP95Ms?: number;
}

export interface InspectGateResult {
  passed: boolean;
  failures: string[];
}

export function evaluateInspectGates(
  summary: TraceSummary,
  options: InspectGateOptions,
): InspectGateResult {
  const failures: string[] = [];
  if (options.failOnError && summary.errors > 0) {
    failures.push(`CI gate failed: trace contains ${summary.errors} JSON-RPC error(s).`);
  }
  if (options.maxP95Ms !== undefined && summary.p95LatencyMs > options.maxP95Ms) {
    failures.push(
      `CI gate failed: p95 latency ${summary.p95LatencyMs.toFixed(1)}ms exceeds --max-p95 threshold ${options.maxP95Ms}ms.`,
    );
  }
  return { passed: failures.length === 0, failures };
}

export async function inspectTrace(
  filePath: string,
  options: InspectOptions = {},
): Promise<{ output: string; summary: InspectSummary }> {
  const { asJson = false, filterTerm, errorsOnly = false, histogram = false, slowMs, sinceMs, untilMs, color } = options;
  const content = await readFile(filePath, "utf8");
  // Slice the time window first so --errors-only only pairs errors with requests inside it.
  const parsedRecords = filterTimeRange(parseTraceLines(content), { sinceMs, untilMs });
  let records = errorsOnly ? filterErrorRecords(parsedRecords) : parsedRecords;
  if (filterTerm) records = filterTraceRecords(records, filterTerm);
  const summary = summarizeTrace(records, histogram);
  if (slowMs !== undefined) {
    summary.slowMs = slowMs;
    summary.slowCalls = findSlowCalls(records, slowMs);
  }
  // JSON output is never coloured, so it stays machine-parseable.
  if (asJson) return { output: `${JSON.stringify(summary, null, 2)}\n`, summary };
  const enabled = resolveColorPreference(color, process.stdout.isTTY);
  const slowSection = summary.slowCalls ? `\n${formatSlowCalls(summary.slowCalls, slowMs!)}` : "";
  if (errorsOnly && summary.errors === 0) {
    return { output: `${[bold("MCP Trace Summary", enabled), "  No errors found in trace.", ...formatHistogram(summary.latencyHistogram), ""].join("\n")}${slowSection}`, summary };
  }
  return { output: `${formatSummary(summary, enabled)}${slowSection}`, summary };
}

export async function inspectTraceFile(
  filePath: string,
  asJson = false,
  filterTerm?: string,
  errorsOnly = false,
  color?: ColorPreference,
): Promise<string> {
  const { output } = await inspectTrace(filePath, { asJson, filterTerm, errorsOnly, color });
  return output;
}
