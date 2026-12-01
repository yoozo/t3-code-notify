import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { environmentKey, ReminderStore } from "../../dist/storage/reminders.js";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const launchctl = fileURLToPath(
	new URL("../fixtures/launchctl.mjs", import.meta.url),
);
const entry = fileURLToPath(new URL("../../dist/main.js", import.meta.url));
function session(subject, token) {
	return {
		subject,
		token,
		sessionId: subject,
		scopes: ["orchestration:read"],
		expiresAt: "2099-01-01T00:00:00Z",
	};
}
const settings = {
	origin: "http://127.0.0.1:1",
	stateSession: session("cli-issued-session", "PRIVATE-STATE"),
	eventsSession: session("mcp-client", "PRIVATE-EVENTS"),
	slackWebhook: "https://hooks.slack.com/services/T123/B123/PRIVATE-WEBHOOK",
};

async function fixture(t, directory) {
	const dir = directory ?? (await mkdtemp(join(tmpdir(), "notify-test-")));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const home = join(dir, "host");
	await mkdir(join(home, "userdata"), { recursive: true });
	await writeFile(
		join(home, "userdata/environment-id"),
		"fixture-environment\n",
	);
	const runtime = join(home, "userdata/server-runtime.json");
	return async (args, data, env = {}, preload, onSpawn) => {
		if (data?.origin && URL.canParse(data.origin))
			await writeFile(
				runtime,
				JSON.stringify({ origin: data.origin, pid: process.pid }),
			);
		const cwd = await mkdtemp(join(dir, "run-"));
		const child = spawn(
			process.execPath,
			[
				"--import",
				launchctl,
				...(preload ? ["--import", preload] : []),
				entry,
				...args,
			],
			{
				cwd,
				env: {
					...process.env,
					HOME: dir,
					T3_NOTIFY_DATA_DIR: dir,
					T3CODE_HOME: home,
					...env,
				},
			},
		);
		onSpawn?.(child);
		let output = "";
		for (const stream of [child.stdout, child.stderr])
			stream.on("data", (chunk) => (output += chunk));
		child.stdin.end(data ? JSON.stringify(data) : undefined);
		const code = await new Promise((resolve, reject) => {
			child.once("error", reject);
			child.once("close", resolve);
		});
		assert.doesNotMatch(output, /PRIVATE-/);
		return { code, output };
	};
}

test("configuration survives a new process and an invalid edit", async (t) => {
	const run = await fixture(t);
	const saved = await run(["configure", "--stdin"], settings);
	assert.equal(saved.code, 0, saved.output);
	assert.match(saved.output, /已保存/);
	const invalid = await run(["configure", "--stdin"], {
		...settings,
		resultDelaySeconds: -1,
	});
	assert.notEqual(invalid.code, 0);
	for (const bad of [
		{ origin: "invalid-url" },
		{ slackWebhook: "invalid-url" },
		{
			eventsSession: {
				...settings.eventsSession,
				scopes: ["orchestration:read", "orchestration:operate"],
			},
		},
		{ eventsSession: settings.stateSession },
	]) {
		const result = await run(["configure", "--stdin"], { ...settings, ...bad });
		assert.equal(result.code, 1);
		assert.match(result.output, new RegExp(Object.keys(bad)[0]));
	}
	const status = await run(["status"]);
	assert.match(status.output, /127\.0\.0\.1:1/);
	assert.match(status.output, /300.*60/);
});

async function serverFor(t, handler) {
	const { createServer } = await import("node:http");
	const server = createServer(handler);
	await new Promise((resolve, reject) =>
		server.once("error", reject).listen(0, "127.0.0.1", resolve),
	);
	t.after(() => new Promise((resolve) => server.close(resolve)));
	return `http://127.0.0.1:${server.address().port}`;
}

