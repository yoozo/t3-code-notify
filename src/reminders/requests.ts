import type { Config } from "../config.js";
import { readFullThread } from "../t3/client.js";
import { parseRequestEvent, recheckRequest } from "../t3/requests.js";
import type { Rules } from "./worker.js";

export function requestRules(config: Config): Rules {
	return {
		kind: "request",
		events: ["thread.needs_input", "thread.input_resolved"],
		decode(name, occurrence) {
			const data = parseRequestEvent(occurrence);
			if (!data || data.type !== name) return [];
			const id = {
				kind: "request" as const,
				threadId: data.threadId,
				id: data.requestId,
			};
			if (data.type === "thread.input_resolved") return [{ cancel: id }];
			const occurredAt = Date.parse(data.occurredAt);
			return [
				{
					add: {
						...id,
						occurredAt,
						dueAt: occurredAt + config.inputDelaySeconds * 1000,
						label: data.kind === "approval" ? "有待审批请求" : "有待回答问题",
					},
				},
			];
		},
		async check(item) {
			const status = await recheckRequest(
				(id) => readFullThread(config, id),
				item.threadId,
				item.id,
			);
			if (status === "pending") return "send";
			return status === "terminal" ? "cancel" : "wait";
		},
	};
}
