import { runEvents } from "../t3/events.js";
import type { Config } from "../config.js";
import { readNoticeContext, readResultDetail } from "../t3/client.js";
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

export function runRules(config: Config, showPreview: boolean): Rules {
  return {
    kind: "run",
    events: runEvents,
    decode(_name, occurrence) {
      const run = parseRunEvent(occurrence);
      if (run) return runReminder(run, config.resultDelaySeconds);
    },
    async check(item) {
      const { lastVisitedAt, location } = await readNoticeContext(
        config,
        item.threadId,
      );
      if (lastVisitedAt !== undefined && lastVisitedAt >= item.occurredAt)
        return "cancel";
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
