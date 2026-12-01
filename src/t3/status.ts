import { z } from "zod";
import { CliError, type Config } from "../config.js";

import { requireLiveHost } from "./host.js";
const version = "2026-07-28";
const extension = "io.modelcontextprotocol/events";
const events = [
	"thread.run_settled",
	"thread.needs_input",
	"thread.input_resolved",
];
const incompatible = "协议或数据格式不兼容，请检查 T3 版本（目标 v0.1.13）。";
const denied = "授权无效或不足，请重新运行 configure。";
async function json(url: string, token: string, init: RequestInit = {}) {
	await requireLiveHost(new URL(url).origin);
	const res = await fetch(url, {
		...init,
		headers: { ...init.headers, Authorization: `Bearer ${token}` },
		redirect: "error",
		signal: AbortSignal.timeout(8000),
	});
	if (
		!res.ok ||
		!res.headers.get("content-type")?.toLowerCase().includes("application/json")
	) {
		await res.body?.cancel();
		if (res.status === 401 || res.status === 403) throw new CliError(denied);
		throw new CliError(
			res.ok ? incompatible : `读取失败，HTTP ${res.status}。`,
		);
	}
	if (!res.body) throw new CliError(incompatible);
	const parts: Uint8Array[] = [];
	let length = 0;
	for await (const part of res.body) {
		length += part.length;
		if (length > 32 * 1024 * 1024)
			throw new CliError("快照超过检查大小上限，暂无法验证。");
		parts.push(part);
	}
	return JSON.parse(Buffer.concat(parts).toString());
}
function checkExpiry(expiresAt?: string) {
	if (expiresAt && Date.parse(expiresAt) <= Date.now())
		throw new CliError("授权已过期，请重新运行 configure。");
}
function readState(config: Config, path: string) {
	return json(`${config.origin}/api/orchestration/${path}`, config.stateToken, {
		headers: { "x-t3-orchestration-protocol": "2" },
	});
}
export async function readFullThread(
	config: Config,
	threadId: string,
): Promise<unknown> {
	if (!threadId || threadId === "." || threadId === "..")
		throw new CliError(incompatible);
	checkExpiry(config.stateExpiresAt);
	return readState(config, `threads/${encodeURIComponent(threadId)}`);
}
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
	const thread = z.object({ id: z.string().min(1) });
	const shell = z
		.object({ threads: z.array(thread), archivedThreads: z.array(thread) })
		.parse(await readState(config, "shell"));
	const first = shell.threads[0] ?? shell.archivedThreads[0];
	if (!first) return "已连接，尚无线程验证详情";
	const detail = z.object({
		projection: z.object({
			thread: z.object({ id: z.literal(first.id) }),
			runs: z.array(z.unknown()),
			runtimeRequests: z.array(z.unknown()),
		}),
	});
	detail.parse(await readFullThread(config, first.id));
	return "已连接，可读取会话与请求状态";
}
async function eventSource(config: Config) {
	checkExpiry(config.eventsExpiresAt);
	async function rpc(method: string, params: Record<string, unknown> = {}) {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"Mcp-Protocol-Version": version,
			"Mcp-Method": method,
		};
		if (typeof params.name === "string") headers["Mcp-Name"] = params.name;
		const body = {
			jsonrpc: "2.0",
			id: 1,
			method,
			params: {
				...params,
				_meta: {
					"io.modelcontextprotocol/protocolVersion": version,
					"io.modelcontextprotocol/clientInfo": {
						name: "t3-code-notify",
						version: "0.0.0",
					},
					"io.modelcontextprotocol/clientCapabilities": {
						extensions: { [extension]: {} },
					},
				},
			},
		};
		const reply = z
			.object({
				jsonrpc: z.literal("2.0"),
				id: z.literal(1),
				result: z.record(z.string(), z.unknown()),
			})
			.parse(
				await json(`${config.origin}/mcp`, config.eventsToken, {
					method: "POST",
					headers,
					body: JSON.stringify(body),
				}),
			);
		return reply.result;
	}
	z.object({
		capabilities: z.object({
			extensions: z.object({ [extension]: z.object({}) }),
		}),
	}).parse(await rpc("server/discover"));
	const listing = z
		.object({
			events: z.array(
				z.object({ name: z.string(), delivery: z.array(z.string()) }),
			),
		})
		.parse(await rpc("events/list"));
	for (const name of events) {
		if (
			!listing.events.some(
				(e) => e.name === name && e.delivery.includes("poll"),
			)
		)
			throw new CliError("缺少所需的 MCP 事件轮询能力。");
		z.object({
			events: z.array(z.unknown()),
			cursor: z.string().nullable(),
			hasMore: z.boolean(),
			truncated: z.boolean(),
			nextPollMs: z.int().nonnegative(),
		}).parse(await rpc("events/poll", { name, cursor: null, maxEvents: 1 }));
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
