import type { Delivery, Notice } from "../channels/channel.js";
import { nextRetryDelay } from "../retry.js";

type ItemId = { threadId: string; kind: "run" | "request"; id: string };
export type Reminder = ItemId & {
  occurredAt: number;
  dueAt: number;
  category: Notice["category"];
};
type QueuedReminder = Reminder & { channel: string };
type Pending = { item: QueuedReminder; next: number; retryMs: number };
export type Change = { add: Reminder } | { cancel: ItemId };

function key(item: ItemId & { channel: string }) {
  return JSON.stringify([item.threadId, item.kind, item.id, item.channel]);
}

export class ReminderStore {
  private cursors = new Map<string, string | null>();
  private pending = new Map<string, Pending>();
  private closed = new Set<string>();
  private limits = new Map<string, number>();
  constructor(
    private channels: readonly string[],
    private startedAt = Date.now(),
    private onResolved?: (threadId: string, requestId: string) => void,
  ) {}
  cursor(name: string) {
    return this.cursors.get(name) ?? null;
  }
  get pendingCount() {
    return this.pending.size;
  }
  apply(changes: Change[]) {
    let added = false;
    for (const change of changes) {
      if ("add" in change && change.add.occurredAt < this.startedAt) continue;
      if ("cancel" in change && change.cancel.kind === "request")
        this.onResolved?.(change.cancel.threadId, change.cancel.id);
      for (const channel of this.channels) {
        if (this.limits.get(channel) === Infinity) continue;
        if ("cancel" in change) {
          this.finish({ ...change.cancel, channel });
          continue;
        }
        const item = { ...change.add, channel };
        const k = key(item);
        if (!this.closed.has(k) && !this.pending.has(k)) {
          this.pending.set(k, { item, next: item.dueAt, retryMs: 0 });
          added = true;
        }
      }
    }
    return added;
  }
  applyPage(
    name: string,
    previous: string | null,
    cursor: string | null,
    changes: Change[],
  ) {
    if (this.cursor(name) !== previous) return false;
    this.apply(changes);
    this.cursors.set(name, cursor);
    return true;
  }
  wakeOverdue() {
    for (const entry of this.pending.values()) {
      entry.next = entry.item.dueAt;
      entry.retryMs = 0;
    }
  }
  private readyAt(entry: Pending) {
    return Math.max(entry.next, this.limits.get(entry.item.channel) ?? 0);
  }
  due(now: number) {
    const due: QueuedReminder[] = [];
    for (const entry of this.pending.values())
      if (this.readyAt(entry) <= now) due.push(entry.item);
    return due;
  }
  nextDue() {
    let next = Infinity;
    for (const e of this.pending.values())
      next = Math.min(next, this.readyAt(e));
    return next;
  }
  canSend(item: QueuedReminder, now: number) {
    const entry = this.pending.get(key(item));
    return !!entry && this.readyAt(entry) <= now;
  }
  settle(
    item: QueuedReminder,
    result: Delivery | "wait" | "cancel",
    now: number,
  ) {
    if (typeof result === "object") {
      this.limits.set(item.channel, result.retryAt);
    } else if (result === "rejected") {
      // This channel can only resume in a fresh process with a new queue.
      this.limits.set(item.channel, Infinity);
      for (const [id, entry] of this.pending)
        if (entry.item.channel === item.channel) this.pending.delete(id);
    } else if (result === "wait" || result === "unavailable") {
      const entry = this.pending.get(key(item));
      if (entry) {
        entry.retryMs = nextRetryDelay(entry.retryMs);
        entry.next = now + entry.retryMs;
      }
    } else {
      this.finish(item);
    }
  }
  private finish(item: ItemId & { channel: string }) {
    const k = key(item);
    this.pending.delete(k);
    this.closed.add(k);
  }
}
