import assert from "node:assert/strict";
import test from "node:test";
import { requestRules } from "../../dist/reminders/requests.js";
import { runRules } from "../../dist/reminders/runs.js";
import { work } from "../../dist/reminders/worker.js";
import { ReminderStore } from "../../dist/storage/reminders.js";

test("mixed pages advance cursors and recover a missing result without reviving a resolved request", async () => {
  const queue = new ReminderStore(["slack"], 0);
  const config = { resultDelaySeconds: 10, inputDelaySeconds: 10 };
  const threadId = "one";
  const occurredAt = new Date(Date.now() + 60000).toISOString();
  const input = {
    threadId,
    occurredAt,
    kind: "approval",
    requestId: "pending",
  };
  const resolved = {
    ...input,
    requestId: "done",
    type: "thread.input_resolved",
    resolution: "resolved",
  };
  const pages = {
    "thread.run_settled": [
      {
        data: {
          type: "thread.run_settled",
          threadId,
          occurredAt,
          runId: "first",
        },
      },
      { data: {} },
      {
        data: {
          type: "thread.run_settled",
          threadId,
          occurredAt,
          runId: "last",
        },
      },
    ],
    "thread.needs_input": [
      { data: resolved },
      { data: { ...input, type: "thread.needs_input" } },
      { data: { ...input, requestId: "done", type: "thread.needs_input" } },
    ],
    "thread.input_resolved": [null, { data: resolved }],
  };
  const stop = new AbortController();
  const snapshotsRead = [];
  await work({
    queue,
    rules: [runRules(config, true), requestRules(config)],
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(2000)]),
    poll: async (name, cursor) => ({
      events: cursor ? pages[name] : [],
      cursor: cursor ? "next" : "start",
      hasMore: !cursor,
      truncated: false,
      nextPollMs: 60000,
    }),
    snapshots: {
      list: async () => [],
      read: async (id) => {
        snapshotsRead.push(id);
        setImmediate(() => stop.abort());
        const at = Date.parse(occurredAt);
        return [
          {
            add: {
              kind: "run",
              id: "missing",
              threadId: id,
              category: "result",
              occurredAt: at,
              dueAt: at,
            },
          },
          {
            add: {
              kind: "request",
              id: "done",
              threadId: id,
              category: "approval",
              occurredAt: at,
              dueAt: at,
            },
          },
        ];
      },
    },
  });
  for (const name of Object.keys(pages))
    assert.equal(queue.cursor(name), "next");
  assert.deepEqual(snapshotsRead, ["one"]);
  assert.deepEqual(
    queue
      .due(Number.MAX_SAFE_INTEGER)
      .map((item) => item.id)
      .sort(),
    ["first", "last", "missing", "pending"],
  );
});

test("partial recovery retries only the missing snapshot and delivers each result once", async () => {
  const reads = [];
  const sent = [];
  const stop = new AbortController();
  await work({
    queue: new ReminderStore(["slack"], 0),
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(4000)]),
    rules: [
      {
        kind: "run",
        events: [],
        check: async (item) => ({
          category: "result",
          session: item.threadId,
          occurredAt: 1,
        }),
      },
    ],
    snapshots: {
      list: async () => ["available", "offline"],
      read: async (id) => {
        reads.push(id);
        if (id === "offline" && reads.length === 2) throw Error("offline");
        return [
          {
            add: {
              kind: "run",
              threadId: id,
              id: "r",
              occurredAt: 1,
              dueAt: 1,
              category: "result",
            },
          },
        ];
      },
    },
    send: async (_channel, notice) => {
      sent.push(notice.session);
      if (sent.length === 2) stop.abort();
      return "confirmed";
    },
  });
  assert.deepEqual(reads, ["available", "offline", "offline"]);
  assert.deepEqual(sent, ["available", "offline"]);
});

test("a gap arriving during a slow snapshot starts a fresh pass after it finishes", async () => {
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]);
  const sent = [];
  let release;
  const firstRead = new Promise((resolve) => {
    release = resolve;
    signal.addEventListener("abort", resolve, { once: true });
  });
  let reads = 0;
  await work({
    queue: new ReminderStore(["slack"], 0),
    signal,
    rules: [
      {
        kind: "run",
        events: ["runs"],
        check: async (item) => ({
          category: "result",
          session: item.id,
          occurredAt: 1,
        }),
      },
    ],
    poll: async (_name, cursor) => {
      if (cursor) setImmediate(release);
      return {
        events: [],
        cursor: "next",
        hasMore: !cursor,
        truncated: !!cursor,
        nextPollMs: 60000,
      };
    },
    snapshots: {
      list: async () => ["one"],
      read: async (id) => {
        if (++reads === 1) {
          await firstRead;
          return [];
        }
        return [
          {
            add: {
              kind: "run",
              threadId: id,
              id: "missed",
              occurredAt: 1,
              dueAt: 1,
              category: "result",
            },
          },
        ];
      },
    },
    send: async (_channel, notice) => {
      sent.push(notice.session);
      stop.abort();
      return "confirmed";
    },
  });
  assert.deepEqual(sent, ["missed"]);
});
