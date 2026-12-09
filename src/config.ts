import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import writeFileAtomic from "write-file-atomic";
import envPaths from "env-paths";
import { z } from "zod";

// Only messages created explicitly for display may reach stdout/stderr.
export class CliError extends Error {}

export class AuthorizationError extends CliError {}

export function rethrowAuthorization(error: unknown) {
  if (error instanceof AuthorizationError) throw error;
}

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
    environmentId: z.string().min(1).optional(),
    stateToken: token,
    eventsToken: token,
    stateExpiresAt: z.iso.datetime().optional(),
    eventsExpiresAt: z.iso.datetime().optional(),
  })
  .refine((s) => s.stateToken !== s.eventsToken);
export type Config = z.infer<typeof configSchema>;

export function dataPath() {
  return (
    process.env.T3_NOTIFY_DATA_DIR ||
    envPaths("t3-code-notify", { suffix: "" }).data
  );
}
export function dataDirectory() {
  const dir = dataPath();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
const document = z.object({
  revision: z.int().positive(),
  config: configSchema,
});
export function currentConfig() {
  try {
    const raw = readFileSync(join(dataPath(), "config.json"), "utf8");
    return document.parse(JSON.parse(raw));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { revision: 0, config: undefined };
    throw new CliError("无法读取 config.json，请检查配置文件及权限。");
  }
}
export async function save(config: Config, revision: number) {
  const path = join(dataDirectory(), "config.json");
  const release = await lockfile.lock(path, {
    realpath: false,
    retries: { retries: 5, minTimeout: 20 },
  });
  try {
    if (currentConfig().revision !== revision)
      throw new CliError("配置已被另一进程修改，请重新运行 configure。");
    await writeFileAtomic(
      path,
      `${JSON.stringify({ revision: revision + 1, config }, null, 2)}\n`,
      { mode: 0o600 },
    );
  } finally {
    await release();
  }
}
