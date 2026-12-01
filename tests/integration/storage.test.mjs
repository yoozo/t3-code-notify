import assert from "node:assert/strict";
import test from "node:test";
import { ReminderStore } from "../../dist/storage/reminders.js";

test("a fresh process lifetime drops deadlines and cursors and ignores older events of both kinds", () => {
  const item = {
    kind: "request",
    threadId: "one",
    id: "input",
    occurredAt: 110,
    dueAt: 160,
    category: "approval",
  };
  const first = new ReminderStore(["slack"], 100);
  first.applyPage("input", null, "cursor", [{ add: item }], false);
  assert.equal(first.nextDue(), 160);
  const restarted = new ReminderStore(["slack"], 150);
  assert.equal(restarted.nextDue(), Infinity);
  assert.equal(restarted.cursor("input"), null);
  restarted.applyPage(
    "input",
    null,
    "new",
    [{ add: item }, { add: { ...item, kind: "run" } }],
    false,
  );
  assert.deepEqual(restarted.due(200), []);
});

test("a resolved request cannot be requeued by an older pending snapshot", () => {
  const queue = new ReminderStore(["slack"], 100);
  const item = {
    kind: "request",
    threadId: "one",
    id: "input",
    occurredAt: 110,
    dueAt: 160,
    category: "approval",
  };
  queue.applyPage("input", null, "one", [{ add: item }], false);
  queue.recordSnapshot(1, "one", [{ cancel: item }]);
  queue.applyPage("input", "one", "two", [{ add: item }], false);
  assert.deepEqual(queue.due(200), []);
});