test("status checks separate read and event credentials through actual T3 routes", async (t) => {
	const run = await fixture(t);
	const events = [
		"thread.run_settled",
		"thread.needs_input",
		"thread.input_resolved",
	];
	const polled = [];
	let failure = "",
		details = 0;
	const origin = await serverFor(t, async (req, res) => {
		res.setHeader("Content-Type", "application/json");
		const rpc = req.url === "/mcp";
		const token = rpc
			? settings.eventsSession.token
			: settings.stateSession.token;
		if (
			req.headers.authorization !== `Bearer ${token}` ||
			(failure === "auth" && !rpc) ||
			(failure === "mcp401" && rpc)
		) {
			res.writeHead(401);
			return res.end("{}");
		}
		let body;
		if (rpc) {
			let raw = "";
			for await (const c of req) raw += c;
			const msg = JSON.parse(raw);
			assert.equal(msg.method, req.headers["mcp-method"]);
			assert.equal(req.headers["mcp-protocol-version"], "2026-07-28");
			assert.ok(
				msg.params._meta["io.modelcontextprotocol/clientCapabilities"]
					.extensions,
			);
			let result = {
				capabilities: { extensions: { "io.modelcontextprotocol/events": {} } },
			};
			if (msg.method === "events/list")
				result = {
					events: events.map((name) => ({
						name,
						delivery: failure === "capability" ? [] : ["poll"],
					})),
				};
			if (msg.method === "events/poll") {
				assert.equal(req.headers["mcp-name"], msg.params.name);
				assert.equal(msg.params.cursor, null);
				polled.push(msg.params.name);
				result = {
					events: [],
					cursor: "epoch.0",
					truncated: false,
					hasMore: false,
					nextPollMs: 1000,
				};
			}
			body = { jsonrpc: "2.0", id: msg.id, result };
		} else if (req.url === "/api/auth/session") {
			body = {
				authenticated: true,
				permissions: ["orchestration:read"],
				expiresAt:
					failure === "expiry"
						? "2000-01-01T00:00:00Z"
						: "2099-01-01T00:00:00Z",
			};
		} else {
			assert.equal(req.headers["x-t3-orchestration-protocol"], "2");
			if (req.url.endsWith("/shell"))
				body = {
					threads: failure === "empty" ? [] : [{ id: "one" }],
					archivedThreads: [],
				};
			else if (req.url === "/api/orchestration/threads/one") {
				details++;
				body = {
					projection: { thread: { id: "one" }, runs: [], runtimeRequests: [] },
				};
			} else {
				res.writeHead(404);
				body = {};
			}
		}
		res.end(JSON.stringify(body));
	});
	await run(["configure", "--stdin"], { ...settings, origin });
	const good = await run(["status"]);
	assert.equal(good.code, 0, good.output);
	assert.equal(details, 1);
	assert.deepEqual(polled, events);
	for (const mode of ["auth", "expiry", "capability", "mcp401", "empty"]) {
		failure = mode;
		const status = await run(["status"]);
		assert.equal(status.code, mode === "empty" ? 0 : 1, status.output);
		assert.match(
			status.output,
			{
				auth: /授权/,
				mcp401: /授权/,
				expiry: /过期/,
				capability: /协议|能力/,
				empty: /无线程/,
			}[mode],
		);
	}
});

test("a manual Slack test makes a single POST and reports its delivery outcome", async (t) => {
	const run = await fixture(t);
	let mode = "ok",
		count = 0;
	const receiver = await serverFor(t, async (req, res) => {
		count++;
		let body = "";
		for await (const part of req) body += part;
		assert.equal(req.method, "POST");
		assert.deepEqual(JSON.parse(body), { text: "[测试] T3 延迟提醒连接成功" });
		if (mode === "lost") return req.socket.destroy();
		res.writeHead(
			{ ok: 200, reject: 400, limit: 429, down: 503, strange: 200 }[mode],
		);
		res.end(
			{
				ok: "ok",
				reject: "invalid_payload",
				limit: "",
				down: "PRIVATE-SLACK-ERROR",
				strange: "unknown",
			}[mode],
		);
	});
	const preload = new URL("../fixtures/slack-loopback.mjs", import.meta.url)
		.href;
	const env = { TEST_RECEIVER: receiver };
	assert.equal(
		(await run(["configure", "--stdin"], settings, env, preload)).code,
		0,
	);
	assert.equal(count, 0);
	for (const [scenario, code, text] of [
		["ok", 0, /已确认/],
		["reject", 2, /确定未发出/],
		["limit", 2, /确定未发出/],
		["lost", 3, /可能已送达/],
		["down", 3, /可能已送达/],
		["strange", 3, /可能已送达/],
	]) {
		mode = scenario;
		const before = count;
		const result = await run(["test", "slack"], undefined, env, preload);
		assert.equal(result.code, code, result.output);
		assert.match(result.output, text);
		assert.equal(count, before + 1);
	}
	const dead = new URL(receiver);
	const net = await import("node:net");
	const unused = net.createServer();
	await new Promise((resolve) => unused.listen(0, "127.0.0.1", resolve));
	dead.port = String(unused.address().port);
	await new Promise((resolve) => unused.close(resolve));
	assert.equal(
		(
			await run(
				["test", "slack"],
				undefined,
				{ TEST_RECEIVER: dead.href },
				preload,
			)
		).code,
		2,
	);
});

