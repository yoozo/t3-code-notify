import { z } from "zod";
import { CliError, type Config } from "../config.js";

import {
	checkExpiry,
	denied,
	extension,
	incompatible,
	json,
	pageSchema,
	readShell,
	readThread,
	rpc,
} from "./client.js";
const events = [
	"thread.run_settled",
	"thread.needs_input",
	"thread.input_resolved",
];
async function state(config: Config) {
	checkExpiry(config.stateExpiresAt);
	const session = z
		.object({
			authenticated: z.boolean(),
			permissions: z.array(z.string()).optional(),
			scopes: z.array(z.string()).optional(),
			expiresAt: z.iso.datetime().optional(),
		})
		.parse(await json(`${config.origin}/api/auth/session`, config.stateToken));
	if (!session.authenticated) throw new CliError(denied);
	const permissions = session.permissions ?? session.scopes;
	if (permissions?.length !== 1 || permissions[0] !== "orchestration:read")
		throw new CliError("需要仅含 orchestration:read 的只读授权。");
	checkExpiry(session.expiresAt);
	const shell = await readShell(config);
	const first = shell.threads[0] ?? shell.archivedThreads[0];
	if (!first) return "已连接，尚无线程验证详情";
	await readThread(config, first.id);
	return "已连接，可读取会话与请求状态";
}
async function eventSource(config: Config) {
	checkExpiry(config.eventsExpiresAt);

	z.object({
		capabilities: z.object({
			extensions: z.object({ [extension]: z.object({}) }),
		}),
	}).parse(await rpc(config, "server/discover"));
	const listing = z
		.object({
			events: z.array(
				z.object({ name: z.string(), delivery: z.array(z.string()) }),
			),
		})
		.parse(await rpc(config, "events/list"));
	for (const name of events) {
		if (
			!listing.events.some(
				(e) => e.name === name && e.delivery.includes("poll"),
			)
		)
			throw new CliError("缺少所需的 MCP 事件轮询能力。");
		pageSchema.parse(
			await rpc(config, "events/poll", { name, cursor: null, maxEvents: 1 }),
		);
	}
	return "已连接，三类提醒事件可读取";
}
async function probe(run: () => Promise<string>) {
	try {
		return { ok: true, message: await run() };
	} catch (error) {
		const message =
			error instanceof CliError
				? error.message
				: error instanceof z.ZodError || error instanceof SyntaxError
					? incompatible
					: "T3 不可达，请检查主机、端口和 T3 运行状态。";
		return { ok: false, message };
	}
}
export async function status(config: Config) {
	const [snapshot, events] = await Promise.all([
		probe(() => state(config)),
		probe(() => eventSource(config)),
	]);
	for (const [label, result, expiry] of [
		["普通只读", snapshot, config.stateExpiresAt],
		["MCP 事件", events, config.eventsExpiresAt],
	] as const) {
		console.log(
			label +
				"：" +
				result.message +
				(expiry ? `；配置时记录的到期时间 ${expiry}` : ""),
		);
	}
	return snapshot.ok && events.ok ? 0 : 1;
}
