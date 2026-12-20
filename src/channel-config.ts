import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { parseEnv } from "node:util";
import type { z } from "zod";
import {
  CliError,
  selected,
  telegramSettings,
  webhook,
  type Channel,
  type Config,
  type Settings,
  type Source,
  type Telegram,
  type TelegramSource,
} from "./config.js";
import { t } from "./language.js";

function readVariables(path: string) {
  try {
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    try {
      const file = fstatSync(fd);
      if (
        !file.isFile() ||
        file.size > 65536 ||
        (process.getuid &&
          (file.uid !== process.getuid() || (file.mode & 0o077) !== 0))
      )
        throw new Error();
      return parseEnv(readFileSync(fd, "utf8"));
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new CliError(
      t(
        "Cannot read envFile. Use a private regular file (0600, up to 64 KiB).",
        "无法读取 envFile，请使用本人的普通文件（权限 0600，最大 64 KiB）。",
      ),
    );
  }
}

// Resolve just the requested channel. Never populate process.env or modify saved values.
function resolver(envFile?: string) {
  let variables: NodeJS.ProcessEnv | undefined;
  return (field: string, source: Source, schema: z.ZodType<string>) => {
    if (typeof source === "string") return source;
    const name = source.env;
    try {
      variables ??= envFile ? readVariables(envFile) : process.env;
    } catch (error) {
      if (error instanceof CliError)
        throw new CliError(`${field} (${name}): ${error.message}`);
      throw error;
    }
    const result = schema.safeParse(
      Object.hasOwn(variables, name) ? variables[name] : undefined,
    );
    if (!result.success)
      throw new CliError(
        t(
          `${field}: ${name} is missing, empty or invalid. Check ${envFile ? "envFile" : "the process environment"}.`,
          `${field} 引用的 ${name} 缺失、为空或无效，请检查${envFile ? "envFile" : "进程环境变量"}。`,
        ),
      );
    return result.data;
  };
}

export function resolveTelegram(
  source: TelegramSource,
  envFile?: string,
): Telegram {
  const value = resolver(envFile);
  const botToken = value(
    "telegram.botToken",
    source.botToken,
    telegramSettings.shape.botToken,
  );
  const chatId = value(
    "telegram.chatId",
    source.chatId,
    telegramSettings.shape.chatId,
  );
  if (source.replyToken === botToken)
    throw new CliError(
      t(
        "Use a separate Telegram reply token.",
        "请使用独立的 Telegram 回复 Token。",
      ),
    );
  return { botToken, chatId, replyToken: source.replyToken };
}

// Pin the bot identity and private chat, allowing token rotation for the same bot.
export function replyBinding(bot: Telegram) {
  return createHash("sha256")
    .update(JSON.stringify([bot.botToken.split(":")[0], bot.chatId]))
    .digest("hex");
}
export function usesReferences(bot: TelegramSource) {
  return typeof bot.botToken !== "string" || typeof bot.chatId !== "string";
}

export function resolveConfig(
  settings: Settings,
  channel: Channel = selected(settings),
): Config {
  const {
    activeChannel,
    envFile,
    telegram,
    slackWebhook,
    replyBinding: binding,
    ...common
  } = settings;
  if (channel === "slack" && slackWebhook)
    return {
      ...common,
      slackWebhook: resolver(envFile)("slackWebhook", slackWebhook, webhook),
    };
  if (channel === "telegram" && telegram) {
    const bot = resolveTelegram(telegram, envFile);
    if (
      bot.replyToken &&
      usesReferences(telegram) &&
      (binding !== replyBinding(bot) || bot.chatId.startsWith("-"))
    ) {
      return {
        ...common,
        telegram: { ...bot, replyToken: undefined },
        repliesSuspended: true,
      };
    }
    return { ...common, telegram: bot };
  }
  throw new CliError(
    t(
      `Run t3-reminder configure --channel ${channel} first.`,
      `请先运行 t3-reminder configure --channel ${channel}。`,
    ),
  );
}

export function replyWarning() {
  return t(
    "Telegram destination changed. Replies paused. Run t3-reminder configure --channel telegram to confirm.",
    "Telegram 目标已更改，按钮回复已暂停。请运行 t3-reminder configure --channel telegram 重新确认。",
  );
}