test("automatic configuration requests two scoped credentials for the selected host", async (t) => {
	const { mkdir, writeFile } = await import("node:fs/promises");
	const run = await fixture(t);
	const home = await mkdtemp(join(tmpdir(), "notify-host-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const launcher = join(home, "fake-t3.cjs");
	await mkdir(join(home, "userdata"));
	await writeFile(
		join(home, "userdata/environment-id"),
		"fixture-environment\n",
	);
	await writeFile(
		join(home, "userdata/server-runtime.json"),
		JSON.stringify({ origin: settings.origin, pid: process.pid }),
	);
	await writeFile(
		launcher,
		`#!/usr/bin/env node
const args=process.argv.slice(2);
const field=k=>args[args.indexOf(k)+1];
if (args.slice(0,3).join(' ')!=='auth session issue' || field('--scope')!=='orchestration:read' || field('--base-dir')!==process.env.T3CODE_HOME || field('--ttl')!=='30d' || !args.includes('--json'))process.exit(1);
const kind=args.includes('--subject')?field('--subject'):'cli-issued-session';
if(process.env.FAIL_SECOND && kind==='mcp-client')process.exit(1);
console.log(JSON.stringify({subject:kind,sessionId:'session-'+kind,scopes:['orchestration:read'],token:'PRIVATE-'+kind,expiresAt:'2099-01-01T00:00:00Z'}));
`,
		{ mode: 0o700 },
	);
	const env = { T3CODE_HOME: home, T3_CLI_PATH: launcher };
	const data = { origin: settings.origin, slackWebhook: settings.slackWebhook };
	const interrupted = await run(["configure", "--stdin"], data, {
		...env,
		FAIL_SECOND: "1",
	});
	assert.equal(interrupted.code, 1);
	assert.match(interrupted.output, /session-cli-issued-session/);
	assert.match((await run(["status"])).output, /尚未配置/);
	assert.equal((await run(["configure", "--stdin"], data, env)).code, 0);
	assert.match((await run(["status"], undefined, env)).output, /2099-01-01/);
	await writeFile(
		join(home, "userdata/server-runtime.json"),
		JSON.stringify({ origin: settings.origin, pid: -1 }),
	);
	assert.match(
		(await run(["status"], undefined, env)).output,
		/无法确认本机 T3/,
	);
	const stale = await run(["configure", "--stdin"], data, env);
	assert.equal(stale.code, 1);
	assert.doesNotMatch(stale.output, /session-cli-issued-session/);
});

test("a slow configuration cannot overwrite a concurrent edit", async (t) => {
	const { access } = await import("node:fs/promises");
	const { setTimeout: sleep } = await import("node:timers/promises");
	const run = await fixture(t);
	const home = await mkdtemp(join(tmpdir(), "notify-race-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	await mkdir(join(home, "userdata"));
	await writeFile(
		join(home, "userdata/environment-id"),
		"fixture-environment\n",
	);
	await writeFile(
		join(home, "userdata/server-runtime.json"),
		JSON.stringify({ origin: settings.origin, pid: process.pid }),
	);
	const launcher = join(home, "issuer.cjs");
	await writeFile(
		launcher,
		`#!/usr/bin/env node
const fs=require('node:fs');
const path=require('node:path');
const home=process.env.T3CODE_HOME;
fs.writeFileSync(path.join(home,'started'),'');
const until=setInterval(()=>{
if(!fs.existsSync(path.join(home,'release')))return;
clearInterval(until);
const subject=process.argv.includes('--subject')?'mcp-client':'cli-issued-session';
console.log(JSON.stringify({subject,token:'PRIVATE-'+subject,scopes:['orchestration:read'],sessionId:subject,expiresAt:'2099-01-01T00:00:00Z'}));
},25);`,
		{ mode: 0o700 },
	);
	const env = { T3CODE_HOME: home, T3_CLI_PATH: launcher };
	const first = run(
		["configure", "--stdin"],
		{ origin: settings.origin, slackWebhook: settings.slackWebhook },
		env,
	);
	try {
		const deadline = Date.now() + 5000;
		while (
			!(await access(join(home, "started")).then(
				() => true,
				() => false,
			))
		) {
			assert.ok(Date.now() < deadline, "issuer failed to start");
			await sleep(25);
		}
		const second = await run(
			["configure", "--stdin"],
			{ ...settings, inputDelaySeconds: 32 },
			env,
		);
		assert.equal(second.code, 0, second.output);
	} finally {
		await writeFile(join(home, "release"), "");
	}
	const stale = await first;
	assert.match(stale.output, /被另一进程修改/);
	assert.equal(stale.code, 1);
	assert.match((await run(["status"], undefined, env)).output, /300.*32/);
});

test("run waits for each round and only sends the still unread result", async (t) => {
	const run = await fixture(t);
	const receipts = [];
	let visited,
		finished,
		child,
		polls = 0;
	const origin = await serverFor(t, async (req, res) => {
		res.setHeader("Content-Type", "application/json");
		if (req.url === "/mcp") {
			assert.equal(req.headers.authorization, "Bearer PRIVATE-EVENTS");
			let body = "";
			for await (const chunk of req) body += chunk;
			const { id, params, method } = JSON.parse(body);
			assert.equal(method, "events/poll");
			if (params.name !== "thread.run_settled") {
				res.end(
					JSON.stringify({
						jsonrpc: "2.0",
						id,
						result: {
							events: [],
							cursor: null,
							hasMore: false,
							truncated: false,
							nextPollMs: 60000,
						},
					}),
				);
				return;
			}
			assert.equal(params.arguments.includeSubagentChildren, true);
			const events = [];
			if (++polls === 1) assert.equal(params.cursor, null);
			else if (polls === 2) {
				assert.equal(params.cursor, "page1");
				finished = Date.now();
				visited = new Date(finished - 1).toISOString();
				for (const [runId, occurredAt] of [
					["first", visited],
					["second", new Date(finished).toISOString()],
					["second", new Date(finished).toISOString()],
				]) {
					events.push({
						data: {
							type: params.name,
							threadId: "thread-a",
							runId,
							occurredAt,
							title: "PRIVATE-TITLE",
						},
					});
				}
			}
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id,
					result: {
						events,
						cursor: `page${polls}`,
						hasMore: polls === 1,
						truncated: false,
						nextPollMs: 5000,
					},
				}),
			);
		} else if (req.url === "/api/orchestration/threads/thread-a") {
			res.end(
				JSON.stringify({
					projection: {
						thread: { id: "thread-a" },
						runs: [],
						runtimeRequests: [],
					},
				}),
			);
		} else {
			assert.equal(req.url, "/api/orchestration/shell");
			assert.equal(req.headers.authorization, "Bearer PRIVATE-STATE");
			assert.equal(req.headers["x-t3-orchestration-protocol"], "2");
			res.end(
				JSON.stringify({
					threads: [{ id: "thread-a", lastVisitedAt: visited }],
					archivedThreads: [],
				}),
			);
		}
	});
	const receiver = await serverFor(t, async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		receipts.push({ at: Date.now(), text: JSON.parse(body).text });
		res.end("ok");
		setTimeout(() => child.kill("SIGTERM"), 150);
	});
	assert.equal(
		(
			await run(["configure", "--stdin"], {
				...settings,
				origin,
				resultDelaySeconds: 1,
			})
		).code,
		0,
	);
	const timer = setTimeout(() => child?.kill("SIGKILL"), 8000);
	try {
		const preload = new URL("../fixtures/slack-loopback.mjs", import.meta.url)
			.pathname;
		const result = await run(
			["run"],
			undefined,
			{ TEST_RECEIVER: receiver },
			preload,
			(p) => {
				child = p;
			},
		);
		assert.equal(result.code, 0, result.output);
		assert.equal(receipts.length, 1);
		assert.ok(receipts[0].at >= finished + 1000);
		assert.match(receipts[0].text, /thread-a/);
		assert.doesNotMatch(receipts[0].text, /PRIVATE-/);
	} finally {
		clearTimeout(timer);
	}
});

