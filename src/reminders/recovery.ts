import { t } from "../language.js";
import { rethrowAuthorization, type Config } from "../config.js";
import { readShell, readThread } from "../t3/client.js";
import { runReminder } from "./runs.js";
import { requestReminder } from "./requests.js";
import { parseProjectedRun } from "../t3/runs.js";
import { parseProjectedRequest } from "../t3/requests.js";
import type { Change, ReminderStore } from "../storage/reminders.js";
import { nextRetryDelay } from "../retry.js";

export interface Snapshots {
  list(): Promise<string[]>;
  read(threadId: string): Promise<Change[]>;
}

export function snapshots(config: Config, startedAt: number): Snapshots {
  return {
    async list() {
      const shell = await readShell(config);
      return [...shell.threads, ...shell.archivedThreads].map((t) => t.id);
    },
    async read(threadId) {
      const projection = await readThread(config, threadId);
      const changes: Change[] = [];
      for (const value of projection.runs) {
        const run = parseProjectedRun(threadId, value);
        if (run && run.occurredAt >= startedAt)
          changes.push(runReminder(run, config.resultDelaySeconds));
      }
      for (const value of projection.runtimeRequests) {
        const request = parseProjectedRequest(threadId, value, startedAt);
        if (request?.terminalId)
          changes.push({
            cancel: { threadId, kind: "request", id: request.terminalId },
          });
        else if (request?.pending)
          changes.push(
            requestReminder(request.pending, config.inputDelaySeconds),
          );
      }
      return changes;
    },
  };
}

export function createRecovery(
  source: Snapshots,
  queue: ReminderStore,
  signal: AbortSignal,
  wake: () => void,
) {
  const known = new Set<string>();
  let remaining = new Set<string>();
  let rescan = true;
  let discover = false;
  let retryMs = 0;
  let next = 0;
  let running: Promise<void> | undefined;
  let reportedGap = false;
  let failure: unknown;
  let stopped = false;

  function remember(id: string) {
    if (known.has(id)) return;
    known.add(id);
    if (discover) remaining.add(id);
  }

  async function scan() {
    const startedAt = Date.now();
    try {
      if (rescan) {
        remaining = new Set(known);
        rescan = false;
        discover = true;
      }
      if (discover) {
        try {
          for (const id of await source.list()) remember(id);
          discover = false;
        } catch (error) {
          rethrowAuthorization(error);
        }
      }
      // Retry only missing snapshots, even if the shell itself is still offline.
      const batch = [...remaining];
      let failed = 0;
      for (const id of batch) {
        if (stopped || signal.aborted) return;
        try {
          const changes = await source.read(id);
          if (stopped || signal.aborted) return;
          if (queue.apply(changes)) wake();
          remaining.delete(id);
        } catch (error) {
          rethrowAuthorization(error);
          failed++;
        }
      }
      if (process.env.T3_NOTIFY_DEBUG === "1")
        console.error(
          t(
            `Recovery took ${Date.now() - startedAt} ms. Threads checked: ${batch.length}. Failed: ${failed}. Pending: ${queue.pendingCount}.`,
            `补查耗时 ${Date.now() - startedAt} ms，读取 ${batch.length} 个会话，失败 ${failed} 个，待投递 ${queue.pendingCount} 条。`,
          ),
        );
      // A gap during this scan needs a fresh pass, even if every read succeeded.
      if (rescan) return;
      const complete = !discover && remaining.size === 0;
      if (!complete && !reportedGap)
        console.error(
          t(
            "Some threads could not be checked. Retrying.",
            "部分线程暂时无法补查，将继续重试。",
          ),
        );
      reportedGap = !complete;
      retryMs = complete ? 0 : nextRetryDelay(retryMs);
      next = complete ? Infinity : Date.now() + retryMs;
    } catch (error) {
      // Publish denial before another ready check can send in the same turn.
      failure = error;
    }
  }

  return {
    observe(changes: Change[], gap: boolean) {
      for (const change of changes)
        remember(("add" in change ? change.add : change.cancel).threadId);
      if (gap) {
        rescan = true;
        retryMs = 0;
        next = 0;
      }
    },
    startIfDue() {
      if (running || stopped || signal.aborted || next > Date.now()) return;
      running = scan().finally(() => {
        running = undefined;
        wake();
      });
    },
    nextDue: () => (running ? Infinity : next),
    throwIfFailed() {
      if (failure) throw failure;
    },
    async stop() {
      stopped = true;
      await running;
    },
  };
}
