import { z } from "zod";
import type { Config } from "../config.js";
import { readShell, readThread } from "./client.js";
import type { Change, Rules } from "../reminders/worker.js";
import type { ReminderStore } from "../storage/reminders.js";

const time = z.iso.datetime({ offset: true });
const run = z.object({
	id: z.string().min(1),
	startedAt: time,
	completedAt: time,
	status: z.enum(["completed", "failed", "interrupted", "cancelled"]),
});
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

export function recovery(
	config: Config,
	store: ReminderStore,
	runs: Rules,
	requests: Rules,
) {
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
					const row = run.safeParse(value);
					if (row.success)
						changes.push(
							...runs.decode("thread.run_settled", {
								data: {
									type: "thread.run_settled",
									threadId,
									runId: row.data.id,
									occurredAt: row.data.completedAt,
								},
							}),
						);
				}
				for (const value of projection.runtimeRequests) {
					const row = request.safeParse(value);
					if (!row.success) continue;
					const { id, status, createdAt } = row.data;
					if (["resolved", "expired", "cancelled"].includes(status)) {
						changes.push({ cancel: { threadId, kind: "request", id } });
						continue;
					}
					const kind = requestKind(row.data.kind);
					if (status === "pending" && createdAt && kind)
						changes.push(
							...requests.decode("thread.needs_input", {
								data: {
									type: "thread.needs_input",
									threadId,
									requestId: id,
									kind,
									occurredAt: createdAt,
								},
							}),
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
