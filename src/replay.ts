import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { green, red, resolveColorPreference, type ColorPreference } from "./color.js";
import { parseTraceLines } from "./inspect.js";
import { LineFrameParser } from "./parser.js";
import type { JsonRpcMessage } from "./types.js";

export function formatReplayResult(
  result: Pick<ReplayResult, "sent" | "received" | "errors">,
  color?: ColorPreference,
): string {
  const enabled = resolveColorPreference(color, process.stdout.isTTY);
  const text = `Replayed ${result.sent} messages -> ${result.received} responses (${result.errors} errors)`;
  return `${result.errors > 0 ? red(text, enabled) : green(text, enabled)}\n`;
}

export interface ReplayResult {
  sent: number;
  received: number;
  errors: number;
  responses: JsonRpcMessage[];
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
): Promise<ReplayResult> {
  const content = await readFile(filePath, "utf8");
  const records = parseTraceLines(content);
  const clientMessages = records
    .filter((r) => r.direction === "client->server")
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
      resolve({
        sent: clientMessages.length,
        received: responses.length,
        errors,
        responses,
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
