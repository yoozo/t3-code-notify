import { t } from "../language.js";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import {
  AuthorizationError,
  CliError,
  dataDirectory,
  type Config,
} from "../config.js";
import { markLoaded, clearLoaded } from "./runtime.js";
import { replyWarning } from "../channel-config.js";
import { poll } from "../t3/client.js";
import { setTimeout as sleep } from "node:timers/promises";
import { ReminderStore } from "../storage/reminders.js";
import { sendTelegram } from "../channels/telegram.js";
import { telegramMessage } from "../channels/telegram-message.js";
import type { Sender } from "../channels/channel.js";
import { loadTemplates, type Templates } from "../templates.js";
import { slackMessage } from "../channels/slack-message.js";
import { postSlack, sendSlack } from "../channels/slack.js";
import {
  alertAuthorization,
  authorizationPaused,
} from "../reminders/authorization.js";
import { createReplies } from "../reminders/replies.js";
import { requestRules } from "../reminders/requests.js";
import { runRules } from "../reminders/runs.js";
import { snapshots } from "../reminders/recovery.js";
import { work } from "../reminders/worker.js";

function destination({ telegram, slackWebhook }: Config) {
  if (telegram)
    return {
      id: "telegram" as const,
      sendText: (text: string) => sendTelegram(telegram, text),
      sender:
        (templates: Templates): Sender =>
        (notice) =>
          sendTelegram(
            telegram,
            telegramMessage(notice, templates, Boolean(telegram.replyToken)),
          ),
    };
  if (slackWebhook)
    return {
      id: "slack" as const,
      sendText: (text: string) => sendSlack(slackWebhook, text),
      sender:
        (templates: Templates): Sender =>
        (notice) =>
          postSlack(slackWebhook, slackMessage(notice, templates)),
    };
  throw new CliError(
    t("No notification channel configured.", "未配置通知渠道。"),
  );
}

export async function run(config: Config, revision: number) {
  const channel = destination(config);
  const controller = new AbortController();
  const stop = () => controller.abort();
  const release = await lockfile
    .lock(dataDirectory(), {
      lockfilePath: join(dataDirectory(), "worker.lock"),
    })
    .catch((error) => {
      if (error.code === "ELOCKED")
        throw new CliError(
          t(
            "A reminder process is already running in this data directory.",
            "此数据目录已有提醒进程运行。",
          ),
        );
      throw error;
    });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    try {
      if (config.repliesSuspended) console.error(replyWarning());
      if (authorizationPaused(config))
        throw new AuthorizationError(
          t(
            "Provide new tokens with t3-reminder configure, then restart.",
            "请运行 t3-reminder configure 输入新 Token 并重启。",
          ),
        );
      await runQueue(config, controller.signal, channel, revision);
    } catch (error) {
      if (!(error instanceof AuthorizationError)) throw error;
      markLoaded(channel.id, revision);
      console.error(
        t(`Reminders paused: ${error.message}`, `提醒已暂停：${error.message}`),
      );
      await alertAuthorization(config, channel.sendText, controller.signal);
      while (!controller.signal.aborted) {
        try {
          await sleep(60000, undefined, { signal: controller.signal });
        } catch (error) {
          if (!controller.signal.aborted) throw error;
        }
      }
    }
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    try {
      clearLoaded();
    } finally {
      await release();
    }
  }
}
async function runQueue(
  config: Config,
  signal: AbortSignal,
  channel: ReturnType<typeof destination>,
  revision: number,
) {
  const templates = loadTemplates();
  const send = channel.sender(templates);
  const startedAt = Date.now();
  const stop = new AbortController();
  const replies = config.telegram?.replyToken
    ? createReplies(
        config,
        config.telegram,
        config.telegram.replyToken,
        templates,
        AbortSignal.any([signal, stop.signal]),
      )
    : undefined;
  const queue = new ReminderStore([channel.id], startedAt, replies?.resolved);
  const runs = runRules(config, templates.result.showPreview),
    requests = requestRules(config);
  try {
    markLoaded(channel.id, revision);
    await work({
      rules: [runs, requests],
      queue,
      snapshots: snapshots(config, startedAt),
      poll: (name, cursor) => poll(config, name, cursor),
      send: (_channel, notice) =>
        replies ? replies.send(notice, send) : send(notice),
      signal,
    });
  } finally {
    stop.abort();
    await replies?.running;
  }
}
