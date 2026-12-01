import { randomUUID } from "node:crypto";
import type { ReminderStore } from "../storage/reminders.js";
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
	decode(name: string, occurrence: unknown): Change | undefined;
	check(item: Reminder): Promise<Decision>;
	kind: ItemId["kind"];
}

export async function work(options: {
	rules: Rules[];
	queue: ReminderStore;
	recover: (signal: AbortSignal, wake: () => void) => Promise<boolean>;
	poll: (name: string, cursor: string | null) => ReturnType<typeof poll>;
	send: (item: Reminder) => Promise<Delivery>;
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
	let scan: Promise<void> | undefined;
	let alarm: AbortController | undefined;
	const wakeScheduler = () => alarm?.abort();
	let reportedGap = false;
	let nextScan = 0;
	let scannedGeneration = -1;
	queue.requestScan();
	queue.wakeOverdue();
	try {
		while (!signal.aborted) {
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
					if (
						!queue.applyPage(
							stream.name,
							previous,
							page.cursor,
							changes,
							rescan,
						)
					)
						continue;
					if (stream.offline) queue.wakeOverdue();
					stream.ready = true;
					stream.offline = false;
					stream.next =
						Date.now() + (page.hasMore ? 0 : Math.max(1, page.nextPollMs));
				} catch {
					stream.offline = true;
					stream.next = Date.now() + retryMs;
				}
			}
			const generation = queue.scanState().generation;
			if (
				!scan &&
				scannedGeneration !== generation &&
				nextScan <= Date.now() &&
				streams.every((s) => s.ready)
			) {
				scan = options
					.recover(signal, wakeScheduler)
					.then((complete) => {
						if (complete) scannedGeneration = generation;
						else if (!reportedGap && !signal.aborted)
							console.error("部分线程暂时无法补查，将继续重试。");
						reportedGap = !complete;
						nextScan = complete ? 0 : Date.now() + retryMs;
					})
					.finally(() => {
						scan = undefined;
						wakeScheduler();
					});
			}
			for (const item of queue.due(Date.now())) {
				if (signal.aborted) break;
				const rule = rules.find((r) => r.kind === item.kind);
				const decision = await rule?.check(item).catch(() => "wait");
				if (signal.aborted) break;
				if (decision === "cancel") queue.finish(item, "cancel");
				else if (decision === "send") {
					const attempt = randomUUID();
					if (!queue.reserveAttempt(item, attempt, Date.now())) continue;
					const result = await options
						.send(item)
						.catch(() => "unknown" as const);
					if (typeof result === "object")
						queue.completeAttempt(
							item,
							attempt,
							"pending",
							result.retryAt,
							"limited",
						);
					else if (result === "rejected") {
						queue.completeAttempt(
							item,
							attempt,
							"pending",
							Date.now(),
							"rejected",
						);
						console.error(
							"Slack 已明确拒收，提醒已暂停。请修复后运行 configure 并重启 run。",
						);
					} else if (result === "unavailable")
						queue.completeAttempt(
							item,
							attempt,
							"pending",
							Date.now() + retryMs,
						);
					else queue.completeAttempt(item, attempt, result, 0);
				} else queue.defer(item, Date.now() + retryMs);
			}
			const recoveryWake =
				streams.every((s) => s.ready) && scannedGeneration !== generation
					? nextScan
					: Infinity;
			const wake = Math.min(
				queue.nextDue(),
				scan ? Infinity : recoveryWake,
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
		await scan;
	}
}
