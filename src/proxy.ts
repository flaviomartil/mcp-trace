import { spawn } from "node:child_process";
import { createWriteStream, type WriteStream } from "node:fs";
import {
  bold,
  cyan,
  green,
  red,
  resolveColorPreference,
  type ColorPreference,
} from "./color.js";
import { extractToolName, LineFrameParser } from "./parser.js";
import type { JsonRpcMessage, TraceRecord } from "./types.js";

export interface ProxyOptions {
  command: string;
  args: string[];
  outFile?: string;
  redact?: boolean;
  redactKeys?: string[];
  quiet?: boolean;
  /** Colourise live stderr logs; defaults to NO_COLOR/TTY resolution on stderr. */
  color?: boolean;
  /** Alias for `color`. */
  useColor?: boolean;
  /** Disable colour (the --no-color flag / NO_COLOR). */
  noColor?: boolean;
  /** Force colour even when stderr is not a TTY. */
  forceColor?: boolean;
}

const SENSITIVE_KEYS = new Set([
  "api_key",
  "apikey",
  "x-api-key",
  "token",
  "secret",
  "password",
  "authorization",
]);

function redactWithSet(value: unknown, keys: Set<string>): unknown {
  if (Array.isArray(value)) return value.map((item) => redactWithSet(item, keys));
  if (value === null || typeof value !== "object") return value;

  const redacted: Record<string, unknown> = {};
  for (const [key, nestedValue] of Object.entries(value)) {
    redacted[key] = keys.has(key.toLowerCase())
      ? "[REDACTED]"
      : redactWithSet(nestedValue, keys);
  }
  return redacted;
}

export function redactPayload(value: unknown, extraKeys?: Iterable<string>): unknown {
  if (!extraKeys) return redactWithSet(value, SENSITIVE_KEYS);
  const combined = new Set(SENSITIVE_KEYS);
  for (const k of extraKeys) {
    const trimmed = k.trim().toLowerCase();
    if (trimmed) combined.add(trimmed);
  }
  return redactWithSet(value, combined);
}

interface PendingRequest {
  method: string;
  toolName?: string;
  startedAt: number;
}

export function formatStderrLine(rec: TraceRecord, color?: ColorPreference): string {
  const enabled = resolveColorPreference(color, process.stderr.isTTY);
  const rawArrow = rec.direction === "client->server" ? "->" : "<-";
  const arrow = rec.direction === "client->server" ? cyan(rawArrow, enabled) : green(rawArrow, enabled);
  const label = rec.toolName ? `${rec.method}(${rec.toolName})` : (rec.method ?? "response");
  const idPart = rec.id !== undefined && rec.id !== null ? ` #${rec.id}` : "";
  const durPart = rec.durationMs !== undefined ? ` (${rec.durationMs.toFixed(1)}ms)` : "";
  const errPart = rec.errorMessage ? red(` ERROR[${rec.errorCode}]: ${rec.errorMessage}`, enabled) : "";
  return `${bold("[mcp-trace]", enabled)} ${arrow} ${rec.kind}${idPart} ${label}${durPart}${errPart}\n`;
}

function resolveProxyColor(options: ProxyOptions): boolean {
  const preference: ColorPreference | undefined = options.noColor
    ? { noColor: true }
    : options.color !== undefined
      ? options.color
      : options.useColor !== undefined
        ? options.useColor
        : options.forceColor
          ? { forceColor: true }
          : undefined;
  return resolveColorPreference(preference, process.stderr.isTTY);
}

export function runProxy(options: ProxyOptions): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(options.command, options.args, {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });

    const outStream: WriteStream | null = options.outFile
      ? createWriteStream(options.outFile, { flags: "a", encoding: "utf8" })
      : null;

    const pending = new Map<string, PendingRequest>();
    const inParser = new LineFrameParser();
    const outParser = new LineFrameParser();

    const shouldRedact = Boolean(options.redact || (options.redactKeys && options.redactKeys.length > 0));
    const useColor = resolveProxyColor(options);
    const record = (rec: TraceRecord): void => {
      if (outStream) {
        const recorded = shouldRedact
          ? { ...rec, payload: redactPayload(rec.payload, options.redactKeys) }
          : rec;
        outStream.write(`${JSON.stringify(recorded)}\n`);
      }
      if (!options.quiet) process.stderr.write(formatStderrLine(rec, useColor));
    };

    const handleClientMessage = (msg: JsonRpcMessage): void => {
      const hasId = msg.id !== undefined && msg.id !== null;
      const toolName = extractToolName(msg);
      if (hasId && msg.method) {
        pending.set(String(msg.id), {
          method: msg.method,
          toolName,
          startedAt: performance.now(),
        });
      }
      record({
        ts: new Date().toISOString(),
        direction: "client->server",
        kind: hasId ? "request" : "notification",
        id: msg.id,
        method: msg.method,
        toolName,
        payload: msg,
      });
    };

    const handleServerMessage = (msg: JsonRpcMessage): void => {
      const hasId = msg.id !== undefined && msg.id !== null;
      const tracked = hasId ? pending.get(String(msg.id)) : undefined;
      if (tracked && hasId) pending.delete(String(msg.id));

      const durationMs = tracked ? performance.now() - tracked.startedAt : undefined;
      const isError = Boolean(msg.error);

      record({
        ts: new Date().toISOString(),
        direction: "server->client",
        kind: isError ? "error" : hasId ? "response" : "notification",
        id: msg.id,
        method: tracked?.method ?? msg.method,
        toolName: tracked?.toolName,
        durationMs,
        errorCode: msg.error?.code,
        errorMessage: msg.error?.message,
        payload: msg,
      });
    };

    process.stdin.on("data", (chunk: Buffer) => {
      child.stdin.write(chunk);
      for (const msg of inParser.push(chunk.toString("utf8"))) {
        handleClientMessage(msg);
      }
    });

    process.stdin.on("end", () => {
      child.stdin.end();
    });

    child.stdout.on("data", (chunk: Buffer) => {
      process.stdout.write(chunk);
      for (const msg of outParser.push(chunk.toString("utf8"))) {
        handleServerMessage(msg);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
    });

    child.on("error", (err) => {
      outStream?.end();
      reject(err);
    });

    child.on("close", (code) => {
      outStream?.end();
      resolve(code ?? 0);
    });
  });
}
