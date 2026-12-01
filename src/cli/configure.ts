import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { confirm, input, number, password } from "@inquirer/prompts";
import { z } from "zod";
import {
	CliError,
	type Config,
	configSchema,
	inputSchema,
	load,
	originSchema,
	save,
} from "../config.js";

const home = process.env.T3CODE_HOME || join(homedir(), ".t3");
async function localOrigin() {
	try {
		return originSchema.parse(
			JSON.parse(
				await readFile(join(home, "userdata/server-runtime.json"), "utf8"),
			).origin,
		);
	} catch {
		return undefined;
	}
}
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
		default: previous?.resultDelaySeconds ?? 300,
	});
	const inputDelaySeconds = await number({
		message: "请求等待秒数",
		default: previous?.inputDelaySeconds ?? 60,
	});
	if (
		previous &&
		previous.origin === origin &&
		(await confirm({ message: "沿用现有 T3 授权？" }))
	)
		return {
			origin,
			slackWebhook,
			resultDelaySeconds,
			inputDelaySeconds,
			stateToken: previous.stateToken,
			eventsToken: previous.eventsToken,
		};
	const automatic = await confirm({
		message: "由本机 T3 CLI 签发两份 30 天只读凭据？",
	});
	return {
		origin,
		slackWebhook,
		resultDelaySeconds,
		inputDelaySeconds,
		stateToken: automatic
			? undefined
			: await password({ message: "普通只读凭据", mask: "*" }),
		eventsToken: automatic
			? undefined
			: await password({ message: "MCP 只读凭据", mask: "*" }),
	};
}
const issued = z.object({
	sessionId: z.string().min(1),
	token: z.string().min(1),
	subject: z.string(),
	scopes: z.tuple([z.literal("orchestration:read")]),
	expiresAt: z.iso.datetime(),
});
async function issue(events: boolean) {
	const launcher = join(home, "bin/t3");
	const cli =
		process.env.T3_CLI_PATH || (existsSync(launcher) ? launcher : "t3");
	try {
		const { stdout } = await promisify(execFile)(
			cli,
			[
				"auth",
				"session",
				"issue",
				"--base-dir",
				home,
				"--scope",
				"orchestration:read",
				"--ttl",
				"30d",
				"--json",
				"--label",
				events ? "notify-events" : "notify-state",
				...(events ? ["--subject", "mcp-client"] : []),
			],
			{ timeout: 15000, maxBuffer: 65536 },
		);
		const result = issued.parse(JSON.parse(stdout));
		if (result.subject !== (events ? "mcp-client" : "cli-issued-session"))
			throw Error();
		return result;
	} catch {
		throw new CliError(
			"签发只读授权失败。请核对 T3_CLI_PATH、T3CODE_HOME 和 T3 版本，或提供已有凭据。",
		);
	}
}
export async function configure(db: DatabaseSync, stdin: boolean) {
	const previous = load(db);
	if (!stdin && (!process.stdin.isTTY || !process.stdout.isTTY))
		throw new CliError("非交互配置请使用 configure --stdin。");
	const parsed = inputSchema.safeParse(
		stdin ? await readInput() : await promptInput(previous.config),
	);
	if (!parsed.success) {
		const field = parsed.error.issues[0]?.path[0];
		throw new CliError(`配置无效，请检查 ${String(field ?? "输入字段")}。`);
	}
	const data = parsed.data;
	if (!!data.stateToken !== !!data.eventsToken)
		throw new CliError("请同时提供两份不同的只读凭据，或省略两者以签发。");
	const created: string[] = [];
	try {
		let { stateToken, eventsToken } = data;
		let stateExpiresAt =
			stateToken && stateToken === previous.config?.stateToken
				? previous.config?.stateExpiresAt
				: undefined;
		let eventsExpiresAt =
			eventsToken && eventsToken === previous.config?.eventsToken
				? previous.config?.eventsExpiresAt
				: undefined;
		if (!stateToken) {
			if (data.origin !== (await localOrigin()))
				throw new CliError(
					"自动签发需要与本机 T3 运行目录匹配的地址，请启动 T3 或提供已有凭据。",
				);
			const state = await issue(false);
			created.push(state.sessionId);
			const events = await issue(true);
			created.push(events.sessionId);
			stateToken = state.token;
			eventsToken = events.token;
			stateExpiresAt = state.expiresAt;
			eventsExpiresAt = events.expiresAt;
		}
		const config = configSchema.safeParse({
			...data,
			stateToken,
			eventsToken,
			stateExpiresAt,
			eventsExpiresAt,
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
