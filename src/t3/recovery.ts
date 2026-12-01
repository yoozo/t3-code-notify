import { z } from "zod";
import type { Config } from "../config.js";
import { readShell, readThread } from "./client.js";
import { runReminder } from "../reminders/runs.js";
import { requestReminder } from "../reminders/requests.js";
import { parseProjectedRun } from "./runs.js";
import { isTerminalRequestStatus } from "./requests.js";
import type { Change } from "../reminders/worker.js";
import type { ReminderStore } from "../storage/reminders.js";

const time = z.iso.datetime({ offset: true });
const request = z.object({
  id: z.string().min(1),
  status: z.string(),
  kind: z.string().optional(),
  createdAt: time.optional(),
});
function requestKind(kind?: string) {
  if (kind === "user_input" || kind === "mcp-elicitation") return "user_input";
  if (
    ["command", "file-read", "file-change", "permission"].includes(kind ?? "")
  )
    return "approval";
}

export function recovery(config: Config, store: ReminderStore) {
  return async (signal: AbortSignal, wake: () => void) => {
    const { generation, discover } = store.scanState();
    let complete = true;
    if (discover) {
      try {
        const shell = await readShell(config);
        store.recordDiscovery(
          generation,
          [...shell.threads, ...shell.archivedThreads].map((t) => t.id),
        );
      } catch {
        complete = false;
      }
    }
    for (const threadId of store.outstanding(generation)) {
      if (signal.aborted) break;
      try {
        const projection = await readThread(config, threadId);
        const changes: Change[] = [];
        for (const value of projection.runs) {
          const run = parseProjectedRun(threadId, value);
          if (run) changes.push(runReminder(run, config.resultDelaySeconds));
        }
        for (const value of projection.runtimeRequests) {
          const row = request.safeParse(value);
          if (!row.success) continue;
          const { id, status, createdAt } = row.data;
          if (isTerminalRequestStatus(status)) {
            changes.push({ cancel: { threadId, kind: "request", id } });
            continue;
          }
          const kind = requestKind(row.data.kind);
          if (status === "pending" && createdAt && kind)
            changes.push(
              requestReminder(
                { threadId, requestId: id, occurredAt: createdAt, kind },
                config.inputDelaySeconds,
              ),
            );
        }
        store.recordSnapshot(generation, threadId, changes);
        wake();
      } catch {
        complete = false;
      }
    }
    return complete;
  };
}
