import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { green, red, resolveColorPreference, type ColorPreference } from "./color.js";
import { parseTraceLines } from "./inspect.js";
import { LineFrameParser } from "./parser.js";
import type { JsonRpcMessage } from "./types.js";

export interface ReplayMismatch {
  id: string | number | null;
  reason: "missing-response" | "unexpected-response" | "value-mismatch";
  expected?: JsonRpcMessage;
  actual?: JsonRpcMessage;
}

export function formatReplayResult(
  result: Pick<ReplayResult, "sent" | "received" | "errors"> & { mismatches?: ReplayMismatch[] },
  color?: ColorPreference,
  strict = false,
): string {
  const enabled = resolveColorPreference(color, process.stdout.isTTY);
  const mismatchPart = strict ? `, ${result.mismatches?.length ?? 0} mismatches` : "";
  const text = `Replayed ${result.sent} messages -> ${result.received} responses (${result.errors} errors${mismatchPart})`;
  const hasProblems = result.errors > 0 || (strict && (result.mismatches?.length ?? 0) > 0);
  return `${hasProblems ? red(text, enabled) : green(text, enabled)}
`;
}

export interface ReplayResult {
  sent: number;
  received: number;
  errors: number;
  responses: JsonRpcMessage[];
  mismatches: ReplayMismatch[];
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        sorted[key] = canonicalize(v);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function idKey(id: string | number | null | undefined): string {
  return `${typeof id}:${String(id)}`;
}

function deletePath(target: unknown, segments: string[]): unknown {
  if (segments.length === 0 || target === null || typeof target !== "object") {
    return target;
  }
  const [head, ...rest] = segments;
  if (!head || head === "__proto__" || head === "constructor" || head === "prototype") {
    return target;
  }
  if (Array.isArray(target)) {
    return target;
  }
  const record = target as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, head)) {
    return target;
  }
  if (rest.length === 0) {
    const clone: Record<string, unknown> = { ...record };
    delete clone[head];
    return clone;
  }
  const updated = deletePath(record[head], rest);
  if (updated === record[head]) {
    return target;
  }
  return { ...record, [head]: updated };
}

export function stripIgnoredFields(
  value: unknown,
  ignoreFields: string[],
): unknown {
  let current = value;
  for (const path of ignoreFields) {
    const segments = path
      .split(".")
      .map((part) => part.trim())
      .filter(Boolean);
    if (segments.length > 0) {
      current = deletePath(current, segments);
    }
  }
  return current;
}

export function compareReplayResponses(
  recorded: JsonRpcMessage[],
  actual: JsonRpcMessage[],
  ignoreFields: string[] = [],
): ReplayMismatch[] {
  const mismatches: ReplayMismatch[] = [];
  const actualById = new Map<string, JsonRpcMessage[]>();
  for (const msg of actual) {
    const key = idKey(msg.id);
    const list = actualById.get(key) ?? [];
    list.push(msg);
    actualById.set(key, list);
  }

  for (const exp of recorded) {
    const key = idKey(exp.id);
    const queue = actualById.get(key);
    const act = queue?.shift();
    if (!act) {
      mismatches.push({
        id: exp.id ?? null,
        reason: "missing-response",
        expected: exp,
      });
      continue;
    }
    const normExp = stripIgnoredFields(exp, ignoreFields);
    const normAct = stripIgnoredFields(act, ignoreFields);
    if (canonicalStringify(normExp) !== canonicalStringify(normAct)) {
      mismatches.push({
        id: exp.id ?? null,
        reason: "value-mismatch",
        expected: exp,
        actual: act,
      });
    }
  }

  for (const remaining of actualById.values()) {
    for (const act of remaining) {
      mismatches.push({
        id: act.id ?? null,
        reason: "unexpected-response",
        actual: act,
      });
    }
  }

  return mismatches;
}

/**
 * Replays recorded client->server JSON-RPC frames from a .jsonl trace file
 * against a target MCP stdio server command and collects all responses.
 */
export async function replayTraceFile(
  filePath: string,
  command: string,
  args: string[],
  timeoutMs = 5000,
  strict = false,
  ignoreFields: string[] = [],
): Promise<ReplayResult> {
  const content = await readFile(filePath, "utf8");
  const records = parseTraceLines(content);
  const stripped = records.filter((r) => r.payloadStripped === true).length;
  if (stripped > 0) {
    throw new Error(
      `${filePath} has ${stripped} metadata-only record(s) saved with --strip-payloads; `
        + "replay needs the original requests and responses, so nothing was sent.",
    );
  }
  const clientMessages = records
    .filter((r) => r.direction === "client->server")
    .map((r) => r.payload);
  const recordedResponses = records
    .filter((r) => r.direction === "server->client" && (r.kind === "response" || r.kind === "error"))
    .map((r) => r.payload);

  const expectedResponses = clientMessages.filter(
    (m) => m.id !== undefined && m.id !== null,
  ).length;

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });

    const parser = new LineFrameParser();
    const responses: JsonRpcMessage[] = [];
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      const errors = responses.filter((r) => Boolean(r.error)).length;
      const mismatches = strict ? compareReplayResponses(recordedResponses, responses, ignoreFields) : [];
      resolve({
        sent: clientMessages.length,
        received: responses.length,
        errors,
        responses,
        mismatches,
      });
    };

    const timer = setTimeout(finish, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      for (const msg of parser.push(chunk.toString("utf8"))) {
        responses.push(msg);
        if (expectedResponses > 0 && responses.length >= expectedResponses) {
          finish();
        }
      }
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", () => finish());

    for (const msg of clientMessages) {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    }
    child.stdin.end();
  });
}
