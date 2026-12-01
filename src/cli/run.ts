import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import {
	bindLegacyConfig,
	CliError,
	dataDirectory,
	type Config,
} from "../config.js";
import { sendSlack } from "../channels/slack.js";
import { localEnvironmentId } from "../t3/host.js";
import { verifyReadSession, poll } from "../t3/client.js";
import { requestRules } from "../reminders/requests.js";
import { runRules } from "../reminders/runs.js";
import { recovery } from "../t3/recovery.js";
import {
	environmentKey,
	hasLegacyQueue,
	queuePath,
	ReminderStore,
} from "../storage/reminders.js";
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
	try {
		const environmentId = config.environmentId ?? (await localEnvironmentId());
		if (!config.environmentId) {
			const legacyOrigin = hasLegacyQueue(config.origin)
				? config.origin
				: undefined;
			config = { ...config, environmentId, legacyOrigin };
			if (legacyOrigin) {
				let warned = false;
				while (
					!(await verifyReadSession(config).then(
						() => true,
						() => false,
					))
				) {
					if (!warned)
						console.error(
							"正在等待 T3 验证旧版队列。若授权已失效，请重新运行 configure。",
						);
					warned = true;
					if (controller.signal.aborted) return;
					await sleep(1000, undefined, { signal: controller.signal }).catch(
						() => {},
					);
					if (controller.signal.aborted) return;
				}
			}
			bindLegacyConfig(config, revision);
		}
		await runQueue(config, environmentId, revision, controller.signal);
	} finally {
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
	}
}

async function runQueue(
	config: Config,
	environmentId: string,
	revision: number,
	signal: AbortSignal,
) {
	const queue = new ReminderStore(
		queuePath(),
		environmentKey(environmentId),
		Date.now(),
		revision,
		config.legacyOrigin,
	);
	const runs = runRules(config),
		requests = requestRules(config);
	try {
		queue.recoverAttempts();
		await work({
			rules: [runs, requests],
			queue,
			recover: recovery(config, queue),
			poll: (name, cursor) => poll(config, name, cursor),
			send: (item) =>
				sendSlack(
					config.slackWebhook,
					`会话 ${shortId(item.threadId)} ${item.label}`,
				),
			signal,
		});
	} finally {
		queue.close();
	}
}
