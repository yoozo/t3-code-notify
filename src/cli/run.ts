import { t } from "../language.js";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import {
  AuthorizationError,
  CliError,
  dataDirectory,
  type Config,
} from "../config.js";
import { poll } from "../t3/client.js";
import { setTimeout as sleep } from "node:timers/promises";
import { ReminderStore } from "../storage/reminders.js";
import type { Sender } from "../channels/channel.js";
import { loadTemplates } from "../templates.js";
import { slackMessage } from "../channels/slack-message.js";
import { postSlack, sendSlack } from "../channels/slack.js";
import {
  alertAuthorization,
  authorizationPaused,
} from "../reminders/authorization.js";
import { requestRules } from "../reminders/requests.js";
import { runRules } from "../reminders/runs.js";
import { snapshots } from "../reminders/recovery.js";
import { work } from "../reminders/worker.js";

export async function run(config: Config) {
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
      if (authorizationPaused(config))
        throw new AuthorizationError(
          t(
            "Provide new tokens with t3-reminder configure, then restart.",
            "请运行 t3-reminder configure 输入新 Token 并重启。",
          ),
        );
      await runQueue(config, controller.signal);
    } catch (error) {
      if (!(error instanceof AuthorizationError)) throw error;
      console.error(
        t(`Reminders paused: ${error.message}`, `提醒已暂停：${error.message}`),
      );
      await alertAuthorization(
        config,
        (text) => sendSlack(config.slackWebhook, text),
        controller.signal,
      );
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
    await release();
  }
}
async function runQueue(config: Config, signal: AbortSignal) {
  const templates = loadTemplates();
  const channels: Record<string, Sender> = {
    slack: (notice) =>
      postSlack(config.slackWebhook, slackMessage(notice, templates)),
  };
  const startedAt = Date.now();
  const queue = new ReminderStore(Object.keys(channels), startedAt);
  const runs = runRules(config, templates.result.showPreview),
    requests = requestRules(config);
  await work({
    rules: [runs, requests],
    queue,
    snapshots: snapshots(config, startedAt),
    poll: (name, cursor) => poll(config, name, cursor),
    send: async (channel, notice) => channels[channel](notice),
    signal,
  });
}
