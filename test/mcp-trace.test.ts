import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { hasNoColorEnv, shouldUseColor, stripAnsi } from "../src/color.js";
import { diffTraces, formatDiff } from "../src/diff.js";
import { escapeHtml, renderChromeTrace, renderHtmlReport, renderMarkdownReport } from "../src/export.js";
import { evaluateInspectGates, filterErrorRecords, filterTimeRange, filterTraceRecords, findSlowCalls, formatSlowCalls, formatSummary, inspectTraceFile, parseIsoTimestamp, parseTraceLines, summarizeTrace } from "../src/inspect.js";
import { mergeTraces, sourceNames } from "../src/merge.js";
import { extractToolName, LineFrameParser } from "../src/parser.js";
import { formatStderrLine, redactPayload, stripPayload } from "../src/proxy.js";
import { formatReplayResult, compareReplayResponses, replayTraceFile, stripIgnoredFields } from "../src/replay.js";
import { formatTailLine, IncrementalTraceReader, matchesTailFilter, tailTraceFile } from "../src/tail.js";
import type { TraceRecord } from "../src/types.js";
import { formatValidation, validateTrace } from "../src/validate.js";

test("redactPayload recursively replaces sensitive values without mutating input", () => {
  const payload = {
    token: "client-token",
    nested: [
      { Authorization: "Bearer client-secret" },
      { items: [{ password: "p@ss" }, { "x-api-key": "key" }] },
    ],
    secret: { retainedShape: "must not leak" },
    empty: [],
    absent: null,
  };

  assert.deepEqual(redactPayload(payload), {
    token: "[REDACTED]",
    nested: [
      { Authorization: "[REDACTED]" },
      { items: [{ password: "[REDACTED]" }, { "x-api-key": "[REDACTED]" }] },
    ],
    secret: "[REDACTED]",
    empty: [],
    absent: null,
  });
  assert.equal(payload.token, "client-token");
  assert.deepEqual(payload.secret, { retainedShape: "must not leak" });
});

test("LineFrameParser splits chunked JSON-RPC lines and ignores noise", () => {
  const parser = new LineFrameParser();
  const part1 = parser.push('{"jsonrpc":"2.0","id":1,"method":"tools/list"');
  assert.equal(part1.length, 0);

  const part2 = parser.push('}\nnot-json-banner\n{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search"}}\n');
  assert.equal(part2.length, 2);
  assert.equal(part2[0]?.method, "tools/list");
  assert.equal(extractToolName(part2[1]!), "search");
});

test("summarizeTrace aggregates tool calls, latencies, and errors", () => {
  const lines = [
    JSON.stringify({
      ts: "2026-12-06T00:00:00.000Z",
      direction: "client->server",
      kind: "request",
      id: 1,
      method: "tools/call",
      toolName: "get_weather",
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_weather" } },
    }),
    JSON.stringify({
      ts: "2026-12-06T00:00:00.025Z",
      direction: "server->client",
      kind: "response",
      id: 1,
      method: "tools/call",
      toolName: "get_weather",
      durationMs: 25,
      payload: { jsonrpc: "2.0", id: 1, result: { temp: 22 } },
    }),
    JSON.stringify({
      ts: "2026-12-06T00:00:00.050Z",
      direction: "server->client",
      kind: "error",
      id: 2,
      method: "tools/call",
      toolName: "get_weather",
      durationMs: 15,
      errorCode: -32000,
      errorMessage: "timeout",
      payload: { jsonrpc: "2.0", id: 2, error: { code: -32000, message: "timeout" } },
    }),
  ].join("\n");

  const summary = summarizeTrace(parseTraceLines(lines));
  assert.equal(summary.totalRecords, 3);
  assert.equal(summary.requests, 1);
  assert.equal(summary.responses, 1);
  assert.equal(summary.errors, 1);
  assert.equal(summary.avgLatencyMs, 20);
  assert.equal(summary.p95LatencyMs, 25);
  assert.equal(summary.maxLatencyMs, 25);
  assert.equal(summary.tools.length, 1);
  assert.equal(summary.tools[0]?.name, "get_weather");
  assert.equal(summary.tools[0]?.calls, 2);
  assert.equal(summary.tools[0]?.errors, 1);
  assert.equal(summary.tools[0]?.p95Ms, 25);
});

test("filterTraceRecords matches method and tool name case-insensitively", () => {
  const records = parseTraceLines([
    JSON.stringify({
      ts: "2026-12-06T00:00:00.000Z",
      direction: "client->server",
      kind: "request",
      method: "tools/call",
      toolName: "search_docs",
      payload: {},
    }),
    JSON.stringify({
      ts: "2026-12-06T00:00:00.010Z",
      direction: "client->server",
      kind: "request",
      method: "initialize",
      payload: {},
    }),
  ].join("\n"));

  assert.equal(filterTraceRecords(records, "TOOLS/CALL").length, 1);
  assert.equal(filterTraceRecords(records, "SEARCH_DOCS").length, 1);
  assert.equal(filterTraceRecords(records, "not-found").length, 0);
});

test("summarizeTrace and formatSummary handle single-sample traces for p95", () => {
  const lines = [
    JSON.stringify({
      ts: "2026-12-06T00:00:00.000Z",
      direction: "server->client",
      kind: "response",
      id: 1,
      method: "tools/call",
      toolName: "ping",
      durationMs: 42,
      payload: { jsonrpc: "2.0", id: 1, result: "pong" },
    }),
  ].join("\n");
  const summary = summarizeTrace(parseTraceLines(lines));
  assert.equal(summary.p95LatencyMs, 42);
  assert.equal(summary.tools[0]?.p95Ms, 42);
  const formatted = formatSummary(summary);
  assert.match(formatted, /Latency:\s+avg 42\.0ms \| p95 42\.0ms \| max 42\.0ms/);
  assert.match(formatted, /- ping: 1 calls, 0 errors, avg 42\.0ms, p95 42\.0ms, max 42\.0ms/);
});

test("summarizeTrace computes nearest-rank p95 across multiple samples", () => {
  // 20 samples: 10, 20, ..., 200 -> ceil(0.95 * 20) - 1 = index 18 -> 190
  const durations = [100, 10, 200, 50, 190, 20, 180, 30, 170, 40, 160, 60, 150, 70, 140, 80, 130, 90, 120, 110];
  const lines = durations
    .map((durationMs, i) =>
      JSON.stringify({
        ts: "2026-12-06T00:00:00.000Z",
        direction: "server->client",
        kind: "response",
        id: i + 1,
        method: "tools/call",
        toolName: "query_db",
        durationMs,
        payload: { jsonrpc: "2.0", id: i + 1, result: {} },
      }),
    )
    .join("\n");
  const summary = summarizeTrace(parseTraceLines(lines));
  assert.equal(summary.p95LatencyMs, 190);
  assert.equal(summary.maxLatencyMs, 200);
  assert.equal(summary.tools[0]?.p95Ms, 190);
});

test("end-to-end proxy records trace, inspect summarizes, and replay re-runs against mock server", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-test-"));
  const serverPath = join(dir, "mock-mcp.mjs");
  const tracePath = join(dir, "session.jsonl");
  const cliPath = resolve("dist/src/cli.js");

  await writeFile(
    serverPath,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true, method: req.method } }) + "\\n");
  }
});
`,
    "utf8",
  );

  try {
    const responses: string[] = [];
    await new Promise<void>((resolveRun, rejectRun) => {
      const proc = spawn(
        process.execPath,
        [cliPath, "--out", tracePath, "--quiet", "--", process.execPath, serverPath],
        { stdio: ["pipe", "pipe", "pipe"] },
      );

      proc.stdout.on("data", (d: Buffer) => responses.push(d.toString("utf8")));
      proc.on("error", rejectRun);
      proc.on("close", (code) => {
        assert.equal(code, 0);
        resolveRun();
      });

      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`);
      proc.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ping" } })}\n`,
      );
      proc.stdin.end();
    });

    const outLines = responses.join("").trim().split(/\r?\n/);
    assert.equal(outLines.length, 2);

    const rawTrace = await readFile(tracePath, "utf8");
    const records = parseTraceLines(rawTrace);
    assert.equal(records.length, 4);

    const inspectJson = JSON.parse(await inspectTraceFile(tracePath, true));
    assert.equal(inspectJson.requests, 2);
    assert.equal(inspectJson.responses, 2);
    assert.equal(inspectJson.tools[0].name, "ping");

    const replay = await replayTraceFile(tracePath, process.execPath, [serverPath]);
    assert.equal(replay.sent, 2);
    assert.equal(replay.received, 2);
    assert.equal(replay.errors, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("redaction changes saved payloads only and preserves forwarded bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-redact-"));
  const serverPath = join(dir, "mock-mcp.mjs");
  const tracePath = join(dir, "session.jsonl");
  const stdinCapturePath = join(dir, "stdin.bin");
  const request = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search_docs","token":"client-token","items":[{"Authorization":"client-auth"}]}}\n';
  const response = '{ "jsonrpc": "2.0", "id": 1, "result": {"api_key":"server-key","items":[{"Password":"server-password"}]}}\n';
  const serverScript = `
import { writeFileSync } from "node:fs";
const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", () => {
  writeFileSync(process.env.MCP_TRACE_STDIN_CAPTURE, Buffer.concat(chunks));
  process.stdout.write(${JSON.stringify(response)});
});
`;
  await writeFile(serverPath, serverScript, "utf8");

  const previousCapturePath = process.env.MCP_TRACE_STDIN_CAPTURE;
  process.env.MCP_TRACE_STDIN_CAPTURE = stdinCapturePath;
  try {
    const cliPath = resolve("dist/src/cli.js");
    const stdoutChunks: Buffer[] = [];
    await new Promise<void>((resolveRun, rejectRun) => {
      const proc = spawn(
        process.execPath,
        [cliPath, "--out", tracePath, "--redact", "--quiet", "--", process.execPath, serverPath],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      proc.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
      proc.on("error", rejectRun);
      proc.on("close", (code) => {
        assert.equal(code, 0);
        resolveRun();
      });
      proc.stdin.end(request);
    });

    assert.deepEqual(Buffer.concat(stdoutChunks), Buffer.from(response));
    assert.deepEqual(await readFile(stdinCapturePath), Buffer.from(request));

    const records = parseTraceLines(await readFile(tracePath, "utf8"));
    assert.equal(records.length, 2);
    assert.deepEqual(records[0]?.payload.params, {
      name: "search_docs",
      token: "[REDACTED]",
      items: [{ Authorization: "[REDACTED]" }],
    });
    assert.deepEqual(records[1]?.payload.result, {
      api_key: "[REDACTED]",
      items: [{ Password: "[REDACTED]" }],
    });
  } finally {
    if (previousCapturePath === undefined) delete process.env.MCP_TRACE_STDIN_CAPTURE;
    else process.env.MCP_TRACE_STDIN_CAPTURE = previousCapturePath;
    await rm(dir, { recursive: true, force: true });
  }
});


