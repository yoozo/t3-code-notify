import { z } from "zod";
import type { Config } from "../config.js";
import { readShell, readThread } from "../t3/client.js";
import type { Rules } from "./worker.js";

const settled = z.object({
	data: z.object({
		type: z.literal("thread.run_settled"),
		threadId: z.string().min(1),
		runId: z.string().min(1),
		occurredAt: z.iso.datetime({ offset: true }),
	}),
});
export function runRules(config: Config): Rules {
	return {
		kind: "run",
		events: ["thread.run_settled"],
		decode(_name, occurrence) {
			const { data } = settled.parse(occurrence);
			const occurredAt = Date.parse(data.occurredAt);
			return [
				{
					add: {
						kind: "run",
						threadId: data.threadId,
						id: data.runId,
						occurredAt,
						dueAt: occurredAt + config.resultDelaySeconds * 1000,
						label: "有未读回合结果",
					},
				},
			];
		},
		async check(item) {
			const shell = await readShell(config);
			const thread =
				shell.threads.find((t) => t.id === item.threadId) ??
				shell.archivedThreads.find((t) => t.id === item.threadId) ??
				(await readThread(config, item.threadId)).thread;
			const visited = z.iso
				.datetime({ offset: true })
				.safeParse(thread.lastVisitedAt);
			if (!visited.success) return "wait";
			return Date.parse(visited.data) >= item.occurredAt ? "cancel" : "send";
		},
	};
}
