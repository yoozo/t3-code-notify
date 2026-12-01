import type { Change, ItemId, QueuedReminder } from "../reminders/worker.js";

function key(item: ItemId & { channel: string }) {
  return JSON.stringify([item.threadId, item.kind, item.id, item.channel]);
}

export class ReminderStore {
  private cursors = new Map<string, string | null>();
  private threads = new Map<string, number>();
  private generation = 0;
  private discovered = -1;
  private pending = new Map<string, { item: QueuedReminder; next: number }>();
  private closed = new Set<string>();
  private limits = new Map<string, number>();
  constructor(
    private channels: readonly string[],
    private startedAt = Date.now(),
  ) {}
  cursor(name: string) {
    return this.cursors.get(name) ?? null;
  }
  private apply(changes: Change[]) {
    for (const change of changes) {
      const id = "cancel" in change ? change.cancel : change.add;
      if (!this.threads.has(id.threadId)) this.threads.set(id.threadId, -1);
      for (const channel of this.channels) {
        if ("cancel" in change) {
          this.finish({ ...id, channel });
          continue;
        }
        const item = { ...change.add, channel };
        const k = key(item);
        if (
          item.occurredAt >= this.startedAt &&
          !this.closed.has(k) &&
          !this.pending.has(k)
        )
          this.pending.set(k, { item, next: item.dueAt });
      }
    }
  }
  applyPage(
    name: string,
    previous: string | null,
    cursor: string | null,
    changes: Change[],
    rescan: boolean,
  ) {
    if (this.cursor(name) !== previous) return false;
    this.apply(changes);
    this.cursors.set(name, cursor);
    if (rescan) this.requestScan();
    return true;
  }
  requestScan() {
    this.generation++;
  }
  scanState() {
    return {
      generation: this.generation,
      discover: this.discovered !== this.generation,
    };
  }
  recordDiscovery(generation: number, ids: string[]) {
    for (const id of ids) if (!this.threads.has(id)) this.threads.set(id, -1);
    this.discovered = generation;
  }
  outstanding(generation: number) {
    return [...this.threads]
      .filter(([, scan]) => scan < generation)
      .map(([id]) => id);
  }
  recordSnapshot(generation: number, id: string, changes: Change[]) {
    this.apply(changes);
    this.threads.set(id, generation);
  }
  wakeOverdue() {
    for (const entry of this.pending.values()) entry.next = entry.item.dueAt;
  }
  private readyAt(entry: { item: QueuedReminder; next: number }) {
    return Math.max(entry.next, this.limits.get(entry.item.channel) ?? 0);
  }
  due(now: number) {
    return [...this.pending.values()]
      .filter((e) => this.readyAt(e) <= now)
      .map((e) => e.item);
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
  pause(channel: string, until: number) {
    this.limits.set(channel, until);
  }
  defer(item: QueuedReminder, until: number) {
    const entry = this.pending.get(key(item));
    if (entry) entry.next = until;
  }
  finish(item: ItemId & { channel: string }) {
    const k = key(item);
    this.pending.delete(k);
    this.closed.add(k);
  }
}
