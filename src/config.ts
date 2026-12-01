import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import envPaths from "env-paths";
import { z } from "zod";

// Only messages created explicitly for display may reach stdout/stderr.
export class CliError extends Error {}

export const originSchema = z
	.url()
	.refine((value) => {
		const url = URL.parse(value);
		if (!url) return false;
		return (
			["http:", "https:"].includes(url.protocol) &&
			!url.username &&
			!url.password &&
			!url.search &&
			!url.hash &&
			url.pathname === "/"
		);
	})
	.transform((value) => new URL(value).origin);

const webhook = z.url().refine((value) => {
	const url = URL.parse(value);
	if (!url) return false;
	return (
		url.protocol === "https:" &&
		["hooks.slack.com", "hooks.slack-gov.com"].includes(url.hostname) &&
		!url.username &&
		!url.password &&
		!url.port &&
		!url.search &&
		!url.hash &&
		/^\/services\/[\w-]+\/[\w-]+\/[\w-]+$/.test(url.pathname)
	);
});
const token = z
	.string()
	.min(1)
	.max(16384)
	.regex(/^[\x21-\x7e]+$/);
const seconds = z.int().nonnegative();
export const defaults = { resultDelaySeconds: 300, inputDelaySeconds: 60 };
export const settingsSchema = z.strictObject({
	origin: originSchema,
	slackWebhook: webhook,
	resultDelaySeconds: seconds.default(defaults.resultDelaySeconds),
	inputDelaySeconds: seconds.default(defaults.inputDelaySeconds),
});
export const configSchema = settingsSchema
	.extend({
		stateToken: token,
		eventsToken: token,
		stateExpiresAt: z.iso.datetime().optional(),
		eventsExpiresAt: z.iso.datetime().optional(),
	})
	.refine((s) => s.stateToken !== s.eventsToken);
export type Config = z.infer<typeof configSchema>;

export function dataDirectory() {
	const dir =
		process.env.T3_NOTIFY_DATA_DIR ||
		envPaths("t3-code-notify", { suffix: "" }).data;
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return dir;
}
export function openStore() {
	const db = new DatabaseSync(join(dataDirectory(), "config.sqlite3"));
	db.exec(
		"PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, body TEXT NOT NULL)",
	);
	return db;
}
export function load(db: DatabaseSync) {
	const row = db.prepare("SELECT revision,body FROM config WHERE id=1").get();
	if (!row) return { revision: 0, config: undefined };
	return {
		revision: Number(row.revision),
		config: configSchema.parse(JSON.parse(String(row.body))),
	};
}
export function save(db: DatabaseSync, config: Config, revision: number) {
	const body = JSON.stringify(config);
	const result =
		revision === 0
			? db.prepare("INSERT OR IGNORE INTO config VALUES(1,1,?)").run(body)
			: db
					.prepare(
						"UPDATE config SET revision=revision+1, body=? WHERE revision=?",
					)
					.run(body, revision);
	if (!result.changes)
		throw new CliError("配置已被另一进程修改，请重新运行 configure。");
}
