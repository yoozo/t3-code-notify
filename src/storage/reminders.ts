import { eventFilter } from "../t3/client.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { dataPath, type Config } from "../config.js";
import { DatabaseSync } from "node:sqlite";
import type { Change, ItemId, Reminder } from "../reminders/worker.js";

// A change of event filter starts an independent cursor stream.
const filter = JSON.stringify(eventFilter);
const identity = "env=? AND threadId=? AND kind=? AND id=? AND channel='slack'";

export function queuePath() {
	return join(dataPath(), "reminders.sqlite3");
}
export function environmentKey(id: string) {
	return `environment:${id}`;
}
function readQueue<T>(read: (db: DatabaseSync) => T) {
	if (!existsSync(queuePath())) return;
	const db = new DatabaseSync(queuePath(), { readOnly: true, timeout: 3000 });
	try {
		return read(db);
	} finally {
		db.close();
	}
}
export function hasLegacyQueue(origin: string) {
	return readQueue(
		(db) => !!db.prepare("SELECT 1 FROM environments WHERE env=?").get(origin),
	);
}
export function deliveryWarning(config: Config, revision: number) {
	const env = config.environmentId
		? environmentKey(config.environmentId)
		: config.origin;
	const blocked = readQueue((db) => {
		const key = db.prepare("SELECT 1 FROM environments WHERE env=?").get(env)
			? env
			: (config.legacyOrigin ?? env);
		return db
			.prepare("SELECT blockedRevision FROM slack_limits WHERE env=?")
			.get(key)?.blockedRevision;
	});
	if (typeof blocked !== "number") return;
	return blocked === revision
		? "Slack 已明确拒收，提醒已暂停。请修复频道或 Webhook，运行 configure 并重启 run（后台请依次运行 service disable 和 service enable）。"
		: "Slack 拒收后已保存新配置，请重启 run（后台请依次运行 service disable 和 service enable）。";
}

