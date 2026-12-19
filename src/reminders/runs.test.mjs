import assert from "node:assert/strict";
import test from "node:test";
import { checkBackgroundWork } from "../../dist/reminders/runs.js";

test("one Gemini prompt with two background wakes only releases its final result", () => {
  const thread = {
    id: "t",
    latestUserAuthoredMessageAt: 1,
    latestRunId: "first",
    pendingBackgroundTasks: [{ kind: "command" }],
  };
  assert.equal(checkBackgroundWork(thread, "first", 10), "wait");
  const second = {
    ...thread,
    latestRunBackgroundWake: true,
    latestRunId: "second",
    latestRunRequestedAt: 20,
  };
  assert.equal(checkBackgroundWork(second, "first", 10), "cancel");
  assert.equal(checkBackgroundWork(second, "second", 25), "wait");
  const final = {
    ...second,
    pendingBackgroundTasks: [],
    latestRunId: "final",
    latestRunRequestedAt: 30,
  };
  assert.equal(
    checkBackgroundWork({ ...final, activeRunId: "final" }, "second", 25),
    "cancel",
  );
  assert.deepEqual(
    [
      ["first", 10],
      ["second", 25],
      ["final", 40],
    ].filter(([id, time]) => !checkBackgroundWork(final, id, time)),
    [["final", 40]],
  );
});

test("a task that finishes without a wake releases the original result; monitors and separate prompts do not block it", () => {
  const thread = { id: "t", latestRunId: "first" };
  assert.equal(
    checkBackgroundWork(
      { ...thread, pendingBackgroundTasks: [{ kind: "background_task" }] },
      "first",
      10,
    ),
    "wait",
  );
  assert.equal(
    checkBackgroundWork({ ...thread, pendingBackgroundTasks: [] }, "first", 10),
    undefined,
  );
  assert.equal(
    checkBackgroundWork(
      { ...thread, pendingBackgroundTasks: [{ kind: "monitor" }] },
      "first",
      10,
    ),
    undefined,
  );
  assert.equal(
    checkBackgroundWork(
      {
        ...thread,
        latestUserAuthoredMessageAt: 15,
        latestRunBackgroundWake: true,
        latestRunId: "other",
        latestRunRequestedAt: 20,
      },
      "first",
      10,
    ),
    undefined,
  );
});