test("run keeps a missing thread pending until a matching snapshot proves it unread", async (t) => {
	const run = await fixture(t);
	let child,
		reads = 0;
	const receipts = [];
	const origin = await serverFor(t, async (req, res) => {
		res.setHeader("content-type", "application/json");
		if (req.url === "/mcp") {
			let body = "";
			for await (const chunk of req) body += chunk;
			const { params, id } = JSON.parse(body);
			const events =
				params.cursor === null || params.name !== "thread.run_settled"
					? []
					: [
							{
								data: {
									type: "thread.run_settled",
									runId: "settled",
									threadId: "archive/2",
									occurredAt: new Date().toISOString(),
								},
							},
						];
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id,
					result: {
						events,
						cursor: "opaque",
						hasMore: params.cursor === null,
						truncated: false,
						nextPollMs: 60000,
					},
				}),
			);
		} else if (req.url === "/api/orchestration/shell") {
			res.end(
				JSON.stringify({
					threads: [{ id: "other", lastVisitedAt: "2020-01-01T00:00:00Z" }],
					archivedThreads: [],
				}),
			);
		} else {
			if (req.url.endsWith("/threads/other")) {
				res.end(
					JSON.stringify({
						projection: {
							thread: { id: "other" },
							runs: [],
							runtimeRequests: [],
						},
					}),
				);
				return;
			}
			assert.equal(req.url, "/api/orchestration/threads/archive%2F2");
			reads++;
			const thread = {
				id: reads === 1 ? "other" : "archive/2",
				lastVisitedAt:
					reads === 2
						? null
						: reads === 3
							? "yesterday"
							: "2020-01-01T00:00:00Z",
			};
			res.end(
				JSON.stringify({
					projection: { thread, runs: [], runtimeRequests: [] },
				}),
			);
		}
	});
	const receiver = await serverFor(t, async (req, res) => {
		for await (const _ of req) {
		}
		receipts.push(reads);
		res.end("ok");
		setTimeout(() => child.kill("SIGTERM"), 50);
	});
	assert.equal(
		(
			await run(["configure", "--stdin"], {
				...settings,
				origin,
				resultDelaySeconds: 0,
			})
		).code,
		0,
	);
	const timer = setTimeout(() => child?.kill("SIGKILL"), 6500);
	try {
		const preload = new URL("../fixtures/slack-loopback.mjs", import.meta.url)
			.pathname;
		const result = await run(
			["run"],
			undefined,
			{ TEST_RECEIVER: receiver },
			preload,
			(p) => {
				child = p;
			},
		);
		assert.deepEqual(receipts, [4], result.output);
		assert.equal(result.code, 0);
	} finally {
		clearTimeout(timer);
	}
});

