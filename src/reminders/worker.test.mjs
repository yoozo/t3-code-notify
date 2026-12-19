import assert from "node:assert/strict";
import test from "node:test";
import { AuthorizationError } from "../../dist/config.js";
import { work } from "../../dist/reminders/worker.js";
import { ReminderStore } from "../../dist/storage/reminders.js";

test("a rejected channel releases its backlog and skips remaining checks without blocking another channel", async () => {
  const queue = new ReminderStore(["broken", "working"], 0);
  const add = (id) => ({
    add: {
      threadId: "one",
      kind: "run",
      id,
      category: "result",
      occurredAt: 1,
      dueAt: 2,
    },
  });
  queue.apply([add("a"), add("b")]);
  const checked = [];
  const sent = [];
  const stop = new AbortController();
  await work({
    queue,
    snapshots: { list: async () => [], read: async () => [] },
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(2000)]),
    rules: [
      {
        kind: "run",
        events: [],
        check: async (item) => {
          checked.push(item.id);
          return { category: "result", occurredAt: 1, session: item.id };
        },
      },
    ],
    send: async (channel, notice) => {
      if (channel === "broken") return "rejected";
      sent.push(notice.session);
      if (notice.session === "b") stop.abort();
      return "confirmed";
    },
  });
  assert.deepEqual(sent, ["a", "b"]);
  assert.deepEqual(checked, ["a", "a", "b"]);
  queue.apply([add("a"), add("b"), add("c")]);
  assert.equal(queue.pendingCount, 1);
  assert.equal(queue.due(3)[0].channel, "working");
});

test("permanent authorization failures escape poll, recovery, recheck and send retries", async () => {
  for (const stage of ["poll", "recovery", "snapshot", "check", "send"]) {
    const error = new AuthorizationError("重新运行 configure");
    const queue = new ReminderStore(["slack"], 0);
    queue.applyPage("runs", null, "start", [
      {
        add: {
          kind: "run",
          id: "r",
          threadId: "t",
          category: "result",
          occurredAt: 1,
          dueAt: 1,
        },
      },
    ]);
    let sends = 0;
    await assert.rejects(
      work({
        queue,
        signal: AbortSignal.timeout(2000),
        rules: [
          {
            kind: "run",
            events: ["runs"],
            decode: () => undefined,
            check: async () => {
              if (stage === "check") throw error;
              // Recovery can reject while the ordinary check is still in flight.
              if (stage === "recovery")
                await new Promise((resolve) => setImmediate(resolve));
              return { category: "result", occurredAt: 1 };
            },
          },
        ],
        poll: async () => {
          if (stage === "poll") throw error;
          return {
            events: [],
            cursor: "next",
            hasMore: false,
            truncated: false,
            nextPollMs: 10,
          };
        },
        snapshots: {
          list: async () => {
            if (stage === "recovery") throw error;
            return ["t"];
          },
          read: async () => {
            if (stage === "snapshot") throw error;
            return [];
          },
        },
        send: async () => {
          sends++;
          if (stage === "send") throw error;
          return "confirmed";
        },
      }),
      (caught) => caught === error,
    );
    assert.equal(sends, stage === "send" ? 1 : 0, stage);
  }
});