export class ReminderStore {
	private db: DatabaseSync;
	readonly enabledAt: number;
	constructor(
		path: string,
		private env: string,
		now = Date.now(),
		private configRevision = 0,
		legacyOrigin?: string,
	) {
		this.db = new DatabaseSync(path);
		this.db.exec(`
   PRAGMA busy_timeout=3000;
   PRAGMA synchronous=FULL;
   CREATE TABLE IF NOT EXISTS environments(env TEXT PRIMARY KEY, enabled INTEGER NOT NULL, scan INTEGER NOT NULL DEFAULT 1, discovered INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE IF NOT EXISTS slack_limits(env TEXT PRIMARY KEY, until INTEGER NOT NULL, blockedRevision INTEGER);
   CREATE TABLE IF NOT EXISTS cursors(env TEXT, name TEXT, filter TEXT, cursor TEXT, PRIMARY KEY(env,name,filter));
   CREATE TABLE IF NOT EXISTS items(env TEXT, threadId TEXT, kind TEXT, id TEXT, channel TEXT,
     occurredAt INTEGER, dueAt INTEGER, label TEXT, next INTEGER, state TEXT NOT NULL, attempt TEXT,
     PRIMARY KEY(env,threadId,kind,id,channel));
   CREATE TABLE IF NOT EXISTS threads(env TEXT, id TEXT, scanned INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(env,id));
   CREATE INDEX IF NOT EXISTS next_item ON items(env,state,next);
  `);
		this.transaction(() => {
			if (
				legacyOrigin &&
				!this.db.prepare("SELECT 1 FROM environments WHERE env=?").get(env)
			) {
				for (const table of [
					"environments",
					"items",
					"threads",
					"cursors",
					"slack_limits",
				])
					this.db
						.prepare(`UPDATE ${table} SET env=? WHERE env=?`)
						.run(env, legacyOrigin);
			}
			this.db
				.prepare("INSERT OR IGNORE INTO environments(env,enabled) VALUES(?,?)")
				.run(env, now);
			this.db
				.prepare("DELETE FROM slack_limits WHERE env=? AND blockedRevision < ?")
				.run(env, configRevision);
		});
		this.enabledAt = Number(
			this.db.prepare("SELECT enabled FROM environments WHERE env=?").get(env)
				?.enabled,
		);
	}
	close() {
		this.db.close();
	}
	private transaction<T>(fn: () => T): T {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const value = fn();
			this.db.exec("COMMIT");
			return value;
		} catch (e) {
			this.db.exec("ROLLBACK");
			throw e;
		}
	}
	cursor(name: string): string | null {
		const row = this.db
			.prepare("SELECT cursor FROM cursors WHERE env=? AND name=? AND filter=?")
			.get(this.env, name, filter);
		return (row?.cursor as string | null) ?? null;
	}
	private apply(changes: Change[]) {
		const insert = this.db.prepare(
			"INSERT OR IGNORE INTO items(env,threadId,kind,id,channel,occurredAt,dueAt,label,next,state) VALUES(?,?,?,?,'slack',?,?,?,?,'pending')",
		);
		const remember = this.db.prepare(
			"INSERT OR IGNORE INTO threads(env,id) VALUES(?,?)",
		);
		for (const change of changes) {
			remember.run(
				this.env,
				("cancel" in change ? change.cancel : change.add).threadId,
			);
			if ("cancel" in change) {
				this.finish(change.cancel, "cancel");
				continue;
			}
			const r = change.add;
			if (r.kind === "run" && r.occurredAt < this.enabledAt) continue;
			insert.run(
				this.env,
				r.threadId,
				r.kind,
				r.id,
				r.occurredAt,
				r.dueAt,
				r.label,
				r.dueAt,
			);
		}
	}
	applyPage(
		name: string,
		expected: string | null,
		cursor: string | null,
		changes: Change[],
		rescan: boolean,
	) {
		return this.transaction(() => {
			if (this.cursor(name) !== expected) return false;
			this.apply(changes);
			this.db
				.prepare("INSERT OR REPLACE INTO cursors VALUES(?,?,?,?)")
				.run(this.env, name, filter, cursor);
			if (rescan) this.requestScan();
			return true;
		});
	}
	scanState() {
		const row = this.db
			.prepare("SELECT scan,discovered FROM environments WHERE env=?")
			.get(this.env);
		if (!row) throw new Error("Missing reminder environment");
		return {
			generation: Number(row.scan),
			discover: row.scan !== row.discovered,
		};
	}
	recordDiscovery(generation: number, ids: string[]) {
		this.transaction(() => {
			const insert = this.db.prepare(
				"INSERT OR IGNORE INTO threads(env,id) VALUES(?,?)",
			);
			for (const id of ids) insert.run(this.env, id);
			this.db
				.prepare("UPDATE environments SET discovered=? WHERE env=? AND scan=?")
				.run(generation, this.env, generation);
		});
	}
	outstanding(generation: number) {
		return this.db
			.prepare("SELECT id FROM threads WHERE env=? AND scanned<?")
			.all(this.env, generation)
			.map((row) => String(row.id));
	}
	recordSnapshot(generation: number, id: string, changes: Change[]) {
		this.transaction(() => {
			this.apply(changes);
			this.db
				.prepare(
					"UPDATE threads SET scanned=MAX(scanned,?) WHERE env=? AND id=?",
				)
				.run(generation, this.env, id);
		});
	}
	wakeOverdue() {
		this.db
			.prepare(
				"UPDATE items SET next=dueAt WHERE env=? AND state='pending' AND attempt IS NULL AND next>dueAt",
			)
			.run(this.env);
	}
	requestScan() {
		this.db
			.prepare("UPDATE environments SET scan=scan+1 WHERE env=?")
			.run(this.env);
	}
	private slackAvailableAt() {
		const row = this.db
			.prepare("SELECT until,blockedRevision FROM slack_limits WHERE env=?")
			.get(this.env);
		return row?.blockedRevision === this.configRevision
			? Infinity
			: Number(row?.until ?? 0);
	}
	due(now: number): Reminder[] {
		if (this.slackAvailableAt() > now) return [];
		return this.db
			.prepare(
				"SELECT threadId,kind,id,occurredAt,dueAt,label FROM items WHERE env=? AND state='pending' AND next<=? ORDER BY next",
			)
			.all(this.env, now)
			.map((row) => ({ ...row }) as Reminder);
	}
	nextDue() {
		const time = this.db
			.prepare(
				"SELECT MIN(next) AS time FROM items WHERE env=? AND state='pending'",
			)
			.get(this.env)?.time;
		return time == null
			? Infinity
			: Math.max(Number(time), this.slackAvailableAt());
	}
	// The delivery worker can commit its exclusive attempt before contacting the channel.
	reserveAttempt(item: ItemId, attemptId: string, now: number) {
		if (this.slackAvailableAt() > now) return false;
		return (
			this.db
				.prepare(
					`UPDATE items SET state='sending',attempt=? WHERE ${identity} AND state='pending' AND next<=?`,
				)
				.run(attemptId, this.env, item.threadId, item.kind, item.id, now)
				.changes === 1
		);
	}
	recoverAttempts() {
		this.db
			.prepare(
				"UPDATE items SET state='unknown' WHERE env=? AND state IN ('sending','sending_cancelled')",
			)
			.run(this.env);
	}
	completeAttempt(
		item: ItemId,
		attemptId: string,
		state: "confirmed" | "unknown" | "pending",
		next: number,
		pause?: "limited" | "rejected",
	) {
		this.transaction(() => {
			const result = this.db
				.prepare(
					`UPDATE items SET state=CASE WHEN state='sending_cancelled' AND ?='pending' THEN 'cancel' ELSE ? END,
					 next=? WHERE ${identity} AND state IN ('sending','sending_cancelled') AND attempt=?`,
				)
				.run(
					state,
					state,
					next,
					this.env,
					item.threadId,
					item.kind,
					item.id,
					attemptId,
				);
			if (result.changes && pause)
				this.db
					.prepare("INSERT OR REPLACE INTO slack_limits VALUES(?,?,?)")
					.run(
						this.env,
						pause === "limited" ? next : 0,
						pause === "rejected" ? this.configRevision : null,
					);
		});
	}
	defer(item: ItemId, until: number) {
		this.db
			.prepare(`UPDATE items SET next=? WHERE ${identity} AND state='pending'`)
			.run(until, this.env, item.threadId, item.kind, item.id);
	}
	finish(item: ItemId, reason: "cancel" | "confirmed" | "unknown") {
		this.db
			.prepare(`INSERT INTO items(env,threadId,kind,id,channel,state) VALUES(?,?,?,?,'slack',?)
    ON CONFLICT(env,threadId,kind,id,channel) DO UPDATE SET state=CASE WHEN items.state='sending' THEN 'sending_cancelled' ELSE excluded.state END
    WHERE items.state='pending' OR (items.state='sending' AND excluded.state='cancel')`)
			.run(this.env, item.threadId, item.kind, item.id, reason);
	}
}