test("run cancels one request and sends only its sibling's short reminder after the input delay", async (t) => {
	const run = await fixture(t);
	const threadId = "thread-a";
	let child,
		createdAt,
		reads = 0;
	const messages = [];
	const origin = await serverFor(t, async (req, res) => {
		res.setHeader("Content-Type", "application/json");
		if (req.url === "/mcp") {
			let body = "";
			for await (const chunk of req) body += chunk;
			const { id, params } = JSON.parse(body);
			const events = [];
			if (params.name === "thread.needs_input") {
				createdAt = Date.now();
				for (const [requestId, kind] of [
					["first", "approval"],
					["second", "user_input"],
				]) {
					events.push({
						data: {
							type: params.name,
							threadId,
							requestId,
							kind,
							occurredAt: new Date(createdAt).toISOString(),
							details: "PRIVATE-DATA",
						},
					});
				}
			} else if (params.name === "thread.input_resolved") {
				events.push({
					data: {
						type: params.name,
						threadId,
						requestId: "first",
						kind: "approval",
						resolution: "resolved",
						occurredAt: new Date().toISOString(),
					},
				});
			}
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id,
					result: {
						events,
						cursor: "done",
						hasMore: false,
						truncated: false,
						nextPollMs: 60000,
					},
				}),
			);
		} else if (req.url.endsWith("/shell")) {
			res.end(
				JSON.stringify({ threads: [{ id: threadId }], archivedThreads: [] }),
			);
		} else {
			assert.equal(req.url, "/api/orchestration/threads/thread-a");
			reads++;
			res.end(
				JSON.stringify({
					projection: {
						thread: { id: threadId, lastVisitedAt: new Date().toISOString() },
						runs: [],
						runtimeRequests: [
							{ id: "first", status: "resolved" },
							{ id: "second", status: "pending" },
						],
					},
				}),
			);
		}
	});
	const receiver = await serverFor(t, async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		messages.push({ payload: JSON.parse(body), at: Date.now() });
		res.end("ok");
		setTimeout(() => child.kill("SIGTERM"), 100);
	});
	const configured = await run(["configure", "--stdin"], {
		...settings,
		origin,
		inputDelaySeconds: 1,
	});
	assert.equal(configured.code, 0, configured.output);
	const timer = setTimeout(() => child?.kill("SIGKILL"), 8000);
	try {
		const preload = new URL("../fixtures/slack-loopback.mjs", import.meta.url)
			.pathname;
		const result = await run(
			["run"],
			undefined,
			{ TEST_RECEIVER: receiver },
			preload,
			(p) => {
				child = p;
			},
		);
		assert.equal(result.code, 0, result.output);
		assert.ok(reads >= 1);
		assert.deepEqual(
			messages.map((m) => m.payload),
			[{ text: "会话 thread-a 有待回答问题" }],
		);
		assert.ok(messages[0].at >= createdAt + 1000);
	} finally {
		clearTimeout(timer);
	}
});

