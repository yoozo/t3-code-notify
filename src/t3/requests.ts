import { z } from "zod";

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

const fullThread = z.object({
  projection: z.object({
    thread: z.object({ id: z.string() }),
    runtimeRequests: z.array(z.object({ id: z.string(), status: z.unknown() })),
  }),
});

export async function recheckRequest(
  readFullThread: (threadId: string) => Promise<unknown>,
  threadId: string,
  requestId: string,
): Promise<"pending" | "terminal" | "unknown"> {
  let snapshot: unknown;
  try {
    snapshot = await readFullThread(threadId);
  } catch {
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
  if (status === "pending") return "pending";
  return isTerminalRequestStatus(status) ? "terminal" : "unknown";
}
