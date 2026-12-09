import { z } from "zod";
import { rethrowAuthorization, type Config } from "../config.js";
import { readShell, readThread } from "./client.js";

const time = z.iso.datetime({ offset: true });
const event = z.object({
  data: z.object({
    type: z.literal("thread.run_settled"),
    threadId: z.string().min(1),
    runId: z.string().min(1),
    occurredAt: time,
  }),
});
const projectedRun = z.object({
  id: z.string().min(1),
  startedAt: time,
  completedAt: time,
  status: z.enum(["completed", "failed", "interrupted", "cancelled"]),
});
export type SettledRun = {
  threadId: string;
  runId: string;
  occurredAt: number;
};

export function parseRunEvent(value: unknown): SettledRun | undefined {
  const parsed = event.safeParse(value);
  if (!parsed.success) return;
  const { threadId, runId, occurredAt } = parsed.data.data;
  return { threadId, runId, occurredAt: Date.parse(occurredAt) };
}

export function parseProjectedRun(
  threadId: string,
  value: unknown,
): SettledRun | undefined {
  const parsed = projectedRun.safeParse(value);
  if (!parsed.success) return;
  return {
    threadId,
    runId: parsed.data.id,
    occurredAt: Date.parse(parsed.data.completedAt),
  };
}

export async function readLastVisitedAt(config: Config, threadId: string) {
  const shell = await readShell(config).catch(rethrowAuthorization);
  const summary =
    shell?.threads.find((t) => t.id === threadId) ??
    shell?.archivedThreads.find((t) => t.id === threadId);
  const visited = time.safeParse(summary?.lastVisitedAt);
  if (visited.success) return Date.parse(visited.data);
  const detail = await readThread(config, threadId);
  const fallback = time.safeParse(detail.thread.lastVisitedAt);
  return fallback.success ? Date.parse(fallback.data) : undefined;
}
