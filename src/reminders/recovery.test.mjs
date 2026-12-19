import assert from "node:assert/strict";
import test from "node:test";
import { createRecovery } from "../../dist/reminders/recovery.js";
import { ReminderStore } from "../../dist/storage/reminders.js";

test("empty snapshots wake the scheduler once and a new gap bypasses recovery backoff", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const reads = [];
  let wakes = 0;
  let offline = true;
  const recovery = createRecovery(
    {
      list: async () => ["empty", "missing"],
      read: async (id) => {
        reads.push(id);
        if (offline && id === "missing") throw Error("offline");
        return [];
      },
    },
    new ReminderStore(["slack"], 0),
    new AbortController().signal,
    () => wakes++,
  );
  async function scan() {
    recovery.startIfDue();
    await new Promise((resolve) => setImmediate(resolve));
    recovery.throwIfFailed();
  }
  await scan();
  assert.equal(wakes, 1);
  assert.equal(recovery.nextDue(), 2000);
  t.mock.timers.tick(1000);
  await scan();
  assert.equal(recovery.nextDue(), 4000);
  assert.deepEqual(reads, ["empty", "missing", "missing"]);
  offline = false;
  recovery.observe([], true);
  await scan();
  assert.deepEqual(reads.slice(3), ["empty", "missing"]);
  assert.equal(recovery.nextDue(), Infinity);
  await recovery.stop();
});