test("first run recovers old pending input, restart recovers archived offline rounds and skips previous delivery", async (t) => {
	const run = await fixture(t);
	let phase = 1,
		interruptedScan = false,
		completedAt,
		child;
	const polls = [],
		messages = [];
	const old = "2020-01-01T00:00:00Z";
	const origin = await serverFor(t, async (req, res) => {
		res.setHeader("content-type", "application/json");
		if (req.url === "/mcp") {
			let body = "";
			for await (const part of req) body += part;
			const { id, params } = JSON.parse(body);
			polls.push([phase, params.cursor]);
			res.end(
				JSON.stringify({
					jsonrpc: "2.0",
					id,
					result: {
						events: [],
						cursor: `epoch${phase}`,
						truncated: phase === 2 && params.cursor === "epoch1",
						hasMore: false,
						nextPollMs: 5000,
					},
				}),
			);
			return;
		}
		const thread = { id: "recover", lastVisitedAt: "2019-01-01T00:00:00Z" };
		if (req.url.endsWith("/shell")) {
			res.end(
				JSON.stringify({
					threads: phase === 1 ? [thread, { id: "slow" }] : [],
					archivedThreads: [],
				}),
			);
			return;
		}
		if (req.url.endsWith("/threads/slow")) {
			if (phase === 1) {
				interruptedScan = true;
				return;
			}
			res.end(
				JSON.stringify({
					projection: { thread: { id: "slow" }, runs: [], runtimeRequests: [] },
				}),
			);
			return;
		}
		assert.ok(req.url.endsWith("/threads/recover"));
		const round = (id, time) => ({
			id,
			startedAt: old,
			completedAt: time,
			status: "completed",
		});
		res.end(
			JSON.stringify({
				projection: {
					thread,
					runs: [
						round("old", old),
						...(completedAt ? [round("offline", completedAt)] : []),
					],
					runtimeRequests: [
						{
							id: "approval",
							kind: "command",
							status: "pending",
							createdAt: old,
						},
					],
				},
			}),
		);
	});
	const receiver = await serverFor(t, async (req, res) => {
		let body = "";
		for await (const part of req) body += part;
		assert.equal(req.method, "POST");
		messages.push(JSON.parse(body).text);
		if (phase === 2) res.end("ok");
		else {
			const competitor = await run(
				["run"],
				undefined,
				{ TEST_RECEIVER: receiver },
				new URL("../fixtures/slack-loopback.mjs", import.meta.url).pathname,
				(p) => {
					const deadline = setTimeout(() => p.kill("SIGKILL"), 1500);
					p.once("close", () => clearTimeout(deadline));
				},
			);
			assert.equal(competitor.code, 1);
			assert.match(competitor.output, /已有提醒进程运行/);
		}
		setTimeout(() => child?.kill(phase === 1 ? "SIGKILL" : "SIGTERM"), 150);
	});
	assert.equal(
		(
			await run(["configure", "--stdin"], {
				...settings,
				origin,
				resultDelaySeconds: 0,
				inputDelaySeconds: 0,
			})
		).code,
		0,
	);
	async function start() {
		const timer = setTimeout(() => child?.kill("SIGKILL"), 3500);
		try {
			return await run(
				["run"],
				undefined,
				{ TEST_RECEIVER: receiver },
				new URL("../fixtures/slack-loopback.mjs", import.meta.url).pathname,
				(p) => {
					child = p;
				},
			);
		} finally {
			clearTimeout(timer);
		}
	}
	assert.equal((await start()).code, null);
	assert.ok(interruptedScan);
	assert.deepEqual(messages, ["会话 recover 有待审批请求"]);
	phase = 2;
	completedAt = new Date().toISOString();
	assert.equal((await start()).code, 0);
	assert.deepEqual(messages, [
		"会话 recover 有待审批请求",
		"会话 recover 有未读回合结果",
	]);
	assert.equal(polls.filter(([p, c]) => p === 2 && c === "epoch1").length, 3);
});

