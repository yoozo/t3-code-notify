import { setTimeout as sleep } from "node:timers/promises";
import type { Delivery } from "../channels/slack.js";
import type { poll } from "../t3/client.js";

export type ItemId = { threadId: string; kind: "run" | "request"; id: string };
export type Reminder = ItemId & {
	occurredAt: number;
	dueAt: number;
	label: string;
};
export type Change = { add: Reminder } | { cancel: ItemId };
export type Decision = "send" | "cancel" | "wait";
export interface Rules {
	events: readonly string[];
	decode(name: string, occurrence: unknown): Change[];
	check(item: Reminder): Promise<Decision>;
	kind: ItemId["kind"];
}

export interface Queue {
	cursor(name: string): string | null;
	applyPage(
		name: string,
		cursor: string | null,
		changes: Change[],
		truncated: boolean,
	): void;
	due(now: number): Reminder[];
	nextDue(): number;
	defer(item: Reminder, until: number): void;
	finish(item: Reminder, reason: "cancel" | "confirmed" | "unknown"): void;
}
const key = (id: ItemId) => JSON.stringify([id.threadId, id.kind, id.id]);
export class MemoryQueue implements Queue {
	private cursors = new Map<string, string | null>();
	private pending = new Map<string, { item: Reminder; next: number }>();
	private finished = new Set<string>();
	cursor(name: string) {
		return this.cursors.get(name) ?? null;
	}
	applyPage(name: string, cursor: string | null, changes: Change[]) {
		for (const change of changes) {
			if ("cancel" in change) this.finish(change.cancel);
			else {
				const item = change.add;
				const k = key(item);
				if (!this.finished.has(k) && !this.pending.has(k))
					this.pending.set(k, { item, next: item.dueAt });
			}
		}
		this.cursors.set(name, cursor);
	}
	due(now: number) {
		return Array.from(this.pending.values())
			.filter((row) => row.next <= now)
			.map((row) => row.item);
	}
	nextDue() {
		let next = Infinity;
		for (const row of this.pending.values()) next = Math.min(next, row.next);
		return next;
	}
	defer(item: Reminder, until: number) {
		const row = this.pending.get(key(item));
		if (row) row.next = until;
	}
	finish(item: ItemId) {
		this.pending.delete(key(item));
		this.finished.add(key(item));
	}
}

export async function work(options: {
	rules: Rules[];
	queue: Queue;
	poll: (name: string, cursor: string | null) => ReturnType<typeof poll>;
	send: (item: Reminder) => Promise<Delivery>;
	signal: AbortSignal;
}) {
	const { rules, queue, signal } = options;
	const streams = rules.flatMap((rule) =>
		rule.events.map((name) => ({ name, rule, next: 0 })),
	);
	const retryMs = 1000;
	while (!signal.aborted) {
		for (const stream of streams) {
			if (signal.aborted || stream.next > Date.now()) continue;
			try {
				const page = await options.poll(stream.name, queue.cursor(stream.name));
				const changes = page.events.flatMap((e) =>
					stream.rule.decode(stream.name, e),
				);
				queue.applyPage(stream.name, page.cursor, changes, page.truncated);
				stream.next =
					Date.now() + (page.hasMore ? 0 : Math.max(1, page.nextPollMs));
			} catch {
				stream.next = Date.now() + retryMs;
			}
		}
		for (const item of queue.due(Date.now())) {
			if (signal.aborted) break;
			const rule = rules.find((r) => r.kind === item.kind);
			const decision = await rule?.check(item).catch(() => "wait");
			if (signal.aborted) break;
			if (decision === "cancel") queue.finish(item, "cancel");
			else if (decision === "send") {
				const result = await options.send(item).catch(() => "unknown" as const);
				if (result !== "rejected") queue.finish(item, result);
				else queue.defer(item, Date.now() + retryMs);
			} else queue.defer(item, Date.now() + retryMs);
		}
		const wake = Math.min(queue.nextDue(), ...streams.map((s) => s.next));
		await sleep(Math.min(60000, Math.max(1, wake - Date.now())), undefined, {
			signal,
		}).catch((err) => {
			if (!signal.aborted) throw err;
		});
	}
}
