import { z } from "zod";
import { rethrowAuthorization } from "../config.js";

const needsInput = z.object({
  type: z.literal("thread.needs_input"),
  threadId: z.string().min(1),
  requestId: z.string().min(1),
  kind: z.enum(["approval", "user_input"]),
  occurredAt: z.iso.datetime({ offset: true }),
});
const terminal = z.enum(["resolved", "expired", "cancelled"]);
export function isTerminalRequestStatus(status: unknown) {
  return terminal.safeParse(status).success;
}
const inputResolved = needsInput.extend({
  type: z.literal("thread.input_resolved"),
  resolution: terminal,
});
const occurrence = z.object({
  data: z.discriminatedUnion("type", [needsInput, inputResolved]),
});

export function parseRequestEvent(value: unknown) {
  const parsed = occurrence.safeParse(value);
  return parsed.success ? parsed.data.data : undefined;
}

const projectedRequest = z.object({
  id: z.string().min(1),
  status: z.string(),
  kind: z.string().optional(),
  createdAt: z.iso.datetime({ offset: true }).optional(),
});
export function parseProjectedRequest(
  threadId: string,
  value: unknown,
  startedAt = 0,
) {
  const parsed = projectedRequest.safeParse(value);
  if (!parsed.success) return;
  const { id, status, kind, createdAt } = parsed.data;
  // Pre-start requests cannot enter this process’s queue, even on replay.
  if (createdAt && Date.parse(createdAt) < startedAt) return;
  if (isTerminalRequestStatus(status)) return { terminalId: id };
  const category: "approval" | "user_input" | undefined =
    kind === "user_input" || kind === "mcp-elicitation"
      ? "user_input"
      : ["command", "file-read", "file-change", "permission"].includes(
            kind ?? "",
          )
        ? "approval"
        : undefined;
  if (status === "pending" && createdAt && category)
    return {
      pending: {
        threadId,
        requestId: id,
        occurredAt: createdAt,
        kind: category,
      } as const,
    };
}

const fullThread = z.object({
  projection: z.object({
    thread: z.object({ id: z.string() }),
    runtimeRequests: z.array(
      z.object({
        id: z.string(),
        status: z.unknown(),
        kind: z.unknown().optional(),
      }),
    ),
  }),
});

export async function recheckRequest(
  readFullThread: (threadId: string) => Promise<unknown>,
  threadId: string,
  requestId: string,
): Promise<"pending" | "pending-question" | "terminal" | "unknown"> {
  let snapshot: unknown;
  try {
    snapshot = await readFullThread(threadId);
  } catch (error) {
    rethrowAuthorization(error);
    return "unknown";
  }
  const parsed = fullThread.safeParse(snapshot);
  if (!parsed.success || parsed.data.projection.thread.id !== threadId)
    return "unknown";
  const matches = parsed.data.projection.runtimeRequests.filter(
    (row) => row.id === requestId,
  );
  if (matches.length !== 1) return "unknown";
  const status = matches[0].status;
  if (status === "pending")
    return matches[0].kind === "user_input" ? "pending-question" : "pending";
  return isTerminalRequestStatus(status) ? "terminal" : "unknown";
}