for (const gapType of ["截断", "断线重连"])
	test(
		gapType +
			" recovers an overdue request while another snapshot is still offline",
		async (t) => {
			const run = await fixture(t);
			let child,
				epoch = 1,
				firstScan = false,
				slowResponse;
			const texts = [];
			const origin = await serverFor(t, async (req, res) => {
				res.setHeader("content-type", "application/json");
				if (req.url === "/mcp") {
					let body = "";
					for await (const chunk of req) body += chunk;
					const { id, params } = JSON.parse(body);
					const runStream = params.name === "thread.run_settled";
					const gap = runStream && epoch === 1 && firstScan;
					if (gap) {
						epoch = 2;
						if (gapType === "断线重连") {
							res.writeHead(503);
							res.end();
							return;
						}
					}
					res.end(
						JSON.stringify({
							jsonrpc: "2.0",
							id,
							result: {
								events: [],
								cursor: `e${epoch}`,
								truncated: gap,
								hasMore: false,
								nextPollMs: runStream && epoch === 1 ? 50 : 30000,
							},
						}),
					);
					return;
				}
				if (req.url.endsWith("/shell")) {
					res.end(
						JSON.stringify({
							threads:
								epoch === 1
									? [{ id: "first" }]
									: [{ id: "first" }, { id: "slow" }],
							archivedThreads: [],
						}),
					);
					return;
				}
				if (req.url.endsWith("/threads/slow")) {
					slowResponse = res;
					return;
				}
				firstScan = true;
				res.end(
					JSON.stringify({
						projection: {
							thread: { id: "first" },
							runs: [],
							runtimeRequests:
								epoch === 1
									? []
									: [
											{
												id: "needed",
												kind: "mcp-elicitation",
												createdAt: "2020-01-01T00:00:00Z",
												status: "pending",
											},
										],
						},
					}),
				);
			});
			const receiver = await serverFor(t, async (req, res) => {
				let body = "";
				for await (const part of req) body += part;
				texts.push(JSON.parse(body).text);
				res.end("ok");
				setTimeout(() => {
					child.kill("SIGTERM");
					slowResponse?.destroy();
				}, 80);
			});
			assert.equal(
				(await run(["configure", "--stdin"], { ...settings, origin })).code,
				0,
			);
			const timer = setTimeout(() => {
				child?.kill("SIGKILL");
				slowResponse?.destroy();
			}, 3000);
			try {
				const result = await run(
					["run"],
					undefined,
					{ TEST_RECEIVER: receiver },
					new URL("../fixtures/slack-loopback.mjs", import.meta.url).pathname,
					(p) => {
						child = p;
					},
				);
				assert.deepEqual(texts, ["会话 first 有待回答问题"], result.output);
				assert.equal(result.code, 0);
			} finally {
				clearTimeout(timer);
			}
		},
	);

