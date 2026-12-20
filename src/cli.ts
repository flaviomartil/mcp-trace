#!/usr/bin/env node
import { bold, shouldUseColor } from "./color.js";
import { inspectTraceFile } from "./inspect.js";
import { runProxy } from "./proxy.js";
import { formatReplayResult, replayTraceFile } from "./replay.js";

const REPLAY_TIMEOUT_DEFAULT_MS = 5000;

/** The longest delay setTimeout honours; above this Node fires the timer immediately. */
const MAX_TIMEOUT_MS = 2147483647;

const HELP = `mcp-trace v0.1.0 - Zero-dependency MCP stdio proxy, profiler & replay debugger

Usage:
  mcp-trace [--out <file.jsonl>] [--redact] [--redact-keys <k1,k2>] [--quiet] [--no-color] -- <server-cmd> [args...]
  mcp-trace inspect <trace.jsonl> [--filter <term>] [--errors-only] [--json] [--no-color]
  mcp-trace replay <trace.jsonl> [--timeout <ms>] [--no-color] -- <server-cmd> [args...]
  mcp-trace --help

  --redact replaces values of known sensitive keys in recorded payloads only.
           Forwarded stdin/stdout bytes are not modified.
  --redact-keys <k1,k2> extends sensitive key redaction (implies --redact).
  --filter matches inspect records by method or tool name, case-insensitively.
  --errors-only filters inspect output to error responses and their matching requests.
  --no-color disables ANSI colour in terminal output. The NO_COLOR environment
             variable (https://no-color.org/) has the same effect, as does
             writing to a non-TTY stream.

Examples:
  mcp-trace --out session.jsonl -- python -m my_mcp_server
  mcp-trace inspect session.jsonl
  mcp-trace replay session.jsonl -- node ./server.js
  mcp-trace replay session.jsonl --timeout 10000 -- node ./server.js
`;

function formatHelp(enabled: boolean): string {
  if (!enabled) return HELP;
  return HELP.replace(/^Usage:/m, bold("Usage:", true)).replace(
    /^Examples:/m,
    bold("Examples:", true),
  );
}

/** Returns "disable", "enable", or null for --no-color/--color style tokens. */
function colorTokenEffect(arg: string): "disable" | "enable" | null {
  if (arg === "--no-color") return "disable";
  if (arg === "--color") return "enable";
  const eq = arg.indexOf("=");
  if (eq === -1) return null;
  const name = arg.slice(0, eq);
  const value = arg.slice(eq + 1).trim().toLowerCase();
  const truthy = value === "" || ["true", "1", "yes"].includes(value);
  const falsy = ["false", "0", "no"].includes(value);
  if (name === "--no-color" && truthy) return "disable";
  if (name === "--color" && truthy) return "enable";
  if (name === "--color" && falsy) return "disable";
  return null;
}

