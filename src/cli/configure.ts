import type { DatabaseSync } from "node:sqlite";
import { confirm, input, number, password } from "@inquirer/prompts";
import {
	CliError,
	type Config,
	configSchema,
	settingsSchema,
	defaults,
	load,
	save,
} from "../config.js";
import {
	localOrigin,
	localEnvironmentId,
	issuePair,
	stateSession,
	eventsSession,
} from "../t3/host.js";

import { verifyReadSession } from "../t3/client.js";
import { hasLegacyQueue } from "../storage/reminders.js";

const inputSchema = settingsSchema.extend({
	stateSession: stateSession.optional(),
	eventsSession: eventsSession.optional(),
});
async function readInput() {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of process.stdin) {
		size += chunk.length;
		if (size > 65536) throw new CliError("配置输入超过 64 KiB。");
		chunks.push(chunk);
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString());
	} catch {
		throw new CliError("请从标准输入提供 JSON 配置。");
	}
}
async function promptInput(previous: Config | undefined) {
	const origin = await input({
		message: "本机 T3 地址",
		default: previous?.origin ?? (await localOrigin()),
	});
	const slackWebhook =
		(await password({
			message: previous ? "Slack Webhook（回车沿用）" : "Slack Webhook",
			mask: "*",
		})) || previous?.slackWebhook;
	const resultDelaySeconds = await number({
		message: "结果等待秒数",
		default: previous?.resultDelaySeconds ?? defaults.resultDelaySeconds,
	});
	const inputDelaySeconds = await number({
		message: "请求等待秒数",
		default: previous?.inputDelaySeconds ?? defaults.inputDelaySeconds,
	});
	if (
		previous &&
		previous.origin === origin &&
		(await confirm({ message: "沿用现有 T3 授权？" }))
	)
		return {
			fields: { origin, slackWebhook, resultDelaySeconds, inputDelaySeconds },
			reuse: true,
		};
	const automatic = await confirm({
		message: "由本机 T3 CLI 签发两份 30 天只读凭据？",
	});
	const secret = async (message: string) => {
		try {
			return JSON.parse(await password({ message, mask: "*" }));
		} catch {
			throw new CliError("请提供 T3 CLI 签发的完整 JSON。");
		}
	};
	return {
		fields: {
			origin,
			slackWebhook,
			resultDelaySeconds,
			inputDelaySeconds,
			stateSession: automatic
				? undefined
				: await secret("普通只读签发 JSON（单行）"),
			eventsSession: automatic
				? undefined
				: await secret("MCP 只读签发 JSON（单行）"),
		},
		reuse: false,
	};
}
export async function configure(db: DatabaseSync, stdin: boolean) {
	const previous = load(db);
	if (!stdin && (!process.stdin.isTTY || !process.stdout.isTTY))
		throw new CliError("非交互配置请使用 configure --stdin。");
	if (stdin && process.stdin.isTTY)
		throw new CliError(
			"--stdin 只接受管道或重定向输入。交互终端请运行 configure。",
		);
	const { fields, reuse } = stdin
		? { fields: await readInput(), reuse: false }
		: await promptInput(previous.config);
	const parsed = inputSchema.safeParse(fields);
	if (!parsed.success) {
		const field = parsed.error.issues[0]?.path[0];
		throw new CliError(`配置无效，请检查 ${String(field ?? "输入字段")}。`);
	}
	const data = parsed.data;
	if (!!data.stateSession !== !!data.eventsSession)
		throw new CliError("两份只读签发记录需成对提供。");
	const created: string[] = [];
	try {
		const { stateSession, eventsSession, ...base } = data;
		let credentials: Pick<
			Config,
			"stateToken" | "eventsToken" | "stateExpiresAt" | "eventsExpiresAt"
		>;
		if (reuse && previous.config) {
			credentials = previous.config;
		} else if (stateSession && eventsSession) {
			credentials = {
				stateToken: stateSession.token,
				eventsToken: eventsSession.token,
				stateExpiresAt: stateSession.expiresAt,
				eventsExpiresAt: eventsSession.expiresAt,
			};
		} else {
			credentials = await issuePair(base.origin, created);
		}
		const environmentId = await localEnvironmentId();
		if (
			reuse &&
			previous.config?.environmentId &&
			previous.config.environmentId !== environmentId
		)
			throw new CliError(
				"本机 T3 环境已改变，请重新签发或导入该环境的只读凭据。",
			);
		let legacyOrigin =
			previous.config?.environmentId === environmentId
				? previous.config.legacyOrigin
				: undefined;
		if (
			previous.config &&
			!previous.config.environmentId &&
			hasLegacyQueue(previous.config.origin)
		) {
			const old = previous.config;
			if (
				(old.origin === base.origin ||
					old.stateToken === credentials.stateToken) &&
				(await verifyReadSession({
					...old,
					origin: base.origin,
					environmentId,
				}).then(
					() => true,
					() => false,
				))
			)
				legacyOrigin = old.origin;
			else console.error("旧版队列的环境身份无法核实，已保留原数据。");
		}
		const config = configSchema.safeParse({
			...credentials,
			...base,
			environmentId,
			legacyOrigin,
		});
		if (!config.success)
			throw new CliError("凭据无效，两路授权需使用不同的只读凭据。");
		save(db, config.data, previous.revision);
	} catch (error) {
		for (const id of created)
			console.error("本次已签发但未保存的会话，请在 T3 撤销：", id);
		throw error;
	}
	console.log("配置已保存。运行 status 检查 T3，或运行 test slack 验证频道。");
}
