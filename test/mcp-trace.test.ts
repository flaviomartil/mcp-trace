import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { hasNoColorEnv, shouldUseColor, stripAnsi } from "../src/color.js";
import { filterErrorRecords, filterTraceRecords, formatSummary, inspectTraceFile, parseTraceLines, summarizeTrace } from "../src/inspect.js";
import { extractToolName, LineFrameParser } from "../src/parser.js";
import { formatStderrLine, redactPayload } from "../src/proxy.js";
import { formatReplayResult, replayTraceFile } from "../src/replay.js";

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
