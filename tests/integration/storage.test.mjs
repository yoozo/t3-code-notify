import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ReminderStore } from "../../dist/storage/reminders.js";

test("a restarted worker resumes the committed cursor, original deadline and terminal decision", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "notify-queue-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const open = () =>
		new ReminderStore(join(dir, "queue.sqlite3"), "local", 100);
	const item = {
		kind: "run",
		id: "second",
		threadId: "one",
		occurredAt: 110,
		dueAt: 210,
		label: "result",
	};
	let q = open();
	q.applyPage("runs", null, "first", [{ add: item }], false);
	q.close();
	q = open();
	try {
		assert.equal(q.cursor("runs"), "first");
		q.applyPage("runs", null, "stale", [{ cancel: item }], true);
		assert.equal(q.cursor("runs"), "first");
		assert.deepEqual(q.due(209), []);
		assert.deepEqual(q.due(210), [item]);
		q.finish(item, "unknown");
		q.applyPage("runs", "first", "second", [{ add: item }], false);
		assert.deepEqual(q.due(999), []);
	} finally {
		q.close();
	}
});

test("an unapplied page keeps its cursor and items together; only one due reservation succeeds", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "notify-page-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const path = join(dir, "queue.sqlite3");
	const a = new ReminderStore(path, "local", 100);
	const b = new ReminderStore(path, "local", 120);
	t.after(() => {
		a.close();
		b.close();
	});
	const item = {
		kind: "request",
		threadId: "one",
		id: "input",
		occurredAt: 50,
		dueAt: 150,
		label: "approval",
	};
	assert.throws(() =>
		a.applyPage(
			"input",
			null,
			"new",
			[{ add: item }, { add: { ...item, id: undefined } }],
			true,
		),
	);
	assert.equal(b.cursor("input"), null);
	assert.deepEqual(b.due(200), []);
	a.applyPage("input", null, "new", [{ add: item }], true);
	assert.equal(a.reserveAttempt(item, "attempt-before-due", 149), false);
	assert.equal(b.reserveAttempt(item, "first", 150), true);
	assert.equal(a.reserveAttempt(item, "duplicate", 160), false);
	assert.deepEqual(a.due(200), []);
});

test("a resolved request discovered during a refused attempt stays cancelled", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "notify-resolved-"));
	const store = new ReminderStore(join(dir, "queue.sqlite3"), "local", 0);
	t.after(async () => {
		store.close();
		await rm(dir, { recursive: true, force: true });
	});
	const item = {
		kind: "request",
		threadId: "one",
		id: "approval",
		occurredAt: 10,
		dueAt: 20,
		label: "approval",
	};
	store.applyPage("input", null, "one", [{ add: item }], false);
	assert.ok(store.reserveAttempt(item, "first", 20));
	store.recordSnapshot(1, "one", [{ cancel: item }]);
	store.completeAttempt(item, "first", "pending", 100);
	store.applyPage("input", "one", "two", [{ add: item }], false);
	assert.deepEqual(store.due(100), []);
});
