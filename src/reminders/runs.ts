import { runEvents } from "../t3/events.js";
import type { Config } from "../config.js";
import {
  parseRunEvent,
  readLastVisitedAt,
  type SettledRun,
} from "../t3/runs.js";
import type { Change, Rules } from "./worker.js";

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

export function runRules(config: Config): Rules {
  return {
    kind: "run",
    events: runEvents,
    decode(_name, occurrence) {
      const run = parseRunEvent(occurrence);
      if (run) return runReminder(run, config.resultDelaySeconds);
    },
    async check(item) {
      const visited = await readLastVisitedAt(config, item.threadId);
      if (visited === undefined) return "wait";
      return visited >= item.occurredAt ? "cancel" : "send";
    },
  };
}
