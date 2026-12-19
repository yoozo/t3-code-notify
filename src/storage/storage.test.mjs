import assert from "node:assert/strict";
import test from "node:test";
import { ReminderStore } from "../../dist/storage/reminders.js";

test("unknown status backs off per reminder, reconnect wakes it without overriding Retry-After", () => {
  const queue = new ReminderStore(["slack", "other"], 0);
  const add = {
    threadId: "one",
    kind: "run",
    id: "first",
    occurredAt: 1,
    dueAt: 100,
    category: "result",
  };
  queue.apply([{ add }]);
  const [slack, other] = queue.due(100);
  queue.settle(other, { retryAt: 120000 }, 100);
  let now = 100;
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    queue.settle(slack, "wait", now);
    queue.apply([{ add }]);
    assert.equal(queue.nextDue(), now + delay);
    now += delay;
    assert.deepEqual(queue.due(now), [slack]);
  }
  queue.settle(slack, "wait", now);
  queue.apply([{ add: { ...add, id: "later", dueAt: now + 5000 } }]);
  assert.equal(queue.nextDue(), now + 5000);
  queue.wakeOverdue();
  assert.deepEqual(queue.due(now), [slack]);
  queue.settle(slack, "wait", now);
  assert.equal(queue.nextDue(), now + 1000);
});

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
  first.applyPage("input", null, "cursor", [{ add: item }]);
  assert.equal(first.nextDue(), 160);
  const restarted = new ReminderStore(["slack"], 150);
  assert.equal(restarted.nextDue(), Infinity);
  assert.equal(restarted.cursor("input"), null);
  restarted.applyPage("input", null, "new", [
    { add: item },
    { add: { ...item, kind: "run" } },
  ]);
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
  queue.applyPage("input", null, "one", [{ add: item }]);
  queue.apply([{ cancel: item }]);
  queue.applyPage("input", "one", "two", [{ add: item }]);
  assert.deepEqual(queue.due(200), []);
});
