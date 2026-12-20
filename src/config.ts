import { t } from "./language.js";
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

export const webhook = z.url().refine((value) => {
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
export const token = z
  .string()
  .min(1)
  .max(16384)
  .regex(/^[\x21-\x7e]+$/)
  .refine((value) => !value.startsWith("{") && !value.startsWith('"'));
const seconds = z.int().nonnegative();
export const defaults = { resultDelaySeconds: 300, inputDelaySeconds: 60 };
export const telegramSettings = z
  .strictObject({
    botToken: z
      .string()
      .max(256)
      .regex(/^[1-9]\d*:[\w-]+$/),
    replyToken: token.optional(),
    chatId: z.string().regex(/^-?[1-9]\d{0,15}$/),
  })
  .refine((s) => !s.replyToken || !s.chatId.startsWith("-"), {
    path: ["chatId"],
  });
export type Telegram = z.infer<typeof telegramSettings>;
export const settingsSchema = z
  .strictObject({
    origin: originSchema,
    slackWebhook: webhook.optional(),
    telegram: telegramSettings.optional(),
    resultDelaySeconds: seconds.default(defaults.resultDelaySeconds),
    inputDelaySeconds: seconds.default(defaults.inputDelaySeconds),
  })
  .refine((s) => Boolean(s.slackWebhook) !== Boolean(s.telegram), {
    path: ["slackWebhook / telegram"],
  });
export function separateReplyToken(s: {
  telegram?: Telegram;
  stateToken: string;
  eventsToken?: string;
}) {
  const reply = s.telegram?.replyToken;
  return (
    !reply ||
    (reply !== s.stateToken &&
      reply !== s.eventsToken &&
      reply !== s.telegram?.botToken)
  );
}
export const tokenSettings = settingsSchema.safeExtend({
  stateToken: token,
  eventsToken: token,
});
const configSchema = tokenSettings.safeExtend({
  environmentId: z.string().min(1).optional(),
});
export type Config = z.infer<typeof configSchema>;

// Old single-token files are editable, but cannot be used to run reminders.
const savedConfig = settingsSchema
  .safeExtend({
    environmentId: configSchema.shape.environmentId,
    stateToken: token,
    eventsToken: token.optional(),
    stateExpiresAt: z.unknown().optional(),
    eventsExpiresAt: z.unknown().optional(),
  })
  .transform(({ stateExpiresAt, eventsExpiresAt, ...config }) => config)
  .refine((s) => s.stateToken !== s.eventsToken)
  .refine(separateReplyToken);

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
  config: savedConfig,
});
export function currentConfig() {
  try {
    const raw = readFileSync(join(dataPath(), "config.json"), "utf8");
    return document.parse(JSON.parse(raw));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { revision: 0, config: undefined };
    if (error instanceof SyntaxError)
      throw new CliError(
        t(
          "config.json contains invalid JSON. Check the file syntax.",
          "config.json 的 JSON 格式错误，请检查文件语法。",
        ),
      );
    if (error instanceof z.ZodError)
      throw new CliError(
        t(
          "Invalid configuration in config.json. Check the saved fields and values.",
          "config.json 配置内容无效，请检查已保存的字段和值。",
        ),
      );
    throw new CliError(
      t(
        "Cannot read config.json. Check the file and its permissions.",
        "无法读取 config.json，请检查配置文件及权限。",
      ),
    );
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
      throw new CliError(
        t(
          "Another process changed the configuration. Run t3-reminder configure again.",
          "配置已被另一进程修改，请重新运行 configure。",
        ),
      );
    await writeFileAtomic(
      path,
      `${JSON.stringify({ revision: revision + 1, config }, null, 2)}\n`,
      { mode: 0o600 },
    );
  } finally {
    await release();
  }
}
