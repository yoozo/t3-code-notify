import { pipeline } from "node:stream/promises";
import { z } from "zod";
import Assembler from "stream-json/assembler.js";
import ignore from "stream-json/filters/ignore.js";
import type { Token } from "stream-json/parser.js";
import { CliError } from "../config.js";
import { t } from "../language.js";

export const maxResponseBytes = 32 * 1024 * 1024;
export function tooLarge() {
  return new CliError(
    t(
      "The snapshot is too large to verify.",
      "快照超过检查大小上限，暂无法验证。",
    ),
  );
}

async function* bounded(body: ReadableStream<Uint8Array>) {
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    if (bytes > maxResponseBytes) throw tooLarge();
    // Limit the number of tokens the parser can emit in a single batch.
    for (let offset = 0; offset < chunk.length; offset += 65536)
      yield chunk.subarray(offset, offset + 65536);
  }
}

const assistantReply = z.object({
  role: z.literal("assistant"),
  streaming: z.literal(false),
  threadId: z.string(),
  runId: z.string(),
  text: z.string().trim().min(1),
  createdAt: z.iso.datetime({ offset: true }),
  notification: z.undefined().optional(),
  workflowScript: z.literal(false).optional(),
});
const runFields = new Set(["id", "startedAt", "completedAt", "status"]);
const requestFields = new Set(["id", "kind", "createdAt", "status"]);
const messageFields = new Set(Object.keys(assistantReply.shape));

export async function parseSnapshot(
  body: ReadableStream<Uint8Array>,
  threadId: string,
  runId?: string,
) {
  let latest: z.infer<typeof assistantReply> | undefined;
  const result = new Assembler();
  const fields = new Set(["thread", "runs", "runtimeRequests"]);
  if (runId) fields.add("messages");
  const parser = ignore.withParserAsStream({
    streamKeys: false,
    streamNumbers: false,
    packStrings: false,
    filter(path) {
      if (path.length === 1) return path[0] !== "projection";
      if (path.length === 2) return !fields.has(String(path[1]));
      if (path.length === 4 && typeof path[3] === "string") {
        if (path[1] === "runs") return !runFields.has(path[3]);
        if (path[1] === "runtimeRequests") return !requestFields.has(path[3]);
        if (path[1] === "messages") return !messageFields.has(path[3]);
      }
      return false;
    },
  });
  // Assemble strings only after filtering so skipped bodies never accumulate.
  let text = "";
  parser.on("data", (token: Token) => {
    if (token.name === "stringChunk") text += token.value;
    else if (token.name === "endString") {
      result.stringValue(text);
      text = "";
    } else {
      result.consume(token);
      // Keep only the latest completed reply from the requested run.
      if (
        runId &&
        token.name === "endObject" &&
        result.depth === 3 &&
        result.path[1] === "messages" &&
        Array.isArray(result.current)
      ) {
        const message = assistantReply.safeParse(result.current.pop()).data;
        if (
          message?.threadId === threadId &&
          message.runId === runId &&
          (!latest ||
            Date.parse(message.createdAt) >= Date.parse(latest.createdAt))
        )
          latest = message;
      }
    }
  });
  await pipeline(bounded(body), parser);
  return { snapshot: result.current, preview: latest?.text };
}
