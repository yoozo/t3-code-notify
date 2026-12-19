import type { Change, Reminder, ReminderStore } from "../storage/reminders.js";
import { setTimeout as sleep } from "node:timers/promises";
import type { Delivery, Notice } from "../channels/channel.js";
import type { poll } from "../t3/client.js";
import { rethrowAuthorization } from "../config.js";
import { createRecovery, type Snapshots } from "./recovery.js";
import { t } from "../language.js";

export type Decision = Notice | "cancel" | "wait";
export interface Rules {
  events: readonly string[];
  decode(name: string, occurrence: unknown): Change | undefined;
  check(item: Reminder): Promise<Decision>;
  kind: Reminder["kind"];
}

export async function work(options: {
  rules: Rules[];
  queue: ReminderStore;
  snapshots: Snapshots;
  poll: (name: string, cursor: string | null) => ReturnType<typeof poll>;
  send: (channel: string, notice: Notice) => Promise<Delivery>;
  signal: AbortSignal;
}) {
  const { rules, queue, signal } = options;
  const streams = rules.flatMap((rule) =>
    rule.events.map((name) => ({
      name,
      rule,
      next: 0,
      ready: queue.cursor(name) !== null,
      offline: false,
    })),
  );
  const retryMs = 1000;
  let alarm: AbortController | undefined;
  const recovery = createRecovery(options.snapshots, queue, signal, () =>
    alarm?.abort(),
  );
  queue.wakeOverdue();
  try {
    while (!signal.aborted) {
      recovery.throwIfFailed();
      for (const stream of streams) {
        if (signal.aborted || stream.next > Date.now()) continue;
        try {
          const previous = queue.cursor(stream.name);
          const page = await options.poll(stream.name, previous);
          const changes: Change[] = [];
          let rescan = page.truncated || stream.offline;
          for (const occurrence of page.events) {
            const change = stream.rule.decode(stream.name, occurrence);
            if (change) changes.push(change);
            else rescan = true;
          }
          if (!queue.applyPage(stream.name, previous, page.cursor, changes))
            continue;
          recovery.observe(changes, rescan);
          if (stream.offline) queue.wakeOverdue();
          stream.ready = true;
          stream.offline = false;
          stream.next =
            Date.now() + (page.hasMore ? 0 : Math.max(1, page.nextPollMs));
        } catch (error) {
          rethrowAuthorization(error);
          stream.offline = true;
          stream.next = Date.now() + retryMs;
        }
      }
      recovery.throwIfFailed();
      const ready = streams.every((s) => s.ready);
      if (ready) recovery.startIfDue();
      for (const item of queue.due(Date.now())) {
        if (signal.aborted) break;
        // An earlier delivery in the same batch may have paused the channel.
        if (!queue.canSend(item, Date.now())) continue;
        const rule = rules.find((r) => r.kind === item.kind);
        const decision = await rule?.check(item).catch((error: unknown) => {
          rethrowAuthorization(error);
          return "wait" as const;
        });
        // Recovery runs concurrently with checks and deliveries.
        recovery.throwIfFailed();
        if (signal.aborted) break;
        if (typeof decision !== "object") {
          queue.settle(item, decision ?? "wait", Date.now());
          continue;
        }
        if (!queue.canSend(item, Date.now())) continue;
        const result = await options
          .send(item.channel, decision)
          .catch((error: unknown) => {
            rethrowAuthorization(error);
            return "unknown" as const;
          });
        recovery.throwIfFailed();
        queue.settle(item, result, Date.now());
        if (result === "rejected")
          console.error(
            t(
              `Channel ${item.channel} rejected delivery. Fix the channel and restart the reminder process.`,
              `渠道 ${item.channel} 已拒收，修复后请重启 run。`,
            ),
          );
        else if (result === "invalid-message")
          console.error(
            t(
              `Channel ${item.channel} rejected this message format. Skipping this reminder.`,
              `渠道 ${item.channel} 拒收消息格式，已跳过本条提醒。`,
            ),
          );
      }
      const wake = Math.min(
        queue.nextDue(),
        ready ? recovery.nextDue() : Infinity,
        ...streams.map((s) => s.next),
      );
      alarm = new AbortController();
      try {
        await sleep(
          Math.min(60000, Math.max(1, wake - Date.now())),
          undefined,
          { signal: AbortSignal.any([signal, alarm.signal]) },
        );
      } catch (err) {
        if (!signal.aborted && !alarm.signal.aborted) throw err;
      } finally {
        alarm = undefined;
      }
    }
  } finally {
    await recovery.stop();
  }
}
