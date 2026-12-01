import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { CliError, dataDirectory, type Config } from "../config.js";
import { sendSlack } from "../channels/slack.js";
import { poll } from "../t3/client.js";
import { requestRules } from "../reminders/requests.js";
import { runRules } from "../reminders/runs.js";
import { recovery } from "../t3/recovery.js";
import { ReminderStore } from "../storage/reminders.js";
import { join } from "node:path";
import { work } from "../reminders/worker.js";

function shortId(id: string) {
	if (/^[A-Za-z0-9_-]{1,16}$/.test(id)) return id;
	const digest = createHash("sha256").update(id).digest("hex").slice(0, 10);
	return `${id.slice(0, 8).replace(/[^a-zA-Z0-9_-]/g, "_")}-${digest}`;
}
export async function run(config: Config, revision: number) {
	const lock = new DatabaseSync(join(dataDirectory(), "worker-lock.sqlite3"));
	try {
		try {
			lock.exec("BEGIN IMMEDIATE");
		} catch (error) {
			if ((error as { errcode?: number }).errcode === 5)
				throw new CliError("此数据目录已有提醒进程运行。");
			throw error;
		}
		await runWithLock(config, revision);
	} finally {
		lock.close();
	}
}

async function runWithLock(config: Config, revision: number) {
	const controller = new AbortController();
	const stop = () => controller.abort();
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	const queue = new ReminderStore(
		join(dataDirectory(), "reminders.sqlite3"),
		config.origin,
		Date.now(),
		revision,
	);
	const runs = runRules(config),
		requests = requestRules(config);
	try {
		queue.recoverAttempts();
		await work({
			rules: [runs, requests],
			queue,
			recover: recovery(config, queue, runs, requests),
			poll: (name, cursor) => poll(config, name, cursor),
			send: (item) =>
				sendSlack(
					config.slackWebhook,
					`会话 ${shortId(item.threadId)} ${item.label}`,
				),
			signal: controller.signal,
		});
	} finally {
		queue.close();
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
	}
}