test("service enable registers the configured run entry for this login", async (t) => {
	const run = await fixture(t);
	const home = await mkdtemp(join(tmpdir(), "notify & service-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const env = { HOME: home, T3_NOTIFY_DATA_DIR: home };
	assert.equal((await run(["configure", "--stdin"], settings, env)).code, 0);
	for (let i = 0; i < 2; i++) {
		const enabled = await run(["service", "enable"], undefined, env);
		assert.equal(enabled.code, 0, enabled.output);
	}
	const xml = await readFile(
		join(home, "Library/LaunchAgents/com.t3-code-notify.agent.plist"),
		"utf8",
	);
	for (const value of [
		process.execPath,
		entry,
		"run",
		home.replace("&", "&amp;"),
	])
		assert.ok(xml.includes(`<string>${value}</string>`));
	assert.match(xml, /<key>KeepAlive<\/key>\s*<true\/>/);
	assert.doesNotMatch(xml, /PRIVATE-|hooks\.slack/);
});

test("service status distinguishes login registration and a running job", async (t) => {
	const run = await fixture(t);
	const empty = await run(["service", "status"]);
	assert.equal(empty.code, 0, empty.output);
	assert.match(empty.output, /未启用/);
	assert.match((await run(["service", "enable"])).output, /configure/);
	await run(["configure", "--stdin"], settings);
	await run(["service", "enable"]);
	assert.match((await run(["service", "status"])).output, /运行中/);
	assert.match((await run(["status"])).output, /运行中/);
});

test("service disable stops the job, removes autostart and can be repeated", async (t) => {
	const run = await fixture(t);
	await run(["configure", "--stdin"], settings);
	await run(["service", "enable"]);
	for (let i = 0; i < 2; i++) {
		const stopped = await run(["service", "disable"]);
		assert.equal(stopped.code, 0, stopped.output);
		assert.match((await run(["service", "status"])).output, /未启用/);
	}
	for (const action of ["enable", "status", "disable"]) {
		const unsupported = await run(["service", action], undefined, {
			FAKE_PLATFORM: "linux",
		});
		assert.equal(unsupported.code, 1);
		assert.match(unsupported.output, /macOS.*run/);
	}
});

test("failed launchctl operations report recoverable status and can be retried", async (t) => {
	const run = await fixture(t);
	await run(["configure", "--stdin"], settings);
	const failed = await run(["service", "enable"], undefined, {
		FAIL_LAUNCHCTL: "bootstrap",
	});
	assert.equal(failed.code, 1);
	assert.match(failed.output, /加载失败/);
	assert.match((await run(["service", "status"])).output, /已安装但未加载/);
	assert.equal((await run(["service", "enable"])).code, 0);
	assert.equal(
		(
			await run(["service", "disable"], undefined, {
				FAIL_LAUNCHCTL: "bootout",
			})
		).code,
		1,
	);
	assert.match((await run(["service", "status"])).output, /运行中/);
	assert.equal((await run(["service", "disable"])).code, 0);
});

test("port changes retain migrated queues and refusals while another environment on that port is isolated", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "notify-identity-"));
	const run = await fixture(t, dir);
	const path = join(dir, "reminders.sqlite3");
	const configPath = join(dir, "config.sqlite3");
	const host = join(dir, "host/userdata");
	const origin = await serverFor(t, (req, res) => {
		const valid =
			req.url === "/api/auth/session" &&
			req.headers.authorization === "Bearer PRIVATE-STATE";
		res
			.writeHead(valid ? 200 : 404, { "content-type": "application/json" })
			.end(
				JSON.stringify(
					valid
						? { authenticated: true, permissions: ["orchestration:read"] }
						: {},
				),
			);
	});
	const fresh = await run(["service", "status"]);
	assert.equal(fresh.code, 0);
	assert.ok(!existsSync(configPath));
	assert.ok(!existsSync(path));
	assert.equal(
		(await run(["configure", "--stdin"], { ...settings, origin })).code,
		0,
	);
	await run(["status"]);
	assert.ok(!existsSync(path));

	// An installation upgraded from the version that keyed everything by origin.
	const db = new DatabaseSync(configPath);
	const body = JSON.parse(db.prepare("SELECT body FROM config").get().body);
	delete body.environmentId;
	db.prepare("UPDATE config SET body=?").run(JSON.stringify(body));
	db.close();
	const legacy = new ReminderStore(path, origin, 123, 1);
	const item = {
		kind: "run",
		threadId: "one",
		id: "old",
		occurredAt: 200,
		dueAt: 300,
		label: "test",
	};
	legacy.applyPage("thread.run_settled", null, "saved", [{ add: item }], false);
	assert.ok(legacy.reserveAttempt(item, "attempt", 300));
	legacy.completeAttempt(item, "attempt", "pending", 300, "rejected");
	legacy.close();

	const runUntil = async (condition) => {
		let child;
		const exited = run(["run"], undefined, {}, undefined, (p) => {
			child = p;
		});
		await sleep(10);
		try {
			const deadline = Date.now() + 4000;
			while (!condition()) {
				assert.ok(Date.now() < deadline, "worker did not initialize queue");
				await sleep(20);
			}
		} finally {
			child?.kill("SIGTERM");
			await exited;
		}
	};
	const queues = new DatabaseSync(path, { readOnly: true });
	t.after(() => queues.close());
	const key = environmentKey("fixture-environment");
	const enabled = (env) =>
		queues.prepare("SELECT enabled FROM environments WHERE env=?").get(env)
			?.enabled;
	await runUntil(() => enabled(key) === 123);
	assert.equal(enabled(origin), undefined);
	assert.equal(
		queues.prepare("SELECT cursor FROM cursors WHERE env=?").get(key).cursor,
		"saved",
	);
	for (const args of [["service", "status"], ["status"]]) {
		const result = await run(args);
		assert.equal(result.code, 1);
		assert.match(result.output, /拒收.*configure.*重启/);
	}

	// Reconfigure the same instance on an offline port, then restart offline.
	assert.equal((await run(["configure", "--stdin"], settings)).code, 0);
	assert.match((await run(["service", "status"])).output, /已保存新配置.*重启/);
	await rm(join(host, "server-runtime.json"));
	await runUntil(
		() => !queues.prepare("SELECT 1 FROM slack_limits WHERE env=?").get(key),
	);
	assert.equal(enabled(key), 123);
	assert.equal(
		queues.prepare("SELECT state FROM items WHERE env=? AND id='old'").get(key)
			.state,
		"pending",
	);
	assert.equal((await run(["service", "status"])).code, 0);
	await writeFile(join(host, "environment-id"), "other-environment");
	assert.equal((await run(["configure", "--stdin"], settings)).code, 0);
	const otherKey = environmentKey("other-environment");
	await runUntil(() => !!enabled(otherKey));
	assert.notEqual(enabled(otherKey), 123);
	assert.equal(
		queues.prepare("SELECT count(*) AS n FROM items WHERE env=?").get(otherKey)
			.n,
		0,
	);
	assert.equal(
		queues
			.prepare("SELECT count(*) AS n FROM cursors WHERE env=?")
			.get(otherKey).n,
		0,
	);
});
