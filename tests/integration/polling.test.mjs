import assert from "node:assert/strict";
import test from "node:test";
import { requestRules } from "../../dist/reminders/requests.js";
import { runRules } from "../../dist/reminders/runs.js";
import { work } from "../../dist/reminders/worker.js";
import { ReminderStore } from "../../dist/storage/reminders.js";

test("mixed poll pages commit valid entries, advance all cursors and request recovery for each gap", async () => {
  const queue = new ReminderStore(["slack"], 0);
  const initial = queue.scanState().generation;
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
  let recoveredGeneration;
  await work({
    queue,
    rules: [runRules(config), requestRules(config)],
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(2000)]),
    poll: async (name) => ({
      events: pages[name],
      cursor: "next",
      hasMore: false,
      truncated: false,
      nextPollMs: 60000,
    }),
    recover: async () => {
      recoveredGeneration = queue.scanState().generation;
      stop.abort();
      return true;
    },
  });
  for (const name of Object.keys(pages))
    assert.equal(queue.cursor(name), "next");
  assert.equal(recoveredGeneration, initial + 1 + Object.keys(pages).length);
  assert.deepEqual(
    queue
      .due(Number.MAX_SAFE_INTEGER)
      .map((item) => item.id)
      .sort(),
    ["first", "last", "pending"],
  );
});
