import { runEvents } from "../t3/events.js";
import type { Config } from "../config.js";
import {
  readNoticeContext,
  readResultDetail,
  type ShellThread,
} from "../t3/client.js";
import { parseRunEvent, type SettledRun } from "../t3/runs.js";
import type { Change } from "../storage/reminders.js";
import type { Rules } from "./worker.js";

export function runReminder(run: SettledRun, delaySeconds: number): Change {
  return {
    add: {
      kind: "run",
      threadId: run.threadId,
      id: run.runId,
      occurredAt: run.occurredAt,
      dueAt: run.occurredAt + delaySeconds * 1000,
      category: "result",
    },
  };
}

export function checkBackgroundWork(
  thread: ShellThread | undefined,
  runId: string,
  occurredAt: number,
) {
  // A background update can start a new run without a new user prompt.
  // The full thread snapshot alone lacks the shell's pending task state.
  if (!thread) return "wait";
  if (
    thread.latestUserAuthoredMessageAt != null &&
    thread.latestUserAuthoredMessageAt > occurredAt
  )
    return;
  if (
    thread.latestRunBackgroundWake &&
    thread.latestRunId &&
    thread.latestRunId !== runId &&
    thread.latestRunRequestedAt != null &&
    thread.latestRunRequestedAt >= occurredAt
  )
    return "cancel";
  if (
    thread.activeRunId ||
    thread.pendingBackgroundTasks?.some((task) => task.kind !== "monitor")
  )
    return "wait";
}

export function runRules(config: Config, showPreview: boolean): Rules {
  return {
    kind: "run",
    events: runEvents,
    decode(_name, occurrence) {
      const run = parseRunEvent(occurrence);
      if (run) return runReminder(run, config.resultDelaySeconds);
    },
    async check(item) {
      const { thread, lastVisitedAt, location } = await readNoticeContext(
        config,
        item.threadId,
      );
      if (lastVisitedAt !== undefined && lastVisitedAt >= item.occurredAt)
        return "cancel";
      const decision = checkBackgroundWork(thread, item.id, item.occurredAt);
      if (decision) return decision;
      const detail =
        showPreview || lastVisitedAt === undefined
          ? await readResultDetail(
              config,
              item.threadId,
              showPreview ? item.id : undefined,
            )
          : undefined;
      const visited = detail?.lastVisitedAt ?? lastVisitedAt;
      if (visited === undefined) return "wait";
      if (visited >= item.occurredAt) return "cancel";
      return {
        ...location,
        session: location.session ?? detail?.session,
        preview: detail?.preview,
        category: item.category,
        occurredAt: item.occurredAt,
      };
    },
  };
}