async function main(): Promise<void> {
  const rawArgv = process.argv.slice(2);

  // --no-color is global: honour it wherever it appears before the `--`
  // separator that introduces the target server command, so a server's own
  // --no-color argument (after `--`) is always forwarded untouched. The
  // value following --filter is excluded, so `--filter --no-color` keeps
  // its existing meaning (a missing filter term).
  const sepAt = rawArgv.indexOf("--");
  const preSepEnd = sepAt === -1 ? rawArgv.length : sepAt;
  // Scan pre-separator tokens in argument order so the positions consumed as
  // option values are exact. Independent indexOf searches misidentify a value
  // that is itself an option name (e.g. `--out --filter`): the consumed
  // `--filter` would then exempt the following token from color detection.
  const valueTakingOptions = new Set(["--out", "--filter", "--redact-keys", "--timeout"]);
  const consumedValues = new Set<number>();
  // The subcommand is the first positional token before `--`, skipping the
  // values of options that take one, so a filename or redaction key named
  // "inspect" or "replay" is never mistaken for a subcommand.
  // Value tracking continues across the whole pre-separator list so options
  // appearing after the subcommand (e.g. `inspect t.jsonl --filter --no-color`)
  // still consume their values; only subcommand discovery stops at the first
  // positional token.
  let subcommandAt = -1;
  let positionalFound = false;
  // The token immediately after the subcommand is the trace file path, even
  // when it looks like an option (e.g. a file literally named `--out`), so it
  // never consumes a following token as an option value.
  let traceFileAt = -1;
  for (let i = 0; i < preSepEnd; i += 1) {
    const arg = rawArgv[i];
    if (i === traceFileAt) {
      positionalFound = true;
      continue;
    }
    if (valueTakingOptions.has(arg)) {
      if (i + 1 < preSepEnd) consumedValues.add(i + 1);
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    if (!positionalFound && (arg === "inspect" || arg === "replay")) {
      subcommandAt = i;
      traceFileAt = i + 1;
    }
    positionalFound = true;
  }
  const tracePathAt = subcommandAt !== -1 ? subcommandAt + 1 : -1;
  let noColorFlag = false;
  let colorFlag = false;
  const argv = rawArgv.filter((arg, index) => {
    if (index >= preSepEnd || consumedValues.has(index)) return true;
    if (index === tracePathAt && colorTokenEffect(arg) === null) return true;
    const effect = colorTokenEffect(arg);
    if (effect === "disable") noColorFlag = true;
    else if (effect === "enable") colorFlag = true;
    return effect === null;
  });
  const useColorStdout = shouldUseColor({
    noColor: noColorFlag,
    color: colorFlag || undefined,
    isTTY: process.stdout.isTTY,
  });
  const useColorStderr = shouldUseColor({
    noColor: noColorFlag,
    color: colorFlag || undefined,
    isTTY: Boolean(process.stderr.isTTY),
  });
  const filterAt = argv[0] === "inspect" ? argv.indexOf("--filter", 2) : -1;
  // Help detection stops at the `--` separator so a server invoked with
  // `mcp-trace -- cmd --help` is started rather than intercepted.
  const helpSepAt = argv.indexOf("--");
  const helpScanEnd = helpSepAt === -1 ? argv.length : helpSepAt;
  const wantsHelp = argv.some((arg, index) =>
    index < helpScanEnd
    && (filterAt === -1 || index !== filterAt + 1)
    && (arg === "--help" || arg === "-h"),
  );
  if (argv.length === 0 || wantsHelp) {
    process.stdout.write(formatHelp(useColorStdout));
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
    const filterTerm = filterAt === -1 ? undefined : argv[filterAt + 1];
    if (filterAt !== -1 && (!filterTerm?.trim() || filterTerm.startsWith("--"))) {
      process.stderr.write("Usage: mcp-trace inspect <trace.jsonl> [--filter <term>] [--errors-only] [--json] [--no-color]\n");
      process.exit(1);
    }
    const output = await inspectTraceFile(file, asJson, filterTerm, errorsOnly, useColorStdout);
    process.stdout.write(output);
    return;
  }

  if (argv[0] === "replay") {
    const file = argv[1];
    const sep = argv.indexOf("--");
    if (!file || sep === -1 || sep + 1 >= argv.length) {
      process.stderr.write("Usage: mcp-trace replay <trace.jsonl> [--timeout <ms>] [--no-color] -- <command> [args...]\n");
      process.exit(1);
    }
    const flags = argv.slice(2, sep);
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
    const [cmd, ...cmdArgs] = argv.slice(sep + 1);
    const result = await replayTraceFile(file, cmd, cmdArgs, timeoutMs);
    process.stdout.write(formatReplayResult(result, useColorStdout));
    process.exit(result.errors > 0 ? 1 : 0);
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

  const code = await runProxy({ command, args: cmdArgs, outFile, redact, redactKeys, quiet, color: useColorStderr });
  process.exit(code);
}

main().catch((err: unknown) => {
  process.stderr.write(`[mcp-trace] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
