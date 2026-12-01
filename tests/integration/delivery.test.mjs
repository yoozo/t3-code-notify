import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import "../fixtures/slack-loopback.mjs";
import { sendSlack } from "../../dist/channels/slack.js";
import { work } from "../../dist/reminders/worker.js";
import { ReminderStore } from "../../dist/storage/reminders.js";

async function receiver(t, handler) {
	const server = createServer(handler);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	process.env.TEST_RECEIVER = `http://127.0.0.1:${server.address().port}`;
	t.after(() => server.close());
	return server;
}
async function worker(t) {
	const dir = await mkdtemp(join(tmpdir(), "notify-delivery-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const open = (revision = 1) =>
		new ReminderStore(join(dir, "queue.db"), "local", 0, revision);
	const item = {
		threadId: "one",
		kind: "run",
		id: "1",
		occurredAt: 10,
		dueAt: 20,
		label: "result",
	};
	const seed = open();
	seed.applyPage("runs", null, "1", [{ add: item }], false);
	seed.close();
	return async (check, afterSend, duration = 4000, revision = 1) => {
		const queue = open(revision);
		const stop = new AbortController();
		const timer = setTimeout(() => stop.abort(), duration);
		try {
			await work({
				queue,
				rules: [{ kind: "run", events: [], check, decode: () => undefined }],
				recover: async () => true,
				signal: stop.signal,
				send: async () => {
					const result = await sendSlack(
						"https://hooks.slack.com/services/T123/B123/PRIVATE-WEBHOOK",
						"test",
					);
					await afterSend?.(stop);
					return result;
				},
			});
		} finally {
			clearTimeout(timer);
			queue.close();
		}
	};
}

test("429 survives restart and the next POST waits for Retry-After and a fresh check", async (t) => {
	const times = [];
	let checks = 0;
	await receiver(t, (req, res) => {
		assert.equal(req.method, "POST");
		times.push(Date.now());
		if (times.length === 1) res.writeHead(429, { "Retry-After": "2" }).end();
		else res.end("ok");
	});
	const start = await worker(t);
	const check = async () => {
		checks++;
		return "send";
	};
	await start(check, (s) => s.abort());
	await start(check, (s) => s.abort());
	assert.equal(checks, 2);
	assert.equal(times.length, 2);
	assert.ok(times[1] - times[0] >= 2000, "retried before Retry-After elapsed");
});

test("explicit permanent refusal pauses delivery across restart until configuration is repaired", async (t) => {
	let posts = 0;
	await receiver(t, (req, res) => {
		assert.equal(req.method, "POST");
		posts++;
		if (posts === 1) res.writeHead(403).end("action_prohibited");
		else res.end("ok");
	});
	const start = await worker(t);
	await start(
		async () => "send",
		(s) => s.abort(),
	);
	await start(
		async () => "send",
		(s) => s.abort(),
		1250,
	);
	assert.equal(posts, 1);
	await start(
		async () => "send",
		(s) => s.abort(),
		4000,
		2,
	);
	assert.equal(posts, 2);
});

test("after connection refusal the retry sees the read result and cancels with zero POSTs", async (t) => {
	let posts = 0,
		attempts = 0,
		checks = 0,
		read = false;
	const server = await receiver(t, (_req, res) => {
		posts++;
		res.end("ok");
	});
	const { port } = server.address();
	await new Promise((resolve) => server.close(resolve));
	const start = await worker(t);
	await start(
		async () => {
			checks++;
			return read ? "cancel" : "send";
		},
		async () => {
			attempts++;
			if (attempts === 1) {
				read = true;
				server.listen(port, "127.0.0.1");
				await once(server, "listening");
			}
		},
		1600,
	);
	assert.equal(checks, 2);
	assert.equal(attempts, 1);
	assert.equal(posts, 0);
	await start(
		async () => "send",
		(s) => s.abort(),
		100,
	);
	assert.equal(posts, 0);
});

test("receiver drops the receipt after reading the POST and restart sends no duplicate", async (t) => {
	let posts = 0;
	await receiver(t, async (req, res) => {
		assert.equal(req.method, "POST");
		for await (const _chunk of req) {
		}
		posts++;
		res.destroy();
	});
	const start = await worker(t);
	await start(
		async () => "send",
		(s) => s.abort(),
	);
	await start(
		async () => "send",
		(s) => s.abort(),
		1200,
	);
	assert.equal(posts, 1);
});