function runCli(
  args: string[],
  env?: Record<string, string | undefined>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const cliPath = resolve("dist/src/cli.js");
  let childEnv: NodeJS.ProcessEnv | undefined;
  if (env) {
    childEnv = { ...process.env };
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete childEnv[key];
      else childEnv[key] = value;
    }
  }
  return new Promise((resolveRun, rejectRun) => {
    const proc = spawn(process.execPath, [cliPath, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv,
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    proc.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    proc.on("error", rejectRun);
    proc.on("close", (code) => resolveRun({ code, stdout, stderr }));
  });
}

test("inspect filters before formatting both terminal and JSON summaries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-filter-"));
  const tracePath = join(dir, "session.jsonl");
  const records = [
    { direction: "client->server", kind: "request", method: "tools/call", toolName: "search_docs", payload: {} },
    { direction: "server->client", kind: "response", method: "tools/call", toolName: "search_docs", durationMs: 20, payload: {} },
    { direction: "client->server", kind: "request", method: "tools/call", toolName: "write_file", payload: {} },
    { direction: "client->server", kind: "request", method: "initialize", payload: {} },
  ];
  await writeFile(tracePath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");

  try {
    const terminal = await runCli(["inspect", tracePath, "--filter", "SEARCH_DOCS"]);
    assert.equal(terminal.code, 0);
    assert.match(terminal.stdout, /Records:\s+2 \(1 req, 1 res/);
    assert.match(terminal.stdout, /search_docs: 1 calls/);

    const jsonResult = await runCli(["inspect", tracePath, "--filter", "tools/call", "--json"]);
    assert.equal(jsonResult.code, 0);
    const summary = JSON.parse(jsonResult.stdout);
    assert.equal(summary.totalRecords, 3);
    assert.equal(summary.requests, 2);
    assert.equal(summary.responses, 1);

    const noMatches = await runCli(["inspect", tracePath, "--filter", "missing-tool", "--json"]);
    assert.equal(noMatches.code, 0);
    assert.deepEqual(JSON.parse(noMatches.stdout), {
      totalRecords: 0,
      requests: 0,
      responses: 0,
      notifications: 0,
      errors: 0,
      avgLatencyMs: 0,
      p95LatencyMs: 0,
      maxLatencyMs: 0,
      tools: [],
    });

    const missingTerm = await runCli(["inspect", tracePath, "--filter", "--json"]);
    assert.equal(missingTerm.code, 1);
    assert.match(missingTerm.stderr, /Usage: mcp-trace inspect/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("replay rejects a --timeout that is not a positive integer", async () => {
  // 2147483648 is one past the longest delay setTimeout honours; Node would turn it
  // into 1 ms and kill the server before it answers.
  for (const value of [["0"], ["-5"], ["1.5"], ["abc"], ["2147483648"], []]) {
    const result = await runCli([
      "replay",
      "session.jsonl",
      "--timeout",
      ...value,
      "--",
      process.execPath,
      "-e",
      "",
    ]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--timeout must be an integer from 1 to 2147483647 milliseconds/);
  }
});

test("HELP and the replay usage line document --timeout", async () => {
  const help = await runCli(["--help"]);
  assert.match(help.stdout, /replay <trace\.jsonl> \[--timeout <ms>\]/);

  const noTarget = await runCli(["replay", "session.jsonl"]);
  assert.equal(noTarget.code, 1);
  assert.match(noTarget.stderr, /--timeout <ms>/);
});

test("--version and -v print the package version and exit 0", async () => {
  const pkg = JSON.parse(await readFile(resolve("package.json"), "utf8")) as { version: string };

  for (const flag of ["--version", "-v"]) {
    const result = await runCli([flag]);
    assert.equal(result.code, 0);
    assert.equal(result.stdout.trim(), pkg.version);
  }

  const help = await runCli(["--help"]);
  assert.match(help.stdout, /mcp-trace --version/);
});

test("replay accepts a positive --timeout and still replays the trace", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-timeout-"));
  const serverPath = join(dir, "mock-mcp.mjs");
  const tracePath = join(dir, "session.jsonl");

  await writeFile(
    serverPath,
    "import readline from \"node:readline\";\n" +
      "const rl = readline.createInterface({ input: process.stdin });\n" +
      "rl.on(\"line\", (line) => {\n" +
      "  if (!line.trim()) return;\n" +
      "  const req = JSON.parse(line);\n" +
      "  if (req.id !== undefined) {\n" +
      "    process.stdout.write(JSON.stringify({ jsonrpc: \"2.0\", id: req.id, result: { ok: true } }) + \"\\n\");\n" +
      "  }\n" +
      "});\n",
    "utf8",
  );

  await writeFile(
    tracePath,
    JSON.stringify({
      ts: "2026-12-06T00:00:00.000Z",
      direction: "client->server",
      kind: "request",
      id: 1,
      method: "initialize",
      payload: { jsonrpc: "2.0", id: 1, method: "initialize" },
    }) + "\n",
    "utf8",
  );

  try {
    const result = await runCli([
      "replay",
      tracePath,
      "--timeout",
      "10000",
      "--",
      process.execPath,
      serverPath,
    ]);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /Replayed 1 messages -> 1 responses/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a --timeout given to the server after -- is not consumed by the CLI", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-serverargs-"));
  const serverPath = join(dir, "mock-mcp.mjs");
  const tracePath = join(dir, "session.jsonl");
  const argvPath = join(dir, "argv.json");

  await writeFile(
    serverPath,
    "import { writeFileSync } from \"node:fs\";\n" +
      "import readline from \"node:readline\";\n" +
      "writeFileSync(process.env.MCP_ARGV_OUT, JSON.stringify(process.argv.slice(2)));\n" +
      "const rl = readline.createInterface({ input: process.stdin });\n" +
      "rl.on(\"line\", (line) => {\n" +
      "  if (!line.trim()) return;\n" +
      "  const req = JSON.parse(line);\n" +
      "  if (req.id !== undefined) {\n" +
      "    process.stdout.write(JSON.stringify({ jsonrpc: \"2.0\", id: req.id, result: {} }) + \"\\n\");\n" +
      "  }\n" +
      "});\n",
    "utf8",
  );

  await writeFile(
    tracePath,
    JSON.stringify({
      ts: "2026-12-06T00:00:00.000Z",
      direction: "client->server",
      kind: "request",
      id: 1,
      method: "initialize",
      payload: { jsonrpc: "2.0", id: 1, method: "initialize" },
    }) + "\n",
    "utf8",
  );

  const previous = process.env.MCP_ARGV_OUT;
  process.env.MCP_ARGV_OUT = argvPath;
  try {
    const result = await runCli([
      "replay",
      tracePath,
      "--timeout",
      "10000",
      "--",
      process.execPath,
      serverPath,
      "--timeout",
      "7",
    ]);
    assert.equal(result.code, 0);
    const serverArgs = JSON.parse(await readFile(argvPath, "utf8"));
    assert.deepEqual(serverArgs, ["--timeout", "7"]);
  } finally {
    if (previous === undefined) delete process.env.MCP_ARGV_OUT;
    else process.env.MCP_ARGV_OUT = previous;
    await rm(dir, { recursive: true, force: true });
  }
});


test("the --timeout the CLI accepts is the one replay waits with", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-deadline-"));
  const serverPath = join(dir, "slow-mcp.mjs");
  const tracePath = join(dir, "session.jsonl");

  await writeFile(
    serverPath,
    "import readline from \"node:readline\";\n" +
      "const rl = readline.createInterface({ input: process.stdin });\n" +
      "rl.on(\"line\", (line) => {\n" +
      "  if (!line.trim()) return;\n" +
      "  const req = JSON.parse(line);\n" +
      "  if (req.id === undefined) return;\n" +
      "  setTimeout(() => {\n" +
      "    process.stdout.write(JSON.stringify({ jsonrpc: \"2.0\", id: req.id, result: {} }) + \"\\n\");\n" +
      "  }, 250);\n" +
      "});\n",
    "utf8",
  );

  await writeFile(
    tracePath,
    JSON.stringify({
      ts: "2026-12-06T00:00:00.000Z",
      direction: "client->server",
      kind: "request",
      id: 1,
      method: "initialize",
      payload: { jsonrpc: "2.0", id: 1, method: "initialize" },
    }) + "\n",
    "utf8",
  );

  try {
    // The server needs ~250 ms. A shorter timeout must cut the run off...
    const short = await runCli([
      "replay", tracePath, "--timeout", "50", "--", process.execPath, serverPath,
    ]);
    assert.equal(short.code, 0);
    assert.match(short.stdout, /Replayed 1 messages -> 0 responses/);

    // ...and a longer one must collect the answer. Both use the same server, so a run
    // that ignored the flag and fell back to the 5000 ms default would fail the first.
    const long = await runCli([
      "replay", tracePath, "--timeout", "5000", "--", process.execPath, serverPath,
    ]);
    assert.equal(long.code, 0);
    assert.match(long.stdout, /Replayed 1 messages -> 1 responses/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterErrorRecords keeps error responses with their matching requests", () => {
  const records = parseTraceLines([
    JSON.stringify({ ts: "t1", direction: "client->server", kind: "request", id: 1, method: "tools/call", toolName: "ok_tool", payload: {} }),
    JSON.stringify({ ts: "t2", direction: "server->client", kind: "response", id: 1, method: "tools/call", toolName: "ok_tool", durationMs: 5, payload: {} }),
    JSON.stringify({ ts: "t3", direction: "client->server", kind: "request", id: 2, method: "tools/call", toolName: "bad_tool", payload: {} }),
    JSON.stringify({ ts: "t4", direction: "server->client", kind: "error", id: 2, method: "tools/call", toolName: "bad_tool", durationMs: 9, errorCode: -32603, payload: {} }),
  ].join("\n"));

  const filtered = filterErrorRecords(records);
  assert.equal(filtered.length, 2);
  assert.deepEqual(filtered.map((r) => r.id), [2, 2]);
});

test("filterErrorRecords does not leak earlier successful requests when request IDs are reused", () => {
  const records = parseTraceLines([
    // Run 1: id=1 succeeds and must be retired
    JSON.stringify({ ts: "t1", direction: "client->server", kind: "request", id: 1, method: "tools/call", toolName: "ok_tool", payload: {} }),
    JSON.stringify({ ts: "t2", direction: "server->client", kind: "response", id: 1, method: "tools/call", toolName: "ok_tool", durationMs: 4, payload: {} }),
    // Run 2: id=1 is reused and fails
    JSON.stringify({ ts: "t3", direction: "client->server", kind: "request", id: 1, method: "tools/call", toolName: "bad_tool", payload: {} }),
    JSON.stringify({ ts: "t4", direction: "server->client", kind: "error", id: 1, method: "tools/call", toolName: "bad_tool", durationMs: 7, errorCode: -32603, payload: {} }),
  ].join("\n"));

  const filtered = filterErrorRecords(records);
  assert.equal(filtered.length, 2);
  assert.deepEqual(filtered.map((r) => [r.ts, r.kind, r.toolName]), [
    ["t3", "request", "bad_tool"],
    ["t4", "error", "bad_tool"],
  ]);
});

test("mcp-trace inspect --errors-only composes with --filter and --json and handles empty errors", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-errors-only-"));
  const tracePath = join(dir, "session.jsonl");
  const cleanTracePath = join(dir, "clean.jsonl");

  await writeFile(
    tracePath,
    [
      JSON.stringify({ ts: "t1", direction: "client->server", kind: "request", id: 1, method: "tools/call", toolName: "ok_tool", payload: {} }),
      JSON.stringify({ ts: "t2", direction: "server->client", kind: "response", id: 1, method: "tools/call", toolName: "ok_tool", durationMs: 5, payload: {} }),
      JSON.stringify({ ts: "t3", direction: "client->server", kind: "request", id: 2, method: "tools/call", toolName: "bad_tool", payload: {} }),
      JSON.stringify({ ts: "t4", direction: "server->client", kind: "error", id: 2, method: "tools/call", toolName: "bad_tool", durationMs: 9, errorCode: -32603, payload: {} }),
      JSON.stringify({ ts: "t5", direction: "client->server", kind: "request", id: 3, method: "tools/call", toolName: "other_err", payload: {} }),
      JSON.stringify({ ts: "t6", direction: "server->client", kind: "error", id: 3, method: "tools/call", toolName: "other_err", durationMs: 11, errorCode: -32602, payload: {} }),
    ].join("\n") + "\n",
    "utf8",
  );
  await writeFile(
    cleanTracePath,
    [
      JSON.stringify({ ts: "t1", direction: "client->server", kind: "request", id: 1, method: "initialize", payload: {} }),
      JSON.stringify({ ts: "t2", direction: "server->client", kind: "response", id: 1, method: "initialize", durationMs: 3, payload: {} }),
    ].join("\n") + "\n",
    "utf8",
  );

  try {
    const jsonRes = await runCli(["inspect", tracePath, "--errors-only", "--filter", "bad_tool", "--json"]);
    assert.equal(jsonRes.code, 0, jsonRes.stderr);
    const parsed = JSON.parse(jsonRes.stdout) as { totalRecords: number; requests: number; errors: number; tools: Array<{ name: string }> };
    assert.equal(parsed.totalRecords, 2);
    assert.equal(parsed.requests, 1);
    assert.equal(parsed.errors, 1);
    assert.deepEqual(parsed.tools.map((t) => t.name), ["bad_tool"]);

    const emptyRes = await runCli(["inspect", cleanTracePath, "--errors-only"]);
    assert.equal(emptyRes.code, 0, emptyRes.stderr);
    assert.match(emptyRes.stdout, /No errors found in trace/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("redactPayload supports custom extra keys case-insensitively", () => {
  const payload = {
    "X-Tenant-Secret": "abc",
    nested: { session_id: "sess-123", ok: true },
  };
  const out = redactPayload(payload, ["x-tenant-secret", "SESSION_ID"]) as Record<string, unknown>;
  assert.equal(out["X-Tenant-Secret"], "[REDACTED]");
  assert.deepEqual(out["nested"], { session_id: "[REDACTED]", ok: true });
});

test("mcp-trace --redact-keys implies --redact and leaves wire bytes untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-redact-keys-"));
  const tracePath = join(dir, "trace.jsonl");
  const serverPath = join(dir, "echo-server.mjs");

  await writeFile(
    serverPath,
    `process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  for (const line of buf.split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { echo: msg.params } }) + "\\n");
  }
  buf = "";
});
`,
    "utf8",
  );

  try {
    const req = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { "X-Tenant-Secret": "super-secret", session_id: "s-42", plain: "hello" },
    }) + "\n";

    const res = await new Promise<{ code: number | null; stdout: string; stderr: string }>((done, fail) => {
      const child = spawn(
        process.execPath,
        [resolve("dist/src/cli.js"), "--out", tracePath, "--redact-keys", "x-tenant-secret,session_id", "--quiet", "--", process.execPath, serverPath],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      child.on("error", fail);
      child.on("close", (code) => done({ code, stdout, stderr }));
      child.stdin.end(req);
    });

    assert.equal(res.code, 0, res.stderr);
    // Wire bytes are never modified.
    assert.match(res.stdout, /super-secret/);
    assert.match(res.stdout, /s-42/);

    const saved = await readFile(tracePath, "utf8");
    assert.doesNotMatch(saved, /super-secret/);
    assert.doesNotMatch(saved, /s-42/);
    assert.match(saved, /\[REDACTED\]/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("inspect --filter changes the CLI summary without changing unfiltered output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-filter-"));
  try {
    const file = join(dir, "trace.jsonl");
    const lines = [
      { direction: "server->client", kind: "response", method: "cache-hit", toolName: "Search_Docs", durationMs: 10 },
      { direction: "server->client", kind: "response", method: "tools/list", durationMs: 30 },
    ].map((record) => JSON.stringify(record));
    await writeFile(file, lines.join("\n"));
    const unfiltered = await runCli(["inspect", file, "--json"]);
    assert.equal(unfiltered.code, 0, unfiltered.stderr);
    assert.equal(JSON.parse(unfiltered.stdout).totalRecords, 2);

    const filtered = await runCli(["inspect", file, "--filter", "search_docs", "--json"]);
    assert.equal(filtered.code, 0, filtered.stderr);
    const summary = JSON.parse(filtered.stdout);
    assert.equal(summary.totalRecords, 1);
    assert.equal(summary.avgLatencyMs, 10);
    assert.deepEqual(summary.tools.map((tool: { name: string }) => tool.name), ["Search_Docs"]);

    const hyphen = await runCli(["inspect", file, "--filter", "-h", "--json"]);
    assert.equal(hyphen.code, 0, hyphen.stderr);
    assert.equal(JSON.parse(hyphen.stdout).totalRecords, 1);

    for (const args of [["--help"], ["inspect", "--help"], ["inspect", file, "-h"]]) {
      const help = await runCli(args);
      assert.equal(help.code, 0);
      assert.match(help.stdout, /Usage:/);
    }

    const missing = await runCli(["inspect", file, "--filter", "--json"]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /Usage: mcp-trace inspect/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterTraceRecords ignores non-string method and tool names", () => {
  const records = parseTraceLines([
    { direction: "client->server", kind: "request", method: 123, toolName: "Search_Docs" },
    { direction: "client->server", kind: "request", method: "tools/call", toolName: {} },
    { direction: "client->server", kind: "request", method: [], toolName: false },
  ].map((record) => JSON.stringify(record)).join("\n"));
  assert.deepEqual(filterTraceRecords(records, "search_docs"), [records[0]]);
  assert.deepEqual(filterTraceRecords(records, "tools/call"), [records[1]]);
});

test("evaluateInspectGates checks failOnError and maxP95Ms thresholds", () => {
  const cleanSummary = summarizeTrace(parseTraceLines([
    JSON.stringify({ direction: "server->client", kind: "response", method: "tools/call", toolName: "ping", durationMs: 40, payload: {} }),
  ].join("\n")));
  assert.equal(evaluateInspectGates(cleanSummary, { failOnError: true, maxP95Ms: 50 }).passed, true);
  assert.equal(evaluateInspectGates(cleanSummary, { maxP95Ms: 40 }).passed, true);
  const slowGate = evaluateInspectGates(cleanSummary, { maxP95Ms: 25 });
  assert.equal(slowGate.passed, false);
  assert.match(slowGate.failures[0]!, /p95 latency 40\.0ms exceeds --max-p95 threshold 25ms/);

  const errorSummary = summarizeTrace(parseTraceLines([
    JSON.stringify({ direction: "server->client", kind: "error", method: "tools/call", toolName: "fail", durationMs: 120, payload: {} }),
  ].join("\n")));
  const bothGate = evaluateInspectGates(errorSummary, { failOnError: true, maxP95Ms: 100 });
  assert.equal(bothGate.passed, false);
  assert.equal(bothGate.failures.length, 2);
});

test("inspect --fail-on-error and --max-p95 enforce CI gates and validate inputs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-gates-"));
  try {
    const file = join(dir, "trace.jsonl");
    const lines = [
      { direction: "client->server", kind: "request", id: 1, method: "tools/call", toolName: "fast", payload: { jsonrpc: "2.0", id: 1 } },
      { direction: "server->client", kind: "response", id: 1, method: "tools/call", toolName: "fast", durationMs: 15, payload: { jsonrpc: "2.0", id: 1, result: "ok" } },
      { direction: "client->server", kind: "request", id: 2, method: "tools/call", toolName: "broken", payload: { jsonrpc: "2.0", id: 2 } },
      { direction: "server->client", kind: "error", id: 2, method: "tools/call", toolName: "broken", durationMs: 85, errorCode: -32000, errorMessage: "boom", payload: { jsonrpc: "2.0", id: 2, error: { code: -32000, message: "boom" } } },
    ].map((r) => JSON.stringify(r));
    await writeFile(file, lines.join("\n"));

    // Fails when error is present
    const errFail = await runCli(["inspect", file, "--fail-on-error", "--json"]);
    assert.equal(errFail.code, 1);
    assert.equal(JSON.parse(errFail.stdout).errors, 1);
    assert.match(errFail.stderr, /CI gate failed: trace contains 1 JSON-RPC error/);

    // Passes when filtered to the clean tool
    const filteredPass = await runCli(["inspect", file, "--filter", "fast", "--fail-on-error", "--max-p95", "20"]);
    assert.equal(filteredPass.code, 0, filteredPass.stderr);

    // Fails when p95 exceeds threshold
    const p95Fail = await runCli(["inspect", file, "--max-p95", "50"]);
    assert.equal(p95Fail.code, 1);
    assert.match(p95Fail.stderr, /exceeds --max-p95 threshold 50ms/);

    // Works with --errors-only
    const errorsOnlyFail = await runCli(["inspect", file, "--errors-only", "--fail-on-error"]);
    assert.equal(errorsOnlyFail.code, 1);

    // Rejects invalid --max-p95 values
    for (const bad of [[], ["0"], ["-5"], ["abc"], ["Infinity"]]) {
      const res = await runCli(["inspect", file, "--max-p95", ...bad]);
      assert.equal(res.code, 1);
      assert.match(res.stderr, /--max-p95 must be a positive finite number/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseIsoTimestamp accepts ISO-8601 dates and date-times and rejects anything else", () => {
  assert.equal(parseIsoTimestamp("2026-01-31T14:00:00Z"), Date.UTC(2026, 0, 31, 14));
  assert.equal(parseIsoTimestamp("2026-01-31T14:00:00.250Z"), Date.UTC(2026, 0, 31, 14, 0, 0, 250));
  assert.equal(parseIsoTimestamp("2026-01-31T16:00:00+02:00"), Date.UTC(2026, 0, 31, 14));
  assert.equal(parseIsoTimestamp("2026-01-31T14:00"), Date.UTC(2026, 0, 31, 14), "no offset is read as UTC");
  assert.equal(parseIsoTimestamp("2026-01-31"), Date.UTC(2026, 0, 31));
  assert.equal(parseIsoTimestamp("2024-02-29"), Date.UTC(2024, 1, 29));
  for (const bad of ["", "yesterday", "1700000000000", "2026-02-30", "2025-02-29", "2026-13-01", "2026-01-31T24:00:00Z", "2026-01-31T14:60Z", "31/01/2026", "2026-01-31 14:00"]) {
    assert.equal(parseIsoTimestamp(bad), undefined, bad);
  }
});

test("filterTimeRange keeps records inside inclusive bounds and drops ones without a timestamp", () => {
  const at = (ts: string | undefined, id: number) => ({ ts, direction: "server->client", kind: "response", id, payload: {} }) as unknown as Parameters<typeof filterTimeRange>[0][number];
  const records = [
    at("2026-01-31T13:59:59.999Z", 1),
    at("2026-01-31T14:00:00.000Z", 2),
    at("2026-01-31T14:10:00.000Z", 3),
    at("2026-01-31T14:15:00.000Z", 4),
    at("2026-01-31T14:15:00.001Z", 5),
    at(undefined, 6),
    at("not a date", 7),
  ];
  const ids = (rs: typeof records) => rs.map((r) => r.id);
  assert.equal(filterTimeRange(records, {}), records);
  const since = Date.UTC(2026, 0, 31, 14);
  const until = Date.UTC(2026, 0, 31, 14, 15);
  assert.deepEqual(ids(filterTimeRange(records, { sinceMs: since })), [2, 3, 4, 5]);
  assert.deepEqual(ids(filterTimeRange(records, { untilMs: until })), [1, 2, 3, 4]);
  assert.deepEqual(ids(filterTimeRange(records, { sinceMs: since, untilMs: until })), [2, 3, 4]);
});

test("inspect --since/--until slice the trace, compose with other flags and validate input", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-range-"));
  try {
    const file = join(dir, "trace.jsonl");
    const lines = [
      { ts: "2026-01-31T13:50:00.000Z", direction: "client->server", kind: "request", id: 1, method: "tools/call", toolName: "early", payload: { jsonrpc: "2.0", id: 1 } },
      { ts: "2026-01-31T13:50:00.020Z", direction: "server->client", kind: "error", id: 1, method: "tools/call", toolName: "early", durationMs: 20, errorCode: -32000, errorMessage: "old", payload: { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "old" } } },
      { ts: "2026-01-31T14:05:00.000Z", direction: "client->server", kind: "request", id: 2, method: "tools/call", toolName: "search_docs", payload: { jsonrpc: "2.0", id: 2 } },
      { ts: "2026-01-31T14:05:00.040Z", direction: "server->client", kind: "response", id: 2, method: "tools/call", toolName: "search_docs", durationMs: 40, payload: { jsonrpc: "2.0", id: 2, result: "ok" } },
      { ts: "2026-01-31T14:06:00.000Z", direction: "client->server", kind: "request", id: 3, method: "tools/call", toolName: "broken", payload: { jsonrpc: "2.0", id: 3 } },
      { ts: "2026-01-31T14:06:00.300Z", direction: "server->client", kind: "error", id: 3, method: "tools/call", toolName: "broken", durationMs: 300, errorCode: -32000, errorMessage: "boom", payload: { jsonrpc: "2.0", id: 3, error: { code: -32000, message: "boom" } } },
      { ts: "2026-01-31T14:30:00.000Z", direction: "client->server", kind: "request", id: 4, method: "tools/call", toolName: "late", payload: { jsonrpc: "2.0", id: 4 } },
      { ts: "2026-01-31T14:30:00.010Z", direction: "server->client", kind: "response", id: 4, method: "tools/call", toolName: "late", durationMs: 10, payload: { jsonrpc: "2.0", id: 4, result: "ok" } },
    ].map((r) => JSON.stringify(r));
    await writeFile(file, lines.join("\n"));
    const window = ["--since", "2026-01-31T14:00:00Z", "--until", "2026-01-31T14:15:00Z"];

    const windowed = await runCli(["inspect", file, ...window, "--json"]);
    assert.equal(windowed.code, 0, windowed.stderr);
    const summary = JSON.parse(windowed.stdout);
    assert.equal(summary.totalRecords, 4);
    assert.deepEqual(summary.tools.map((t: { name: string }) => t.name).sort(), ["broken", "search_docs"]);

    const sinceOnly = JSON.parse((await runCli(["inspect", file, "--since", "2026-01-31T14:00:00Z", "--json"])).stdout);
    assert.equal(sinceOnly.totalRecords, 6);
    const untilOnly = JSON.parse((await runCli(["inspect", file, "--until", "2026-01-31T14:00", "--json"])).stdout);
    assert.equal(untilOnly.totalRecords, 2, "a date-time without an offset is read as UTC");

    const withFilter = JSON.parse((await runCli(["inspect", file, ...window, "--filter", "search", "--json"])).stdout);
    assert.equal(withFilter.totalRecords, 2);
    assert.equal(withFilter.errors, 0);

    const errorsOnly = JSON.parse((await runCli(["inspect", file, "--errors-only", ...window, "--json"])).stdout);
    assert.equal(errorsOnly.totalRecords, 2, "the error outside the window is left out");
    assert.equal(errorsOnly.errors, 1);
    assert.deepEqual(errorsOnly.tools.map((t: { name: string }) => t.name), ["broken"]);

    const text = await runCli(["inspect", file, ...window]);
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /Records:\s+4 \(2 req, 1 res, 0 notif, 1 err\)/);
    assert.doesNotMatch(text.stdout, /early|late/);

    const empty = JSON.parse((await runCli(["inspect", file, "--since", "2027-01-01", "--json"])).stdout);
    assert.equal(empty.totalRecords, 0);

    for (const bad of [["--since"], ["--since", "--json"], ["--since", "yesterday"], ["--until", "2026-02-30"]]) {
      const res = await runCli(["inspect", file, ...bad]);
      assert.equal(res.code, 1, bad.join(" "));
      assert.match(res.stderr, new RegExp(`${bad[0]} must be an ISO-8601 date or date-time`));
      assert.equal(res.stdout, "");
    }

    const reversed = await runCli(["inspect", file, "--since", "2026-01-31T14:15:00Z", "--until", "2026-01-31T14:00:00Z"]);
    assert.equal(reversed.code, 1);
    assert.match(reversed.stderr, /--since must not be later than --until/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("compareReplayResponses detects value drift, missing, and unexpected responses", () => {
  // Key order differences are ignored (canonical comparison)
  assert.deepEqual(
    compareReplayResponses(
      [{ jsonrpc: "2.0", id: 1, result: { b: 2, a: 1 } }],
      [{ id: 1, jsonrpc: "2.0", result: { a: 1, b: 2 } }],
    ),
    [],
  );

  const mismatches = compareReplayResponses(
    [
      { jsonrpc: "2.0", id: 1, result: { status: "ok" } },
      { jsonrpc: "2.0", id: 2, result: { count: 3 } },
    ],
    [
      { jsonrpc: "2.0", id: 1, result: { status: "changed" } },
      { jsonrpc: "2.0", id: 3, result: { extra: true } },
    ],
  );
  assert.equal(mismatches.length, 3);
  assert.equal(mismatches[0]?.reason, "value-mismatch");
  assert.equal(mismatches[0]?.id, 1);
  assert.equal(mismatches[1]?.reason, "missing-response");
  assert.equal(mismatches[1]?.id, 2);
  assert.equal(mismatches[2]?.reason, "unexpected-response");
  assert.equal(mismatches[2]?.id, 3);
});

test("replay --strict passes on matching responses and fails with exit 1 on drift", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-strict-"));
  try {
    const tracePath = join(dir, "trace.jsonl");
    const matchingServer = join(dir, "match-server.mjs");
    const driftingServer = join(dir, "drift-server.mjs");

    await writeFile(
      tracePath,
      [
        JSON.stringify({
          ts: "2026-12-06T00:00:00.000Z",
          direction: "client->server",
          kind: "request",
          id: 1,
          method: "tools/call",
          toolName: "get_version",
          payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_version" } },
        }),
        JSON.stringify({
          ts: "2026-12-06T00:00:00.010Z",
          direction: "server->client",
          kind: "response",
          id: 1,
          method: "tools/call",
          toolName: "get_version",
          durationMs: 10,
          payload: { jsonrpc: "2.0", id: 1, result: { version: "1.0.0", ok: true } },
        }),
      ].join("\n"),
    );

    const makeServer = (version: string) => `
process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  for (const line of buf.split("\\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true, version: "${version}" } }) + "\\n");
  }
  buf = "";
});
`;
    await writeFile(matchingServer, makeServer("1.0.0"), "utf8");
    await writeFile(driftingServer, makeServer("2.0.0"), "utf8");

    // Strict passes when response matches canonically (even with different key order)
    const strictPass = await runCli(["replay", tracePath, "--strict", "--", process.execPath, matchingServer]);
    assert.equal(strictPass.code, 0, strictPass.stderr);
    assert.match(strictPass.stdout, /0 mismatches/);

    // Default (non-strict) passes even when response drifts
    const nonStrict = await runCli(["replay", tracePath, "--", process.execPath, driftingServer]);
    assert.equal(nonStrict.code, 0, nonStrict.stderr);
    assert.doesNotMatch(nonStrict.stdout, /mismatches/);

    // Strict fails when response drifts
    const strictFail = await runCli(["replay", tracePath, "--strict", "--", process.execPath, driftingServer]);
    assert.equal(strictFail.code, 1);
    assert.match(strictFail.stdout, /1 mismatches/);
    assert.match(strictFail.stderr, /Strict replay mismatch for id=1 \(value-mismatch\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("diffTraces computes per-method and per-tool latency/error deltas and added/removed tools", () => {
  const base = parseTraceLines([
    JSON.stringify({ direction: "server->client", kind: "response", method: "tools/call", toolName: "search", durationMs: 20, payload: {} }),
    JSON.stringify({ direction: "server->client", kind: "response", method: "tools/call", toolName: "legacy_tool", durationMs: 10, payload: {} }),
  ].join("\n"));
  const head = parseTraceLines([
    JSON.stringify({ direction: "server->client", kind: "response", method: "tools/call", toolName: "search", durationMs: 50, payload: {} }),
    JSON.stringify({ direction: "server->client", kind: "error", method: "tools/call", toolName: "search", durationMs: 80, payload: {} }),
    JSON.stringify({ direction: "server->client", kind: "response", method: "tools/call", toolName: "new_tool", durationMs: 15, payload: {} }),
  ].join("\n"));

  const diff = diffTraces(base, head);
  assert.equal(diff.overall.errors.delta, 1);
  assert.deepEqual(diff.addedTools, ["new_tool"]);
  assert.deepEqual(diff.removedTools, ["legacy_tool"]);

  const search = diff.tools.find((t) => t.name === "search");
  assert.ok(search);
  assert.equal(search.status, "changed");
  assert.equal(search.calls.base, 1);
  assert.equal(search.calls.head, 2);
  assert.equal(search.calls.delta, 1);
  assert.equal(search.errors.delta, 1);
  assert.equal(search.avgMs.delta, 45);
  assert.equal(search.p95Ms.delta, 60);

  const text = formatDiff(diff);
  assert.match(text, /MCP Trace Diff/);
  assert.match(text, /Added Tools:\s+new_tool/);
  assert.match(text, /Removed Tools:\s+legacy_tool/);
});

test("mcp-trace diff CLI outputs human-readable and JSON diffs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-diff-"));
  try {
    const basePath = join(dir, "base.jsonl");
    const headPath = join(dir, "head.jsonl");
    await writeFile(
      basePath,
      JSON.stringify({ direction: "server->client", kind: "response", method: "tools/call", toolName: "ping", durationMs: 10, payload: {} }) + "\n",
    );
    await writeFile(
      headPath,
      JSON.stringify({ direction: "server->client", kind: "response", method: "tools/call", toolName: "ping", durationMs: 35, payload: {} }) + "\n",
    );

    const textRes = await runCli(["diff", basePath, headPath]);
    assert.equal(textRes.code, 0, textRes.stderr);
    assert.match(textRes.stdout, /MCP Trace Diff/);
    assert.match(textRes.stdout, /ping \[changed\]/);

    const jsonRes = await runCli(["diff", basePath, headPath, "--json"]);
    assert.equal(jsonRes.code, 0, jsonRes.stderr);
    const parsed = JSON.parse(jsonRes.stdout);
    assert.equal(parsed.overall.avgLatencyMs.delta, 25);

    const badRes = await runCli(["diff", basePath]);
    assert.equal(badRes.code, 1);
    assert.match(badRes.stderr, /Usage: mcp-trace diff/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("renderMarkdownReport and renderHtmlReport format summary, tools, and escape untrusted HTML", () => {
  const records = parseTraceLines([
    JSON.stringify({
      ts: "2026-12-06T00:00:00.000Z",
      direction: "client->server",
      kind: "request",
      id: 1,
      method: "tools/call",
      toolName: "<script>alert(1)</script>",
      payload: { jsonrpc: "2.0", id: 1 },
    }),
    JSON.stringify({
      ts: "2026-12-06T00:00:00.042Z",
      direction: "server->client",
      kind: "error",
      id: 1,
      method: "tools/call",
      toolName: "<script>alert(1)</script>",
      durationMs: 42,
      errorCode: -32000,
      errorMessage: 'bad "input" & <tag>',
      payload: { jsonrpc: "2.0", id: 1, error: { code: -32000, message: 'bad "input" & <tag>' } },
    }),
  ].join("\n"));

  const md = renderMarkdownReport(records);
  assert.match(md, /^# MCP Trace Report/m);
  assert.match(md, /\| Total Records \| 2 \|/);
  assert.match(md, /## Tools/);
  assert.match(md, /## Timeline/);

  const html = renderHtmlReport(records);
  assert.match(html, /<!DOCTYPE html>/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /bad &quot;input&quot; &amp; &lt;tag&gt;/);
  assert.equal(escapeHtml(`a&b<c>d"e'f`), "a&amp;b&lt;c&gt;d&quot;e&#39;f");
});

test("mcp-trace export CLI writes markdown to stdout and html to --out file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-export-"));
  try {
    const tracePath = join(dir, "trace.jsonl");
    const outHtml = join(dir, "report.html");
    await writeFile(
      tracePath,
      JSON.stringify({
        ts: "2026-12-06T00:00:00.000Z",
        direction: "server->client",
        kind: "response",
        id: 1,
        method: "tools/call",
        toolName: "ping",
        durationMs: 12,
        payload: { jsonrpc: "2.0", id: 1, result: "pong" },
      }) + "\n",
    );

    const mdRes = await runCli(["export", tracePath, "--format", "markdown"]);
    assert.equal(mdRes.code, 0, mdRes.stderr);
    assert.match(mdRes.stdout, /# MCP Trace Report/);
    assert.match(mdRes.stdout, /\| ping \| 1 \| 0 \|/);

    const htmlRes = await runCli(["export", tracePath, "--format", "html", "--out", outHtml]);
    assert.equal(htmlRes.code, 0, htmlRes.stderr);
    assert.equal(htmlRes.stdout, "");
    const written = await readFile(outHtml, "utf8");
    assert.match(written, /<!DOCTYPE html>/);
    assert.match(written, /<td>ping<\/td>/);

    const badFmt = await runCli(["export", tracePath, "--format", "pdf"]);
    assert.equal(badFmt.code, 1);
    assert.match(badFmt.stderr, /--format must be "markdown", "html", or "chrome-trace"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("formatTailLine and matchesTailFilter format and filter single-line records", () => {
  const req = {
    ts: "2026-12-06T00:00:00.000Z",
    direction: "client->server" as const,
    kind: "request" as const,
    id: 1,
    method: "tools/call",
    toolName: "search_docs",
    payload: { jsonrpc: "2.0", id: 1 },
  };
  const err = {
    ts: "2026-12-06T00:00:00.050Z",
    direction: "server->client" as const,
    kind: "error" as const,
    id: 1,
    method: "tools/call",
    toolName: "search_docs",
    durationMs: 50,
    errorCode: -32000,
    errorMessage: "timeout",
    payload: { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "timeout" } },
  };

  assert.equal(
    formatTailLine(req),
    "[2026-12-06T00:00:00.000Z] -> request #1 tools/call(search_docs)",
  );
  assert.equal(
    formatTailLine(err),
    "[2026-12-06T00:00:00.050Z] <- error #1 tools/call(search_docs) (50.0ms) [-32000] timeout",
  );
  assert.equal(matchesTailFilter(req, "SEARCH_DOCS"), true);
  assert.equal(matchesTailFilter(req, "other"), false);
  assert.equal(matchesTailFilter(req, undefined), true);
});

test("IncrementalTraceReader buffers partial lines and reads newly appended JSONL records", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-tail-"));
  try {
    const tracePath = join(dir, "live.jsonl");
    const rec1 = JSON.stringify({
      ts: "2026-12-06T00:00:00.000Z",
      direction: "client->server",
      kind: "request",
      id: 1,
      method: "tools/call",
      toolName: "alpha",
      payload: { jsonrpc: "2.0", id: 1 },
    });
    const rec2 = JSON.stringify({
      ts: "2026-12-06T00:00:00.020Z",
      direction: "server->client",
      kind: "response",
      id: 1,
      method: "tools/call",
      toolName: "alpha",
      durationMs: 20,
      payload: { jsonrpc: "2.0", id: 1, result: "ok" },
    });

    // Write first record + partial second record
    const splitAt = Math.floor(rec2.length / 2);
    await writeFile(tracePath, `${rec1}\n${rec2.slice(0, splitAt)}`, "utf8");

    const reader = new IncrementalTraceReader();
    const batch1 = await reader.readAppended(tracePath);
    assert.equal(batch1.length, 1);
    assert.equal(batch1[0]?.toolName, "alpha");

    // Append rest of second record
    await appendFile(tracePath, `${rec2.slice(splitAt)}\n`, "utf8");
    const batch2 = await reader.readAppended(tracePath);
    assert.equal(batch2.length, 1);
    assert.equal(batch2[0]?.kind, "response");
    assert.equal(batch2[0]?.durationMs, 20);

    // No new bytes -> empty batch
    const batch3 = await reader.readAppended(tracePath);
    assert.equal(batch3.length, 0);

    // tailTraceFile streams newly appended matching records and stops cleanly on abort
    const lines: string[] = [];
    const controller = new AbortController();
    const tailPromise = tailTraceFile(tracePath, {
      filterTerm: "beta",
      write: (line) => {
        lines.push(line);
        controller.abort();
      },
      signal: controller.signal,
      pollIntervalMs: 30,
    });

    await new Promise((r) => setTimeout(r, 50));
    await appendFile(
      tracePath,
      JSON.stringify({
        ts: "2026-12-06T00:00:01.000Z",
        direction: "client->server",
        kind: "request",
        id: 2,
        method: "tools/call",
        toolName: "ignored_tool",
        payload: { jsonrpc: "2.0", id: 2 },
      }) + "\n" + JSON.stringify({
        ts: "2026-12-06T00:00:01.010Z",
        direction: "server->client",
        kind: "response",
        id: 2,
        method: "tools/call",
        toolName: "beta",
        durationMs: 10,
        payload: { jsonrpc: "2.0", id: 2, result: "ok" },
      }) + "\n",
      "utf8",
    );

    await tailPromise;
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /tools\/call\(beta\) \(10\.0ms\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("inspect histogram counts boundary latencies and omits unmeasured records", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "mcp-trace-histogram-"));
  try {
    const file = join(tmp, "trace.jsonl");
    const durations = [0, 9.99, 10, 49.99, 50, 199.99, 200, 999.99, 1000, 1000.01];
    const rows = durations.map((durationMs) => ({
      direction: "server->client",
      kind: "response",
      toolName: durationMs > 1000 ? "other" : "lookup",
      durationMs,
    }));
    await writeFile(file, [...rows,
      { direction: "server->client", kind: "response", toolName: "lookup" },
      { direction: "client->server", kind: "request", durationMs: 9000 },
    ].map((row) => JSON.stringify(row)).join("\n"));
    const expected = [
      { label: "<10ms", count: 2 },
      { label: "10-50ms", count: 2 },
      { label: "50-200ms", count: 2 },
      { label: "200-1000ms", count: 3 },
      { label: ">1000ms", count: 1 },
    ];

    const standard = await runCli(["inspect", file, "--json"]);
    const measured = await runCli(["inspect", file, "--histogram", "--json"]);
    assert.equal(standard.code, 0);
    assert.equal(measured.code, 0);
    const { latencyHistogram, ...summary } = JSON.parse(measured.stdout);
    assert.deepEqual(summary, JSON.parse(standard.stdout));
    assert.equal("latencyHistogram" in summary, false);
    assert.deepEqual(latencyHistogram, expected);

    const terminal = await runCli(["inspect", file, "--histogram"]);
    assert.equal(terminal.code, 0);
    assert.match(terminal.stdout, /Latency histogram/);
    for (const { label, count } of expected) {
      assert.ok(terminal.stdout.includes(`${label}: ${count}`));
    }

    const lookup = await runCli(["inspect", file, "--filter", "lookup", "--histogram", "--json"]);
    assert.equal(lookup.code, 0);
    assert.deepEqual(JSON.parse(lookup.stdout).latencyHistogram.map((bucket: { count: number }) => bucket.count), [2, 2, 2, 3, 0]);

    const noErrors = await runCli(["inspect", file, "--errors-only", "--histogram", "--json"]);
    assert.equal(noErrors.code, 0);
    assert.deepEqual(JSON.parse(noErrors.stdout).latencyHistogram.map((bucket: { count: number }) => bucket.count), [0, 0, 0, 0, 0]);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("summarizeTrace reports a real zero separately from missing durations", () => {
  const records = parseTraceLines([
    { direction: "server->client", kind: "response", durationMs: 0 },
    { direction: "server->client", kind: "response" },
    { direction: "server->client", kind: "error", durationMs: -1 },
    { direction: "server->client", kind: "error", durationMs: 1001 },
    { direction: "client->server", kind: "request", durationMs: 16 },
  ].map((row) => JSON.stringify(row)).join("\n"));
  assert.equal(summarizeTrace(records).latencyHistogram, undefined);
  assert.deepEqual(summarizeTrace(records, true).latencyHistogram?.map(({ count }) => count), [1, 0, 0, 0, 1]);
});

test("findSlowCalls lists server replies above the threshold, slowest first", () => {
  const records = parseTraceLines([
    { direction: "client->server", kind: "request", id: 1, method: "tools/call", toolName: "search", payload: {} },
    { direction: "server->client", kind: "response", id: 1, method: "tools/call", toolName: "search", durationMs: 120, payload: {} },
    { direction: "server->client", kind: "response", id: 2, method: "initialize", durationMs: 50, payload: {} },
    { direction: "server->client", kind: "error", id: "abc", method: "tools/call", toolName: "fetch", durationMs: 300, payload: {} },
    { direction: "server->client", kind: "response", id: 3, method: "tools/list", payload: {} },
    { direction: "server->client", kind: "notification", method: "notifications/progress", durationMs: 500, payload: {} },
  ].map((r) => JSON.stringify(r)).join("\n"));

  assert.deepEqual(findSlowCalls(records, 100), [
    { method: "tools/call", toolName: "fetch", id: "abc", durationMs: 300 },
    { method: "tools/call", toolName: "search", id: 1, durationMs: 120 },
  ]);
  // Strictly greater than the threshold
  assert.deepEqual(findSlowCalls(records, 120).map((c) => c.id), ["abc"]);
  assert.deepEqual(findSlowCalls(records, 1000), []);

  const text = formatSlowCalls(findSlowCalls(records, 100), 100);
  assert.match(text, /Slow calls \(> 100ms\): 2/);
  assert.match(text, /- tools\/call\(fetch\) #abc: 300\.0ms\n    - tools\/call\(search\) #1: 120\.0ms/);
  assert.equal(formatSlowCalls([], 100), "  Slow calls (> 100ms): none\n");

  // Control characters from the trace are escaped so each entry stays on one line
  const hostile = formatSlowCalls([{ method: "tools/call\nfake line", toolName: "x\u001b[31m", id: "1\r", durationMs: 200 }], 100);
  assert.equal(hostile.split("\n").length, 3);
  assert.match(hostile, /tools\/call\\u000afake line\(x\\u001b\[31m\) #1\\u000d: 200\.0ms/);

  // Out-of-schema labels are dropped when the slow-call list is built, so text and JSON agree
  const malformed = findSlowCalls(
    [{ direction: "server->client", kind: "response", method: { toString: 1 }, toolName: 7, id: { toString: 1 }, durationMs: 300 } as never],
    100,
  );
  assert.deepEqual(malformed, [{ durationMs: 300 }]);
  assert.match(formatSlowCalls(malformed, 100), /- response: 300\.0ms/);

  // Out-of-schema ids (objects that cannot be coerced to a string) are left out instead of throwing
  const odd = formatSlowCalls([{ method: "tools/call", id: { toString: 1 } as never, durationMs: 200 }], 100);
  assert.match(odd, /- tools\/call: 200\.0ms/);
});

test("inspect --slow-ms prints slow calls in terminal and JSON output and validates input", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-slow-ms-"));
  try {
    const file = join(dir, "trace.jsonl");
    const lines = [
      { direction: "client->server", kind: "request", id: 1, method: "tools/call", toolName: "fast", payload: { jsonrpc: "2.0", id: 1 } },
      { direction: "server->client", kind: "response", id: 1, method: "tools/call", toolName: "fast", durationMs: 15, payload: { jsonrpc: "2.0", id: 1, result: "ok" } },
      { direction: "client->server", kind: "request", id: 2, method: "tools/call", toolName: "slow", payload: { jsonrpc: "2.0", id: 2 } },
      { direction: "server->client", kind: "response", id: 2, method: "tools/call", toolName: "slow", durationMs: 450, payload: { jsonrpc: "2.0", id: 2, result: "ok" } },
    ].map((r) => JSON.stringify(r));
    await writeFile(file, lines.join("\n"));

    const terminal = await runCli(["inspect", file, "--slow-ms", "100"]);
    assert.equal(terminal.code, 0, terminal.stderr);
    assert.match(terminal.stdout, /Slow calls \(> 100ms\): 1\n    - tools\/call\(slow\) #2: 450\.0ms/);
    assert.doesNotMatch(terminal.stdout, /\(fast\) #1/);

    const json = await runCli(["inspect", file, "--slow-ms", "10", "--json"]);
    assert.equal(json.code, 0, json.stderr);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.slowMs, 10);
    assert.deepEqual(parsed.slowCalls, [
      { method: "tools/call", toolName: "slow", id: 2, durationMs: 450 },
      { method: "tools/call", toolName: "fast", id: 1, durationMs: 15 },
    ]);

    // Composes with --filter, and reports when nothing is slow
    const filtered = await runCli(["inspect", file, "--filter", "fast", "--slow-ms", "100"]);
    assert.match(filtered.stdout, /Slow calls \(> 100ms\): none/);

    // Without the flag, JSON output keeps its previous shape
    const plain = JSON.parse((await runCli(["inspect", file, "--json"])).stdout);
    assert.equal("slowCalls" in plain, false);

    for (const bad of [[], ["0"], ["-5"], ["abc"], ["Infinity"], [""]]) {
      const res = await runCli(["inspect", file, "--slow-ms", ...bad]);
      assert.equal(res.code, 1);
      assert.match(res.stderr, /--slow-ms must be a positive finite number/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("stripIgnoredFields removes dot-notation paths without mutating input or touching prototypes", () => {
  const original = {
    jsonrpc: "2.0",
    id: 1,
    result: {
      ok: true,
      timestamp: "2026-12-13T00:00:00Z",
      meta: { durationMs: 12, requestId: "abc" },
    },
  };
  const stripped = stripIgnoredFields(original, [
    "result.timestamp",
    "result.meta.durationMs",
    "result.missing.path",
    "__proto__.polluted",
  ]);
  assert.deepEqual(stripped, {
    jsonrpc: "2.0",
    id: 1,
    result: {
      ok: true,
      meta: { requestId: "abc" },
    },
  });
  assert.equal(original.result.timestamp, "2026-12-13T00:00:00Z");
  assert.equal(original.result.meta.durationMs, 12);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("compareReplayResponses ignores configured nondeterministic fields while catching real diffs", () => {
  const recorded = [
    {
      jsonrpc: "2.0" as const,
      id: 1,
      result: { ok: true, timestamp: "t1", meta: { durationMs: 10 } },
    },
  ];
  const sameExceptIgnored = [
    {
      jsonrpc: "2.0" as const,
      id: 1,
      result: { ok: true, timestamp: "t2", meta: { durationMs: 99 } },
    },
  ];
  const realDiff = [
    {
      jsonrpc: "2.0" as const,
      id: 1,
      result: { ok: false, timestamp: "t2", meta: { durationMs: 99 } },
    },
  ];

  assert.equal(compareReplayResponses(recorded, sameExceptIgnored).length, 1);
  assert.deepEqual(
    compareReplayResponses(recorded, sameExceptIgnored, [
      "result.timestamp",
      "result.meta.durationMs",
    ]),
    [],
  );
  assert.equal(
    compareReplayResponses(recorded, realDiff, [
      "result.timestamp",
      "result.meta.durationMs",
    ]).length,
    1,
  );
});

test("replayTraceFile strict mode honours ignoreFields end-to-end", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-ignore-"));
  try {
    const tracePath = join(dir, "trace.jsonl");
    const serverPath = join(dir, "server.mjs");
    await writeFile(
      tracePath,
      [
        JSON.stringify({
          ts: "2026-12-13T00:00:00.000Z",
          direction: "client->server",
          kind: "request",
          id: 1,
          method: "tools/call",
          payload: { jsonrpc: "2.0", id: 1, method: "tools/call" },
        }),
        JSON.stringify({
          ts: "2026-12-13T00:00:00.010Z",
          direction: "server->client",
          kind: "response",
          id: 1,
          method: "tools/call",
          payload: {
            jsonrpc: "2.0",
            id: 1,
            result: { value: "ok", timestamp: "recorded", meta: { durationMs: 5 } },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    await writeFile(
      serverPath,
      [
        'import { createInterface } from "node:readline";',
        'const rl = createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const req = JSON.parse(line);',
        '  process.stdout.write(JSON.stringify({',
        '    jsonrpc: "2.0",',
        '    id: req.id,',
        '    result: { value: "ok", timestamp: "live", meta: { durationMs: 42 } },',
        '  }) + "\\n");',
        '});',
      ].join("\n") + "\n",
      "utf8",
    );

    const strictFail = await replayTraceFile(tracePath, process.execPath, [serverPath], 5000, true);
    assert.equal(strictFail.mismatches.length, 1);

    const strictPass = await replayTraceFile(
      tracePath,
      process.execPath,
      [serverPath],
      5000,
      true,
      ["result.timestamp", "result.meta.durationMs"],
    );
    assert.deepEqual(strictPass.mismatches, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("stripPayload keeps only request metadata and does not mutate its input", () => {
  const payload = {
    jsonrpc: "2.0", id: 0, method: "tools/call",
    params: { name: "lookup", arguments: { body: "private" } },
    extra: "private-extension",
  };
  assert.deepEqual(JSON.parse(JSON.stringify(stripPayload(payload))), {
    jsonrpc: "2.0", id: 0, method: "tools/call", params: { name: "lookup" },
  });
  assert.equal(payload.params.arguments.body, "private");
  assert.equal(stripPayload({ params: { name: { body: "private" } } }).params, undefined);
  assert.equal(stripPayload({
    method: "example/label", params: { name: "synthetic-label" },
  }).params, undefined);
  assert.equal(stripPayload({
    method: "tools/call", params: { name: "" },
  }).params, undefined);
});

test("metadata-only proxy preserves wire bytes and removes bodies and error detail", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-strip-"));
  try {
    const serverPath = join(dir, "mock.mjs");
    const capture = join(dir, "in.bin");
    const trace = join(dir, "out.jsonl");
    const request = [
      { jsonrpc: "2.0", id: 0, method: "tools/call", params: { name: "lookup", arguments: [ "SYNTHETIC_ARGS" ] } },
      { jsonrpc: "2.0", id: "err", method: "tools/call", params: { name: "lookup" } },
      { jsonrpc: "2.0", method: "notifications/progress", params: { value: "SYNTHETIC_NOTICE" } },
    ].map((value) => JSON.stringify(value)).join("\r\n") + "\r\n";
    const response = [
      { jsonrpc: "2.0", id: 0, result: { body: "SYNTHETIC_RESULT" } },
      { jsonrpc: "2.0", id: "err", error: { code: -32603, message: "SYNTHETIC_ERROR", data: "SYNTHETIC_DATA" } },
    ].map((value) => " " + JSON.stringify(value)).join("\r\n") + "\r\n";
    await writeFile(serverPath, `
      import { writeFileSync } from "node:fs";
      const chunks = [];
      process.stdin.on("data", chunk => chunks.push(chunk));
      process.stdin.on("end", () => {
        writeFileSync(${JSON.stringify(capture)}, Buffer.concat(chunks));
        process.stdout.write(${JSON.stringify(response)});
      });
    `, "utf8");
    const proc = spawn(process.execPath, [
      resolve("dist/src/cli.js"), "--out", trace, "--strip-payloads",
      "--redact-keys", "name", "--", process.execPath, serverPath,
    ], { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    proc.stdout.on("data", (b: Buffer) => out.push(b));
    proc.stderr.on("data", (b: Buffer) => err.push(b));
    const code = await new Promise<number | null>((resolveRun, rejectRun) => {
      proc.on("error", rejectRun);
      proc.on("close", resolveRun);
      proc.stdin.end(request);
    });
    assert.equal(code, 0);
    assert.deepEqual(await readFile(capture), Buffer.from(request));
    assert.deepEqual(Buffer.concat(out), Buffer.from(response));
    const saved = await readFile(trace, "utf8");
    assert.doesNotMatch(saved, /SYNTHETIC_/);
    assert.doesNotMatch(Buffer.concat(err).toString(), /SYNTHETIC_/);
    assert.match(Buffer.concat(err).toString(), /ERROR\[-32603\]/);
    const records = parseTraceLines(saved);
    assert.equal(records.length, 5);
    assert.deepEqual(records[0]?.payload.params, { name: "lookup" });
    assert.equal(records[0]?.payload.id, 0);
    assert.equal(records[2]?.kind, "notification");
    assert.equal(records[2]?.payload.params, undefined);
    assert.equal(records[3]?.payload.result, undefined);
    assert.ok((records[3]?.durationMs ?? -1) >= 0);
    assert.deepEqual(records[4]?.payload.error, { code: -32603, message: "" });
    assert.equal(records[4]?.errorCode, -32603);
    assert.equal(records[4]?.errorMessage, undefined);
    assert.ok(records.every((r) => r.payloadStripped === true));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("replay refuses a trace with metadata-only records before starting the server", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-strip-replay-"));
  try {
    const serverPath = join(dir, "mock.mjs");
    const started = join(dir, "started.txt");
    const trace = join(dir, "mixed.jsonl");
    await writeFile(serverPath, `
      import { writeFileSync } from "node:fs";
      writeFileSync(${JSON.stringify(started)}, "started");
      process.stdin.resume();
    `, "utf8");
    const full = {
      ts: "2026-12-18T00:00:00.000Z", direction: "client->server", kind: "request",
      id: 1, method: "tools/call", toolName: "lookup",
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup", arguments: { q: "x" } } },
    };
    const stripped = {
      ts: "2026-12-18T00:00:01.000Z", direction: "client->server", kind: "request",
      id: 2, method: "tools/call", toolName: "lookup", payloadStripped: true,
      payload: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lookup" } },
    };
    await writeFile(trace, `${JSON.stringify(full)}\n${JSON.stringify(stripped)}\n`, "utf8");

    await assert.rejects(
      replayTraceFile(trace, process.execPath, [serverPath], 1000),
      /1 metadata-only record\(s\) saved with --strip-payloads/,
    );

    const proc = spawn(process.execPath, [
      resolve("dist/src/cli.js"), "replay", trace, "--strict", "--", process.execPath, serverPath,
    ], { stdio: ["ignore", "pipe", "pipe"] });
    const err: Buffer[] = [];
    proc.stderr.on("data", (b: Buffer) => err.push(b));
    const code = await new Promise<number | null>((resolveRun, rejectRun) => {
      proc.on("error", rejectRun);
      proc.on("close", resolveRun);
    });
    assert.equal(code, 1);
    assert.match(Buffer.concat(err).toString(), /replay needs the original requests and responses/);
    await assert.rejects(readFile(started, "utf8"), { code: "ENOENT" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("mergeTraces orders by timestamp, keeps ties stable and tags the source", () => {
  const rec = (ts: unknown, method: string, extra = {}) =>
    ({ ts, direction: "client->server", kind: "request", method, payload: {}, ...extra }) as unknown as TraceRecord;
  const a = [rec("2026-01-01T00:00:01Z", "a1"), rec(undefined, "a-no-ts"), rec("2026-01-01T00:00:03Z", "a3")];
  const b = [
    rec("not a date", "b-first"),
    // 00:00:01Z written with an offset: must tie with a1, not sort as text.
    rec("2026-01-01T02:00:01+02:00", "b1", { source: "earlier.jsonl" }),
    rec("2026-01-01T00:00:02Z", "b2", { custom: 7 }),
  ];

  const merged = mergeTraces([{ name: "a.jsonl", records: a }, { name: "b.jsonl", records: b }]);
  assert.deepEqual(merged.map((r) => [r.method, r.source]), [
    ["b-first", "b.jsonl"],
    ["a1", "a.jsonl"],
    ["a-no-ts", "a.jsonl"],
    ["b1", "earlier.jsonl"],
    ["b2", "b.jsonl"],
    ["a3", "a.jsonl"],
  ]);
  assert.equal((merged[4] as unknown as { custom: number }).custom, 7);
  assert.equal("source" in a[0]!, false, "input records are not mutated");
});

test("sourceNames falls back to the path when filenames collide", () => {
  assert.deepEqual(sourceNames(["x/one.jsonl", "two.jsonl"]), ["one.jsonl", "two.jsonl"]);
  assert.deepEqual(sourceNames(["x/s.jsonl", "y/s.jsonl", "z.jsonl"]), ["x/s.jsonl", "y/s.jsonl", "z.jsonl"]);
});

test("merge CLI writes to stdout or --out and validates its arguments", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-merge-"));
  try {
    const line = (ts: string, method: string) =>
      JSON.stringify({ ts, direction: "client->server", kind: "request", id: 1, method, payload: {} });
    const a = join(dir, "a.jsonl");
    const b = join(dir, "b.jsonl");
    const c = join(dir, "c.jsonl");
    await writeFile(a, `${line("2026-01-01T00:00:03Z", "third")}\n`, "utf8");
    await writeFile(b, `not json\n${line("2026-01-01T00:00:01Z", "first")}`, "utf8");
    await writeFile(c, `${line("2026-01-01T00:00:02Z", "second")}\n`, "utf8");

    const toStdout = await runCli(["merge", a, b, c]);
    assert.equal(toStdout.code, 0, toStdout.stderr);
    const records = parseTraceLines(toStdout.stdout);
    assert.deepEqual(records.map((r) => [r.method, r.source]), [
      ["first", "b.jsonl"],
      ["second", "c.jsonl"],
      ["third", "a.jsonl"],
    ]);

    const out = join(dir, "merged.jsonl");
    const toFile = await runCli(["merge", a, "--out", out, b, c]);
    assert.equal(toFile.code, 0, toFile.stderr);
    assert.equal(toFile.stdout, "");
    assert.equal(await readFile(out, "utf8"), toStdout.stdout);

    for (const [args, message] of [
      [["merge", a], /Usage: mcp-trace merge/],
      [["merge", a, b, "--out"], /--out requires a file path/],
      [["merge", a, b, "--json"], /unknown merge option "--json"/],
      [["merge", a, join(dir, "missing.jsonl")], /ENOENT/],
    ] as const) {
      const result = await runCli([...args]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, message);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Chrome Trace uses measured completions and separates overlapping merged calls", () => {
  const completion = (ms: number, durationMs: number, toolName: string, source?: string): TraceRecord => ({
    ts: new Date(Date.parse("2026-12-06T00:00:00Z") + ms).toISOString(),
    direction: "server->client", kind: "response", id: 1,
    method: "tools/call", toolName, source, durationMs, payload: { result: "SECRET" },
  });
  const result = completion(100, 80, "a", "first");
  const error = { ...completion(120, 70, "b", "first"), kind: "error" as const, errorCode: -32000, errorMessage: "SECRET" };
  const records: TraceRecord[] = [
    completion(90, 80, "c", "second"),
    error, result, completion(140, 20, "d", "first"),
    { ...result, durationMs: undefined },
    { ...result, durationMs: -1 },
    { ...result, durationMs: Number.POSITIVE_INFINITY },
    { ...result, ts: "bad" },
    { ...result, kind: "request" },
    { ...result, kind: "notification" },
  ];
  const output = renderChromeTrace(records);
  const { traceEvents: events } = JSON.parse(output);
  assert.equal(events.length, 4);
  assert.deepEqual(events.map((e: { name: string }) => e.name), ["tools/call(c)", "tools/call(a)", "tools/call(b)", "tools/call(d)"]);
  assert.equal(events[1].ts, Date.parse(result.ts) * 1000 - 80000);
  assert.equal(events[1].dur, 80000);
  assert.equal(events[1].ph, "X");
  assert.notEqual(events[0].pid, events[1].pid);
  assert.equal(events[1].pid, events[2].pid);
  assert.notEqual(events[1].tid, events[2].tid);
  assert.equal(events[1].tid, events[3].tid);
  assert.equal(events[2].cat, "mcp.error");
  assert.equal(events[2].args.errorCode, -32000);
  assert.doesNotMatch(output, /SECRET/);
  assert.deepEqual(JSON.parse(renderChromeTrace([])), { traceEvents: [] });
});

test("Chrome Trace CLI emits identical JSON on stdout and --out", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-chrome-"));
  try {
    const tracePath = join(dir, "trace.jsonl");
    const out = join(dir, "trace.json");
    const record: TraceRecord = {
      ts: "2026-12-06T00:00:00.000Z", direction: "server->client",
      kind: "response", method: "tools/list", durationMs: 0.125,
      payloadStripped: true, payload: {},
    };
    await writeFile(tracePath, JSON.stringify(record) + "\n");
    const result = await runCli(["export", tracePath, "--format", "chrome-trace"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).traceEvents[0].dur, 125);
    const toFile = await runCli(["export", tracePath, "--format", "chrome-trace", "--out", out]);
    assert.equal(toFile.code, 0, toFile.stderr);
    assert.equal(toFile.stdout, "");
    assert.equal(await readFile(out, "utf8"), result.stdout);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("proxy rotates whole records, counts existing bytes and retains two backups", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-rotate-"));
  try {
    const file = join(dir, "session.jsonl");
    const original = '{"note":"earlier session"}\n';
    await writeFile(file, original);
    const frames = [1, 2, 3].map((id) => JSON.stringify({
      jsonrpc: "2.0", id, result: { text: "café ☕" },
    }) + "\n");
    const send = (lines: string[]) => runCli([
      "--out", file, "--max-size", "1", "--quiet", "--", process.execPath,
      "-e", `process.stdout.write(${JSON.stringify(lines.join(""))})`,
    ]);
    const first = await send(frames.slice(0, 2));
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.stdout, frames.slice(0, 2).join(""));
    assert.equal(await readFile(join(dir, "session.2.jsonl"), "utf8"), original);

    const second = await send(frames.slice(2));
    assert.equal(second.code, 0, second.stderr);
    assert.equal(second.stdout, frames[2]);
    for (const [i, name] of ["session.2.jsonl", "session.1.jsonl", "session.jsonl"].entries()) {
      const line = await readFile(join(dir, name), "utf8");
      assert.equal(line.split("\n").length, 2);
      assert.ok(line.endsWith("\n"));
      assert.deepEqual(JSON.parse(line).payload, JSON.parse(frames[i]));
    }
    await assert.rejects(readFile(join(dir, "session.3.jsonl")), { code: "ENOENT" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("proxy measures UTF-8 bytes and rotates only when the next line exceeds the limit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-bytes-"));
  try {
    const file = join(dir, "session.jsonl");
    const frame = JSON.stringify({ jsonrpc: "2.0", method: "notify", params: { text: "☃☃" } }) + "\n";
    const send = (size: number) => runCli([
      "--out", file, "--max-size", String(size), "--quiet", "--", process.execPath,
      "-e", `process.stdout.write(${JSON.stringify(frame)})`,
    ]);
    assert.equal((await send(1024)).code, 0);
    const bytes = (await readFile(file)).length;
    assert.equal((await send(2 * bytes)).code, 0);
    assert.equal((await readFile(file)).length, 2 * bytes);
    assert.equal((await send(3 * bytes - 1)).code, 0);
    assert.equal((await readFile(join(dir, "session.1.jsonl"))).length, 2 * bytes);
    assert.equal((await readFile(file)).length, bytes);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("proxy rejects a missing output or invalid byte limit before starting the server", async () => {
  for (const flags of [["--max-size", "100"], ...["0", "-1", "1.5", "abc", "9007199254740992", ""]
    .map((size) => ["--out", "unused.jsonl", "--max-size", size])]) {
    const result = await runCli([...flags, "--", process.execPath, "-e", "console.log('started')"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--max-size/);
    assert.equal(result.stdout, "");
  }
});

test("a response still matches its pending request across rotation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-pair-"));
  try {
    const file = join(dir, "trace.jsonl");
    const request = '{"jsonrpc":"2.0","id":4,"method":"initialize"}\n';
    const reply = '{"jsonrpc":"2.0","id":4,"result":{}}\n';
    const proc = spawn(process.execPath, [
      resolve("dist/src/cli.js"), "--out", file, "--max-size", "1", "--quiet",
      "--", process.execPath, "-e",
      `process.stdin.resume().on("end", () => process.stdout.write(${JSON.stringify(reply)}))`,
    ]);
    let stdout = "";
    proc.stdout.on("data", (data) => (stdout += data));
    const code = await new Promise<number | null>((resolveRun, rejectRun) => {
      proc.on("error", rejectRun);
      proc.on("close", resolveRun);
      proc.stdin.end(request);
    });
    assert.equal(code, 0);
    assert.equal(stdout, reply);
    const sent = JSON.parse(await readFile(join(dir, "trace.1.jsonl"), "utf8"));
    const received = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(sent.payload, JSON.parse(request));
    assert.deepEqual(received.payload, JSON.parse(reply));
    assert.equal(received.method, "initialize");
    assert.ok(received.durationMs >= 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function traceLine(record: Record<string, unknown>): string {
  return JSON.stringify({ ts: "2026-12-22T10:00:00.000Z", ...record });
}

test("validateTrace accepts a well-formed session", () => {
  const content = [
    traceLine({ direction: "client->server", kind: "request", id: 1, method: "initialize", payload: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} } }),
    traceLine({ direction: "server->client", kind: "response", id: 1, payload: { jsonrpc: "2.0", id: 1, result: {} } }),
    traceLine({ direction: "client->server", kind: "notification", method: "notifications/initialized", payload: { jsonrpc: "2.0", method: "notifications/initialized" } }),
    traceLine({ direction: "client->server", kind: "request", id: "a", method: "tools/call", payload: { jsonrpc: "2.0", id: "a", method: "tools/call", params: { name: "x" } } }),
    traceLine({ direction: "server->client", kind: "error", id: "a", payload: { jsonrpc: "2.0", id: "a", error: { code: -32602, message: "bad" } } }),
    // A request the server sends (sampling) is answered by the client.
    traceLine({ direction: "server->client", kind: "request", id: 1, method: "sampling/createMessage", payload: { jsonrpc: "2.0", id: 1, method: "sampling/createMessage" } }),
    traceLine({ direction: "client->server", kind: "response", id: 1, payload: { jsonrpc: "2.0", id: 1, result: {} } }),
    traceLine({ direction: "server->client", kind: "error", id: null, payload: { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } } }),
    // Still waiting for a response when the trace ends: not a violation.
    traceLine({ direction: "client->server", kind: "request", id: 2, method: "tools/list", payload: { jsonrpc: "2.0", id: 2, method: "tools/list" } }),
    "",
  ].join("\n");

  const report = validateTrace(content);
  assert.deepEqual(report.violations, []);
  assert.equal(report.valid, true);
  assert.equal(report.records, 9);
  assert.equal(formatValidation("s.jsonl", report), "s.jsonl: 9 records, no violations\n");
});

test("validateTrace reports each violation with its line and rule", () => {
  const content = [
    "not json",
    JSON.stringify({ hello: "world" }),
    traceLine({ direction: "client->server", payload: { id: 1, method: "initialize" } }),
    traceLine({ direction: "client->server", payload: { jsonrpc: "2.0", id: 2, method: "tools/list" } }),
    traceLine({ direction: "client->server", payload: { jsonrpc: "2.0", id: 2, method: "tools/list" } }),
    traceLine({ direction: "server->client", payload: { jsonrpc: "2.0", id: 99, result: {} } }),
    traceLine({ direction: "server->client", payload: { jsonrpc: "2.0", id: 2 } }),
    traceLine({ direction: "server->client", payload: { jsonrpc: "2.0", id: 2, result: {}, error: { code: 1, message: "x" } } }),
    traceLine({ direction: "server->client", payload: { jsonrpc: "2.0", id: 1, error: { code: "x" } } }),
    traceLine({ direction: "client->server", payload: { jsonrpc: "2.0", id: { nested: true }, method: "x" } }),
    traceLine({ direction: "client->server", payload: { jsonrpc: "2.0", id: 5, method: "" } }),
    traceLine({ direction: "client->server", payload: { jsonrpc: "2.0", id: null, method: "x" } }),
    traceLine({ direction: "server->client", payload: { jsonrpc: "2.0", id: null, result: {} } }),
    traceLine({ direction: "server->client", payload: { jsonrpc: "2.0", result: {} } }),
  ].join("\n");

  const report = validateTrace(content);
  assert.equal(report.valid, false);
  assert.deepEqual(
    report.violations.map((v) => [v.line, v.rule]),
    [
      [1, "invalid-json"],
      [2, "not-a-record"],
      [3, "jsonrpc-version"],
      [5, "duplicate-request-id"],
      [6, "orphan-response"],
      [7, "invalid-shape"],
      [8, "invalid-shape"],
      [9, "invalid-error"],
      [10, "invalid-id"],
      [11, "invalid-method"],
      [12, "invalid-id"],
      [13, "invalid-id"],
      [14, "invalid-shape"],
    ],
  );
  assert.match(formatValidation("s.jsonl", report), /^s\.jsonl: 14 records, 13 violations\n  line 1: invalid-json: /);
});

test("validateTrace treats 1 and \"1\" as different ids", () => {
  const content = [
    traceLine({ direction: "client->server", payload: { jsonrpc: "2.0", id: 1, method: "a" } }),
    traceLine({ direction: "client->server", payload: { jsonrpc: "2.0", id: "1", method: "b" } }),
    traceLine({ direction: "server->client", payload: { jsonrpc: "2.0", id: "1", result: {} } }),
    traceLine({ direction: "server->client", payload: { jsonrpc: "2.0", id: "2", result: {} } }),
  ].join("\n");

  assert.deepEqual(validateTrace(content).violations.map((v) => [v.line, v.rule]), [[4, "orphan-response"]]);
});

test("validateTrace pairs merged records within their own source", () => {
  const content = [
    traceLine({ source: "a.jsonl", direction: "client->server", payload: { jsonrpc: "2.0", id: 1, method: "x" } }),
    traceLine({ source: "b.jsonl", direction: "client->server", payload: { jsonrpc: "2.0", id: 1, method: "x" } }),
    traceLine({ source: "b.jsonl", direction: "server->client", payload: { jsonrpc: "2.0", id: 1, result: {} } }),
    traceLine({ source: "c.jsonl", direction: "server->client", payload: { jsonrpc: "2.0", id: 1, result: {} } }),
  ].join("\n");

  assert.deepEqual(validateTrace(content).violations.map((v) => [v.line, v.rule]), [[4, "orphan-response"]]);
});

test("validateTrace accepts responses saved with --strip-payloads", () => {
  const request = stripPayload({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "search", arguments: { q: "x" } } });
  const response = stripPayload({ jsonrpc: "2.0", id: 7, result: { content: [] } });
  const content = [
    traceLine({ direction: "client->server", payloadStripped: true, payload: request }),
    traceLine({ direction: "server->client", payloadStripped: true, payload: response }),
  ].join("\n");

  assert.equal(validateTrace(content).valid, true);
});

test("mcp-trace validate CLI exits 0 or 1 and prints text or JSON", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-validate-"));
  const good = join(dir, "good.jsonl");
  const bad = join(dir, "bad.jsonl");
  await writeFile(good, [
    traceLine({ direction: "client->server", payload: { jsonrpc: "2.0", id: 1, method: "tools/list" } }),
    traceLine({ direction: "server->client", payload: { jsonrpc: "2.0", id: 1, result: {} } }),
  ].join("\n") + "\n", "utf8");
  await writeFile(bad, `${traceLine({ direction: "server->client", payload: { jsonrpc: "2.0", id: 3, result: {} } })}\n`, "utf8");

  try {
    const ok = await runCli(["validate", good]);
    assert.equal(ok.code, 0);
    assert.equal(ok.stdout, `${good}: 2 records, no violations\n`);

    const failed = await runCli(["validate", bad]);
    assert.equal(failed.code, 1);
    assert.match(failed.stdout, /1 violation\n {2}line 1: orphan-response: response id 3 has no earlier request\n$/);

    const json = await runCli(["validate", bad, "--json"]);
    assert.equal(json.code, 1);
    assert.deepEqual(JSON.parse(json.stdout), {
      records: 1,
      valid: false,
      violations: [{ line: 1, rule: "orphan-response", message: "response id 3 has no earlier request" }],
    });

    const usage = await runCli(["validate"]);
    assert.equal(usage.code, 1);
    assert.match(usage.stderr, /Usage: mcp-trace validate/);

    const unknown = await runCli(["validate", good, "--strict"]);
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /unknown validate option "--strict"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const ANSI_ESCAPE = "\u001b[";

function assertNoAnsi(text: string, label: string): void {
  assert.equal(text.includes(ANSI_ESCAPE), false, `${label} must not contain ANSI escapes: ${JSON.stringify(text)}`);
}

function assertHasAnsi(text: string, label: string): void {
  assert.equal(text.includes(ANSI_ESCAPE), true, `${label} must contain ANSI escapes: ${JSON.stringify(text)}`);
}

test("shouldUseColor honours NO_COLOR presence, --no-color, and TTY detection", () => {
  // NO_COLOR disables colour by presence alone, even with an empty value.
  assert.equal(hasNoColorEnv({}), false);
  assert.equal(hasNoColorEnv({ NO_COLOR: "" }), true);
  assert.equal(hasNoColorEnv({ NO_COLOR: "0" }), true);
  assert.equal(hasNoColorEnv({ NO_COLOR: "1" }), true);

  assert.equal(shouldUseColor({ env: { NO_COLOR: "" }, isTTY: true }), false);
  assert.equal(shouldUseColor({ env: { NO_COLOR: "1" }, isTTY: true, color: true }), false);
  assert.equal(shouldUseColor({ env: {}, noColor: true, isTTY: true }), false);

  assert.equal(shouldUseColor({ env: {}, isTTY: true }), true);
  assert.equal(shouldUseColor({ env: {}, isTTY: false }), false);
  assert.equal(shouldUseColor({ env: {}, isTTY: undefined }), false);
  assert.equal(shouldUseColor({ env: {}, isTTY: false, forceColor: true }), true);
  assert.equal(shouldUseColor({ env: {}, isTTY: false, color: false }), false);
});

test("formatSummary, formatStderrLine, and formatReplayResult are ANSI-free when colour is disabled", () => {
  const summary = summarizeTrace(parseTraceLines([
    JSON.stringify({ ts: "t1", direction: "client->server", kind: "request", id: 1, method: "tools/call", toolName: "ping", payload: {} }),
    JSON.stringify({ ts: "t2", direction: "server->client", kind: "response", id: 1, method: "tools/call", toolName: "ping", durationMs: 42, payload: {} }),
    JSON.stringify({ ts: "t3", direction: "server->client", kind: "error", id: 2, method: "tools/call", toolName: "ping", durationMs: 7, errorCode: -32603, errorMessage: "boom", payload: {} }),
  ].join("\n")));

  const plain = formatSummary(summary, false);
  assertNoAnsi(plain, "formatSummary(false)");
  assert.match(plain, /MCP Trace Summary/);
  assert.match(plain, /Latency:\s+avg 24\.5ms \| p95 42\.0ms \| max 42\.0ms/);
  assertNoAnsi(formatSummary(summary, { noColor: true }), "formatSummary({noColor:true})");
  assertNoAnsi(formatSummary(summary, { env: { NO_COLOR: "" }, isTTY: true }), "formatSummary with NO_COLOR env");
  assertHasAnsi(formatSummary(summary, true), "formatSummary(true)");
  assert.equal(stripAnsi(formatSummary(summary, true)), plain);
  // Default resolution also strips back to the same plain text.
  assert.equal(stripAnsi(formatSummary(summary)), plain);

  const request = { ts: "t1", direction: "client->server" as const, kind: "request" as const, id: 1, method: "tools/call", toolName: "ping", payload: {} };
  const error = { ts: "t2", direction: "server->client" as const, kind: "error" as const, id: 2, method: "tools/call", toolName: "ping", durationMs: 7, errorCode: -32603, errorMessage: "boom", payload: {} };
  for (const rec of [request, error]) {
    const plainLine = formatStderrLine(rec, false);
    assertNoAnsi(plainLine, "formatStderrLine(false)");
    assertHasAnsi(formatStderrLine(rec, true), "formatStderrLine(true)");
    assert.equal(stripAnsi(formatStderrLine(rec, true)), plainLine);
    assertNoAnsi(formatStderrLine(rec, { env: { NO_COLOR: "1" }, isTTY: true }), "formatStderrLine with NO_COLOR env");
  }
  assert.equal(
    formatStderrLine(request, false),
    "[mcp-trace] -> request #1 tools/call(ping)\n",
  );

  const replayResult = { sent: 2, received: 1, errors: 1 };
  assert.equal(formatReplayResult(replayResult, false), "Replayed 2 messages -> 1 responses (1 errors)\n");
  assertHasAnsi(formatReplayResult(replayResult, true), "formatReplayResult(true)");
  assert.equal(stripAnsi(formatReplayResult(replayResult, true)), formatReplayResult(replayResult, false));
  assertNoAnsi(formatReplayResult(replayResult, { noColor: true }), "formatReplayResult({noColor:true})");
});

test("inspectTraceFile never colours JSON and honours explicit colour preference for text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-color-inspect-"));
  const tracePath = join(dir, "session.jsonl");
  await writeFile(
    tracePath,
    JSON.stringify({ ts: "t1", direction: "server->client", kind: "response", id: 1, method: "tools/call", toolName: "ping", durationMs: 42, payload: {} }) + "\n",
    "utf8",
  );
  try {
    const plain = await inspectTraceFile(tracePath, false, undefined, false, false);
    assertNoAnsi(plain, "inspectTraceFile plain");
    const coloured = await inspectTraceFile(tracePath, false, undefined, false, true);
    assertHasAnsi(coloured, "inspectTraceFile coloured");
    assert.equal(stripAnsi(coloured), plain);

    const json = await inspectTraceFile(tracePath, true, undefined, false, true);
    assertNoAnsi(json, "inspectTraceFile json");
    assert.equal(JSON.parse(json).totalRecords, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI accepts a global --no-color for inspect in any position and respects NO_COLOR", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-color-cli-"));
  const tracePath = join(dir, "session.jsonl");
  await writeFile(
    tracePath,
    JSON.stringify({ ts: "t1", direction: "server->client", kind: "response", id: 1, method: "tools/call", toolName: "ping", durationMs: 42, payload: {} }) + "\n",
    "utf8",
  );
  try {
    for (const args of [
      ["--no-color", "inspect", tracePath],
      ["inspect", "--no-color", tracePath],
      ["inspect", tracePath, "--no-color"],
      ["inspect", tracePath],
    ]) {
      const result = await runCli(args, { NO_COLOR: undefined });
      assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`);
      assert.match(result.stdout, /MCP Trace Summary/);
      assertNoAnsi(result.stdout, `inspect ${args.join(" ")}`);
      assertNoAnsi(result.stderr, `inspect stderr ${args.join(" ")}`);
    }

    for (const env of [{ NO_COLOR: "1" }, { NO_COLOR: "" }]) {
      const result = await runCli(["inspect", tracePath, "--color"], env);
      assert.equal(result.code, 0, result.stderr);
      assertNoAnsi(result.stdout, `inspect with ${JSON.stringify(env)}`);
    }

    const forced = await runCli(["inspect", tracePath, "--color"], { NO_COLOR: undefined });
    assert.equal(forced.code, 0, forced.stderr);
    assertHasAnsi(forced.stdout, "inspect --color on a pipe");
    assert.match(stripAnsi(forced.stdout), /MCP Trace Summary/);

    const jsonForced = await runCli(["inspect", tracePath, "--json", "--color"], { NO_COLOR: undefined });
    assert.equal(jsonForced.code, 0, jsonForced.stderr);
    assertNoAnsi(jsonForced.stdout, "inspect --json --color");
    assert.equal(JSON.parse(jsonForced.stdout).totalRecords, 1);

    // The token after --filter is a filter term, not the global flag.
    const filterValue = await runCli(["inspect", tracePath, "--filter", "--no-color"]);
    assert.equal(filterValue.code, 1);
    assert.match(filterValue.stderr, /Usage: mcp-trace inspect/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function runProxyCli(
  args: string[],
  input: string,
  env?: Record<string, string | undefined>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  let childEnv: NodeJS.ProcessEnv | undefined;
  if (env) {
    childEnv = { ...process.env };
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete childEnv[key];
      else childEnv[key] = value;
    }
  }
  return new Promise((resolveRun, rejectRun) => {
    const proc = spawn(process.execPath, [resolve("dist/src/cli.js"), ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv,
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    proc.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    proc.on("error", rejectRun);
    proc.on("close", (code) => resolveRun({ code, stdout, stderr }));
    proc.stdin.end(input);
  });
}

const MOCK_MCP_SERVER = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true, argv: process.argv.slice(2) } }) + "\\n");
  }
});
`;

test("CLI proxy honours --no-color and NO_COLOR on stderr logs and forwards a server --no-color untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-color-proxy-"));
  const serverPath = join(dir, "mock-mcp.mjs");
  await writeFile(serverPath, MOCK_MCP_SERVER, "utf8");
  const request = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`;
  try {
    const plain = await runProxyCli(
      ["--no-color", "--", process.execPath, serverPath, "--no-color"],
      request,
      { NO_COLOR: undefined },
    );
    assert.equal(plain.code, 0, plain.stderr);
    assertNoAnsi(plain.stderr, "proxy --no-color stderr");
    assert.match(plain.stderr, /\[mcp-trace\] -> request #1 initialize/);
    const forwarded = JSON.parse(plain.stdout.trim());
    assert.deepEqual(forwarded.result.argv, ["--no-color"]);

    const forced = await runProxyCli(
      ["--color", "--", process.execPath, serverPath],
      request,
      { NO_COLOR: undefined },
    );
    assert.equal(forced.code, 0, forced.stderr);
    assertHasAnsi(forced.stderr, "proxy --color stderr");
    assert.match(stripAnsi(forced.stderr), /\[mcp-trace\] -> request #1 initialize/);
    assertNoAnsi(forced.stdout, "proxy stdout JSON-RPC bytes");

    for (const env of [{ NO_COLOR: "1" }, { NO_COLOR: "" }]) {
      const result = await runProxyCli(["--color", "--", process.execPath, serverPath], request, env);
      assert.equal(result.code, 0, result.stderr);
      assertNoAnsi(result.stderr, `proxy with ${JSON.stringify(env)}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI replay and --help honour --no-color and NO_COLOR", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-trace-color-replay-"));
  const serverPath = join(dir, "mock-mcp.mjs");
  const tracePath = join(dir, "session.jsonl");
  await writeFile(serverPath, MOCK_MCP_SERVER, "utf8");
  await writeFile(
    tracePath,
    JSON.stringify({
      ts: "2026-12-06T00:00:00.000Z",
      direction: "client->server",
      kind: "request",
      id: 1,
      method: "initialize",
      payload: { jsonrpc: "2.0", id: 1, method: "initialize" },
    }) + "\n",
    "utf8",
  );
  try {
    for (const args of [
      ["--no-color", "replay", tracePath, "--", process.execPath, serverPath],
      ["replay", "--no-color", tracePath, "--", process.execPath, serverPath],
      ["replay", tracePath, "--no-color", "--", process.execPath, serverPath],
      ["replay", tracePath, "--", process.execPath, serverPath],
    ]) {
      const result = await runCli(args, { NO_COLOR: undefined });
      assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`);
      assert.equal(result.stdout, "Replayed 1 messages -> 1 responses (0 errors)\n");
      assertNoAnsi(result.stdout, `replay ${args.join(" ")}`);
    }

    const forced = await runCli(["replay", tracePath, "--color", "--", process.execPath, serverPath], { NO_COLOR: undefined });
    assert.equal(forced.code, 0, forced.stderr);
    assertHasAnsi(forced.stdout, "replay --color");
    assert.equal(stripAnsi(forced.stdout), "Replayed 1 messages -> 1 responses (0 errors)\n");

    const noColorEnv = await runCli(["replay", tracePath, "--color", "--", process.execPath, serverPath], { NO_COLOR: "" });
    assert.equal(noColorEnv.code, 0, noColorEnv.stderr);
    assertNoAnsi(noColorEnv.stdout, "replay with empty NO_COLOR");

    const help = await runCli(["--no-color", "--help"], { NO_COLOR: undefined });
    assert.equal(help.code, 0);
    assert.match(help.stdout, /--no-color/);
    assert.match(help.stdout, /NO_COLOR/);
    assertNoAnsi(help.stdout, "--help --no-color");

    const helpForced = await runCli(["--help", "--color"], { NO_COLOR: undefined });
    assert.equal(helpForced.code, 0);
    assertHasAnsi(helpForced.stdout, "--help --color");
    assert.match(stripAnsi(helpForced.stdout), /Usage:/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
