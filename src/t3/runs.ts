import { z } from "zod";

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
