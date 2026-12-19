import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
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
function worker(ids = ["1"]) {
  const queue = new ReminderStore(["slack"], 0);
  const item = {
    threadId: "one",
    kind: "run",
    occurredAt: 10,
    dueAt: 20,
    category: "result",
  };
  queue.apply(ids.map((id) => ({ add: { ...item, id } })));

  return async (check, afterSend, duration = 4000) => {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), duration);
    try {
      await work({
        queue,
        rules: [
          {
            kind: "run",
            events: [],
            check: async ({ id, occurredAt }) =>
              (await check()) === "send"
                ? { category: "result", occurredAt, session: id }
                : "cancel",
          },
        ],
        snapshots: { list: async () => [], read: async () => [] },
        signal: stop.signal,
        send: async (_channel, notice) => {
          const result = await sendSlack(
            "https://hooks.slack.com/services/T123/B123/PRIVATE-WEBHOOK",
            notice.session,
          );
          await afterSend?.(stop);
          return result;
        },
      });
    } finally {
      clearTimeout(timer);
    }
  };
}

test("429 pauses the channel and the next POST waits for Retry-After and a fresh check", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10000 });
  const times = [];
  let checks = 0;
  await receiver(t, (req, res) => {
    assert.equal(req.method, "POST");
    times.push(Date.now());
    if (times.length === 1) res.writeHead(429, { "Retry-After": "2" }).end();
    else res.end("ok");
  });
  const start = worker();
  const check = async () => {
    checks++;
    return "send";
  };
  await start(check, (s) => s.abort());
  t.mock.timers.tick(1999);
  await start(check, undefined, 15);
  assert.equal(checks, 1);
  assert.equal(times.length, 1);
  t.mock.timers.tick(1);
  await start(check, (s) => s.abort());
  assert.equal(checks, 2);
  assert.equal(times.length, 2);
  assert.ok(times[1] - times[0] >= 2000, "retried before Retry-After elapsed");
});

test("invalid_payload drops only the malformed message and keeps the channel usable", async (t) => {
  const messages = [];
  await receiver(t, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { text } = JSON.parse(body);
    messages.push(text);
    if (text === "bad") res.writeHead(400).end("invalid_payload");
    else res.end("ok");
  });
  const start = worker(["bad", "good"]);
  await start(
    async () => "send",
    (stop) => {
      if (messages.length === 2) stop.abort();
    },
    1500,
  );
  assert.deepEqual(messages, ["bad", "good"]);
});

test("explicit permanent refusal pauses delivery for the session", async (t) => {
  let posts = 0;
  await receiver(t, (req, res) => {
    assert.equal(req.method, "POST");
    posts++;
    if (posts === 1) res.writeHead(403).end("action_prohibited");
    else res.end("ok");
  });
  const start = worker();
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
  const start = worker();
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

test("receiver drops the receipt after reading the POST and the same session sends no duplicate", async (t) => {
  let posts = 0;
  await receiver(t, async (req, res) => {
    assert.equal(req.method, "POST");
    for await (const _chunk of req) {
    }
    posts++;
    res.destroy();
  });
  const start = worker();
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

test("a limited channel retries independently and another channel gets only one message", async () => {
  const deliveries = [];
  const queue = new ReminderStore(["first", "second"], 0);
  const item = {
    threadId: "one",
    kind: "run",
    id: "1",
    occurredAt: 10,
    dueAt: 20,
    category: "result",
  };
  const retryAt = Date.now() + 300;

  queue.apply([{ add: item }]);
  async function deliver(queue, restart) {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 3000);
    try {
      await work({
        queue,
        signal: stop.signal,
        rules: [
          {
            kind: "run",
            events: [],
            check: async () => ({ category: "result", occurredAt: 10 }),
          },
        ],
        snapshots: { list: async () => [], read: async () => [] },
        send: async (channel) => {
          deliveries.push(channel);
          if (!restart && channel === "first") return { retryAt };
          stop.abort();
          return "confirmed";
        },
      });
    } finally {
      clearTimeout(timer);
    }
  }
  await deliver(queue, false);
  assert.deepEqual(deliveries, ["first", "second"]);

  queue.apply([{ add: item }]);
  assert.deepEqual(queue.due(retryAt - 1), []);
  assert.deepEqual(
    queue.due(retryAt).map((r) => r.channel),
    ["first"],
  );
  await deliver(queue, true);
  assert.deepEqual(deliveries, ["first", "second", "first"]);
});
