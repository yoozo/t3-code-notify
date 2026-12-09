import assert from "node:assert/strict";
import test from "node:test";
import { AuthorizationError } from "../../dist/config.js";
import { checkAuthorization } from "../../dist/t3/client.js";
import { work } from "../../dist/reminders/worker.js";
import { ReminderStore } from "../../dist/storage/reminders.js";

test("expired authorization stops before polling or sending, even without queued reminders", async () => {
  for (const field of ["stateExpiresAt", "eventsExpiresAt"]) {
    let calls = 0;
    await assert.rejects(
      work({
        queue: new ReminderStore(["slack"], 0),
        rules: [],
        signal: AbortSignal.timeout(1000),
        checkAuthorization: () =>
          checkAuthorization({ [field]: "2000-01-01T00:00:00Z" }),
        poll: async () => {
          calls++;
        },
        send: async () => {
          calls++;
        },
        recover: async () => true,
      }),
      /授权已过期/,
    );
    assert.equal(calls, 0);
  }
});
test("permanent authorization failures escape poll, recovery, recheck and send retries", async () => {
  for (const stage of ["poll", "recovery", "check", "send"]) {
    const error = new AuthorizationError("重新运行 configure");
    const queue = new ReminderStore(["slack"], 0);
    queue.applyPage(
      "runs",
      null,
      "start",
      [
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
      ],
      false,
    );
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
              return stage === "recovery" ? "wait" : "send";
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
            nextPollMs: 60000,
          };
        },
        recover: async () => {
          if (stage === "recovery") throw error;
          return true;
        },
        send: async () => {
          sends++;
          if (stage === "send") throw error;
          return "confirmed";
        },
      }),
      (caught) => caught === error,
    );
    assert.equal(sends, stage === "send" ? 1 : 0);
  }
});
test("authorization expiring during polling is checked again before delivery", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const queue = new ReminderStore(["slack"], 0);
  queue.applyPage(
    "runs",
    null,
    "start",
    [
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
    ],
    false,
  );
  let sends = 0;
  await assert.rejects(
    work({
      queue,
      signal: AbortSignal.timeout(1000),
      checkAuthorization: () =>
        checkAuthorization({ stateExpiresAt: new Date(2000).toISOString() }),
      rules: [
        {
          kind: "run",
          events: ["runs"],
          decode: () => undefined,
          check: async () => "send",
        },
      ],
      poll: async () => {
        t.mock.timers.tick(1000);
        return {
          events: [],
          cursor: "next",
          hasMore: false,
          truncated: false,
          nextPollMs: 60000,
        };
      },
      recover: async () => true,
      send: async () => {
        sends++;
        return "confirmed";
      },
    }),
    /授权已过期/,
  );
  assert.equal(sends, 0);
});
