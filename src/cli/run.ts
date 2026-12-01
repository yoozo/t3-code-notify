import { createHash } from "node:crypto";
import type { Config } from "../config.js";
import { sendSlack } from "../channels/slack.js";
import { poll } from "../t3/client.js";
import { requestRules } from "../reminders/requests.js";
import { runRules } from "../reminders/runs.js";
import { MemoryQueue, work } from "../reminders/worker.js";

function shortId(id: string) {
	if (/^[A-Za-z0-9_-]{1,16}$/.test(id)) return id;
	const digest = createHash("sha256").update(id).digest("hex").slice(0, 10);
	return `${id.slice(0, 8).replace(/[^a-zA-Z0-9_-]/g, "_")}-${digest}`;
}
export async function run(config: Config) {
	const controller = new AbortController();
	const stop = () => controller.abort();
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	try {
		await work({
			rules: [runRules(config), requestRules(config)],
			queue: new MemoryQueue(),
			poll: (name, cursor) => poll(config, name, cursor),
			send: (item) =>
				sendSlack(
					config.slackWebhook,
					`会话 ${shortId(item.threadId)} ${item.label}`,
				),
			signal: controller.signal,
		});
	} finally {
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
	}
}
