import { rethrowAuthorization, type Config } from "../config.js";
import { readShell, readThread } from "../t3/client.js";
import { runReminder } from "./runs.js";
import { requestReminder } from "./requests.js";
import { parseProjectedRun } from "../t3/runs.js";
import { parseProjectedRequest } from "../t3/requests.js";
import type { Change } from "./worker.js";
import type { ReminderStore } from "../storage/reminders.js";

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
      } catch (error) {
        rethrowAuthorization(error);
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
          const request = parseProjectedRequest(threadId, value);
          if (request?.terminalId)
            changes.push({
              cancel: { threadId, kind: "request", id: request.terminalId },
            });
          else if (request?.pending)
            changes.push(
              requestReminder(request.pending, config.inputDelaySeconds),
            );
        }
        store.recordSnapshot(generation, threadId, changes);
        wake();
      } catch (error) {
        rethrowAuthorization(error);
        complete = false;
      }
    }
    return complete;
  };
}
