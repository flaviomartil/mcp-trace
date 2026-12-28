#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { diffTraceFiles } from "./diff.js";
import { exportTraceFile, type ExportFormat } from "./export.js";
import { evaluateInspectGates, inspectTrace, parseIsoTimestamp } from "./inspect.js";
import { mergeTraceFiles } from "./merge.js";
import { runProxy } from "./proxy.js";
import { replayTraceFile } from "./replay.js";
import { tailTraceFile } from "./tail.js";
import { formatValidation, validateTraceFile } from "./validate.js";

const REPLAY_TIMEOUT_DEFAULT_MS = 5000;

/** The longest delay setTimeout honours; above this Node fires the timer immediately. */
const MAX_TIMEOUT_MS = 2147483647;

function packageVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

const VERSION = packageVersion();

const HELP = `mcp-trace v${VERSION} - Zero-dependency MCP stdio proxy, profiler & replay debugger

Usage:
  mcp-trace [--out <file.jsonl>] [--max-size <bytes>] [--redact] [--redact-keys <k1,k2>] [--strip-payloads] [--quiet] -- <server-cmd> [args...]
  mcp-trace inspect <trace.jsonl> [--filter <term>] [--errors-only] [--histogram] [--slow-ms <ms>] [--since <iso>] [--until <iso>] [--json] [--fail-on-error] [--max-p95 <ms>]
  mcp-trace replay <trace.jsonl> [--timeout <ms>] [--strict] -- <server-cmd> [args...]
  mcp-trace diff <base.jsonl> <head.jsonl> [--json]
  mcp-trace export <trace.jsonl> --format markdown|html|chrome-trace [--out <file>]
  mcp-trace tail <trace.jsonl> [--filter <term>]
  mcp-trace merge <a.jsonl> <b.jsonl> [...] [--out <file>]
  mcp-trace validate <trace.jsonl> [--json]
  mcp-trace --version
  mcp-trace --help

  --max-size <bytes> rotates --out between records and keeps two previous files.
  --redact replaces values of known sensitive keys in recorded payloads only.
           Forwarded stdin/stdout bytes are not modified.
  --redact-keys <k1,k2> extends sensitive key redaction (implies --redact).
  --strip-payloads saves payload metadata only (takes precedence over redaction).
                   Forwarded stdin/stdout bytes are not modified.
  --filter matches inspect records by method or tool name, case-insensitively.
  --errors-only filters inspect output to error responses and their matching requests.
  --histogram includes latency bucket counts for measured responses.
  --slow-ms <ms> lists inspected calls slower than <ms> (method, tool, request id, duration).
  --since <iso> / --until <iso> keep inspect records whose timestamp is inside the window (inclusive).
           Accepts an ISO-8601 date or date-time; a date-time without an offset is read as UTC.
  --fail-on-error exits with status 1 if any JSON-RPC error is present in inspected records.
  --max-p95 <ms> exits with status 1 if overall p95 latency exceeds <ms>.
  --strict compares each live replay response against the recorded response and exits 1 on drift.
  validate checks each record's JSON-RPC 2.0 envelope, duplicate request ids and responses
           without a request; it exits 1 when it finds a violation.

Examples:
  mcp-trace --out session.jsonl -- python -m my_mcp_server
  mcp-trace inspect session.jsonl
  mcp-trace replay session.jsonl -- node ./server.js
  mcp-trace replay session.jsonl --timeout 10000 -- node ./server.js
  mcp-trace diff base.jsonl head.jsonl
  mcp-trace export session.jsonl --format html --out report.html
  mcp-trace export session.jsonl --format chrome-trace --out trace.json
  mcp-trace tail session.jsonl --filter tools/call
  mcp-trace merge github.jsonl postgres.jsonl --out merged.jsonl
  mcp-trace validate session.jsonl
`;

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const filterAt = argv[0] === "inspect" || argv[0] === "tail" ? argv.indexOf("--filter", 2) : -1;
  const wantsHelp = argv.some((arg, index) =>
    (filterAt === -1 || index !== filterAt + 1) && (arg === "--help" || arg === "-h"),
  );
  if (argv.length === 0 || wantsHelp) {
    process.stdout.write(HELP);
    process.exit(0);
  }

  if (argv[0] === "--version" || argv[0] === "-v") {
    process.stdout.write(`${VERSION}\n`);
    process.exit(0);
  }

  if (argv[0] === "inspect") {
    const file = argv[1];
    if (!file) {
      process.stderr.write("Error: missing trace file path.\n");
      process.exit(1);
    }
    const flags = argv.slice(2);
    const asJson = flags.includes("--json");
    const errorsOnly = flags.includes("--errors-only");
    const histogram = flags.includes("--histogram");
    const failOnError = flags.includes("--fail-on-error");
    const filterTerm = filterAt === -1 ? undefined : argv[filterAt + 1];
    if (filterAt !== -1 && (!filterTerm?.trim() || filterTerm.startsWith("--"))) {
      process.stderr.write("Usage: mcp-trace inspect <trace.jsonl> [--filter <term>] [--errors-only] [--histogram] [--slow-ms <ms>] [--since <iso>] [--until <iso>] [--json] [--fail-on-error] [--max-p95 <ms>]\n");
      process.exit(1);
    }
    let maxP95Ms: number | undefined;
    const maxP95At = flags.indexOf("--max-p95");
    if (maxP95At !== -1) {
      const raw = flags[maxP95At + 1];
      const parsed = raw !== undefined && raw.trim() !== "" ? Number(raw) : Number.NaN;
      if (raw === undefined || !Number.isFinite(parsed) || parsed <= 0) {
        const got = raw === undefined ? "no value" : `"${raw}"`;
        process.stderr.write(`Error: --max-p95 must be a positive finite number (got ${got}).\n`);
        process.exit(1);
      }
      maxP95Ms = parsed;
    }
    let slowMs: number | undefined;
    const slowMsAt = flags.indexOf("--slow-ms");
    if (slowMsAt !== -1) {
      const raw = flags[slowMsAt + 1];
      const parsed = raw !== undefined && raw.trim() !== "" ? Number(raw) : Number.NaN;
      if (raw === undefined || !Number.isFinite(parsed) || parsed <= 0) {
        const got = raw === undefined ? "no value" : `"${raw}"`;
        process.stderr.write(`Error: --slow-ms must be a positive finite number (got ${got}).\n`);
        process.exit(1);
      }
      slowMs = parsed;
    }
    const readTimeBound = (flag: "--since" | "--until"): number | undefined => {
      const at = flags.indexOf(flag);
      if (at === -1) return undefined;
      const raw = flags[at + 1];
      const hasValue = raw !== undefined && !raw.startsWith("--");
      const ms = hasValue ? parseIsoTimestamp(raw) : undefined;
      if (ms === undefined) {
        const got = hasValue ? `"${raw}"` : "no value";
        process.stderr.write(`Error: ${flag} must be an ISO-8601 date or date-time such as 2026-01-31T14:00:00Z (got ${got}).\n`);
        process.exit(1);
      }
      return ms;
    };
    const sinceMs = readTimeBound("--since");
    const untilMs = readTimeBound("--until");
    if (sinceMs !== undefined && untilMs !== undefined && sinceMs > untilMs) {
      process.stderr.write("Error: --since must not be later than --until.\n");
      process.exit(1);
    }
    const { output, summary } = await inspectTrace(file, { asJson, filterTerm, errorsOnly, histogram, slowMs, sinceMs, untilMs });
    process.stdout.write(output);
    const gate = evaluateInspectGates(summary, { failOnError, maxP95Ms });
    if (!gate.passed) {
      for (const failure of gate.failures) {
        process.stderr.write(`${failure}\n`);
      }
      process.exit(1);
    }
    return;
  }

  if (argv[0] === "replay") {
    const file = argv[1];
    const sep = argv.indexOf("--");
    if (!file || sep === -1 || sep + 1 >= argv.length) {
      process.stderr.write("Usage: mcp-trace replay <trace.jsonl> [--timeout <ms>] [--strict] [--ignore-fields <paths>] -- <command> [args...]\n");
      process.exit(1);
    }
    const flags = argv.slice(2, sep);
    const strict = flags.includes("--strict");
    let timeoutMs = REPLAY_TIMEOUT_DEFAULT_MS;
    const timeoutAt = flags.indexOf("--timeout");
    if (timeoutAt !== -1) {
      const raw = flags[timeoutAt + 1];
      // Node turns any setTimeout delay above 2^31-1 into 1 ms, which would kill the
      // server before it answers, so the upper bound is part of the accepted range.
      if (
        raw === undefined
        || !/^[1-9]\d*$/.test(raw)
        || Number(raw) > MAX_TIMEOUT_MS
      ) {
        const got = raw === undefined ? "no value" : '"' + raw + '"';
        process.stderr.write(
          "Error: --timeout must be an integer from 1 to " + MAX_TIMEOUT_MS
            + " milliseconds (got " + got + ").\n",
        );
        process.exit(1);
      }
      timeoutMs = Number(raw);
    }
    let ignoreFields: string[] = [];
    const ignoreAt = flags.indexOf("--ignore-fields");
    if (ignoreAt !== -1) {
      const raw = flags[ignoreAt + 1];
      if (raw === undefined || raw.trim() === "" || raw.startsWith("--")) {
        process.stderr.write(
          "Error: --ignore-fields requires a comma-separated list of dot-notation paths.\n",
        );
        process.exit(1);
      }
      ignoreFields = raw
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
      if (ignoreFields.length === 0) {
        process.stderr.write(
          "Error: --ignore-fields requires at least one valid field path.\n",
        );
        process.exit(1);
      }
    }
    const [cmd, ...cmdArgs] = argv.slice(sep + 1);
    const result = await replayTraceFile(file, cmd, cmdArgs, timeoutMs, strict, ignoreFields);
    process.stdout.write(
      `Replayed ${result.sent} messages -> ${result.received} responses (${result.errors} errors${strict ? `, ${result.mismatches.length} mismatches` : ""})\n`,
    );
    if (strict && result.mismatches.length > 0) {
      for (const m of result.mismatches) {
        process.stderr.write(`Strict replay mismatch for id=${String(m.id)} (${m.reason}):\n`);
        if (m.expected !== undefined) {
          process.stderr.write(`  expected: ${JSON.stringify(m.expected)}\n`);
        }
        if (m.actual !== undefined) {
          process.stderr.write(`  actual:   ${JSON.stringify(m.actual)}\n`);
        }
      }
    }
    process.exit(result.errors > 0 || result.mismatches.length > 0 ? 1 : 0);
  }

  if (argv[0] === "diff") {
    const baseFile = argv[1];
    const headFile = argv[2];
    if (!baseFile || !headFile || baseFile.startsWith("--") || headFile.startsWith("--")) {
      process.stderr.write("Usage: mcp-trace diff <base.jsonl> <head.jsonl> [--json]\n");
      process.exit(1);
    }
    const asJson = argv.slice(3).includes("--json");
    const output = await diffTraceFiles(baseFile, headFile, asJson);
    process.stdout.write(output);
    return;
  }

  if (argv[0] === "export") {
    const file = argv[1];
    if (!file || file.startsWith("--")) {
      process.stderr.write("Usage: mcp-trace export <trace.jsonl> --format markdown|html|chrome-trace [--out <file>]\n");
      process.exit(1);
    }
    const flags = argv.slice(2);
    const formatAt = flags.indexOf("--format");
    const rawFormat = formatAt !== -1 ? flags[formatAt + 1] : undefined;
    if (rawFormat !== "markdown" && rawFormat !== "html" && rawFormat !== "chrome-trace") {
      process.stderr.write("Error: --format must be \"markdown\", \"html\", or \"chrome-trace\".\n");
      process.exit(1);
    }
    const outAt = flags.indexOf("--out");
    let outFile: string | undefined;
    if (outAt !== -1) {
      outFile = flags[outAt + 1];
      if (!outFile || outFile.startsWith("--")) {
        process.stderr.write("Error: --out requires a file path.\n");
        process.exit(1);
      }
    }
    const output = await exportTraceFile(file, rawFormat as ExportFormat, outFile);
    if (!outFile) {
      process.stdout.write(output);
    }
    return;
  }

  if (argv[0] === "merge") {
    const files: string[] = [];
    let outFile: string | undefined;
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "--out") {
        outFile = argv[++i];
        if (!outFile || outFile.startsWith("--")) {
          process.stderr.write("Error: --out requires a file path.\n");
          process.exit(1);
        }
      } else if (arg.startsWith("--")) {
        process.stderr.write(`Error: unknown merge option "${arg}".\n`);
        process.exit(1);
      } else {
        files.push(arg);
      }
    }
    if (files.length < 2) {
      process.stderr.write("Usage: mcp-trace merge <a.jsonl> <b.jsonl> [...] [--out <file>]\n");
      process.exit(1);
    }
    const output = await mergeTraceFiles(files, outFile);
    if (!outFile) {
      process.stdout.write(output);
    }
    return;
  }

  if (argv[0] === "validate") {
    const file = argv[1];
    if (!file || file.startsWith("--")) {
      process.stderr.write("Usage: mcp-trace validate <trace.jsonl> [--json]\n");
      process.exit(1);
    }
    const flags = argv.slice(2);
    const unknown = flags.find((flag) => flag !== "--json");
    if (unknown) {
      process.stderr.write(`Error: unknown validate option "${unknown}".\n`);
      process.exit(1);
    }
    const report = await validateTraceFile(file);
    process.stdout.write(
      flags.includes("--json") ? `${JSON.stringify(report, null, 2)}\n` : formatValidation(file, report),
    );
    // exitCode rather than exit(), so a long report is fully flushed to a pipe.
    process.exitCode = report.valid ? 0 : 1;
    return;
  }

  if (argv[0] === "tail") {
    const file = argv[1];
    if (!file || file.startsWith("--")) {
      process.stderr.write("Usage: mcp-trace tail <trace.jsonl> [--filter <term>]\n");
      process.exit(1);
    }
    const filterTerm = filterAt === -1 ? undefined : argv[filterAt + 1];
    if (filterAt !== -1 && (!filterTerm?.trim() || filterTerm.startsWith("--"))) {
      process.stderr.write("Usage: mcp-trace tail <trace.jsonl> [--filter <term>]\n");
      process.exit(1);
    }
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      await tailTraceFile(file, { filterTerm, signal: controller.signal });
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
    return;
  }

  const sep = argv.indexOf("--");
  if (sep === -1 || sep + 1 >= argv.length) {
    process.stderr.write("Error: specify target server command after `--`.\n");
    process.exit(1);
  }

  const flags = argv.slice(0, sep);
  const [command, ...cmdArgs] = argv.slice(sep + 1);
  const outIdx = flags.indexOf("--out");
  const outFile = outIdx !== -1 ? flags[outIdx + 1] : undefined;
  const sizeIdx = flags.indexOf("--max-size");
  let maxSize: number | undefined;
  if (sizeIdx !== -1) {
    const raw = flags[sizeIdx + 1];
    if (!outFile || outFile.startsWith("--") || !raw || !/^\d+$/.test(raw)
        || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
      process.stderr.write("Error: --max-size requires --out and a positive integer byte count.\n");
      process.exit(1);
    }
    maxSize = Number(raw);
  }
  const redact = flags.includes("--redact");
  const redactKeysIdx = flags.indexOf("--redact-keys");
  let redactKeys: string[] | undefined;
  if (redactKeysIdx !== -1) {
    const rawKeys = flags[redactKeysIdx + 1];
    if (!rawKeys || rawKeys.startsWith("--")) {
      process.stderr.write("Error: --redact-keys requires a comma-separated list of keys.\n");
      process.exit(1);
    }
    redactKeys = rawKeys.split(",").map((k) => k.trim()).filter(Boolean);
  }
  const quiet = flags.includes("--quiet");
  const stripPayloads = flags.includes("--strip-payloads");

  const code = await runProxy({ command, args: cmdArgs, outFile, maxSize, redact, redactKeys, stripPayloads, quiet });
  process.exit(code);
}

main().catch((err: unknown) => {
  process.stderr.write(`[mcp-trace] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
