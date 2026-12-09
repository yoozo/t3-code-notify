import { join } from "node:path";
import lockfile from "proper-lockfile";
import {
  AuthorizationError,
  CliError,
  dataDirectory,
  type Config,
} from "../config.js";
import { checkAuthorization, poll, readNoticeLocation } from "../t3/client.js";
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
import { recovery } from "../reminders/recovery.js";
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
        throw new CliError("此数据目录已有提醒进程运行。");
      throw error;
    });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    try {
      if (authorizationPaused(config))
        throw new AuthorizationError(
          "这份授权的提醒已暂停，请重新运行 configure 签发新授权。",
        );
      await runQueue(config, controller.signal);
    } catch (error) {
      if (!(error instanceof AuthorizationError)) throw error;
      console.error(`提醒已暂停：${error.message}`);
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
  const queue = new ReminderStore(Object.keys(channels));
  const runs = runRules(config),
    requests = requestRules(config);
  await work({
    rules: [runs, requests],
    queue,
    recover: recovery(config, queue),
    poll: (name, cursor) => poll(config, name, cursor),
    send: async (item) =>
      channels[item.channel]({
        ...(await readNoticeLocation(
          config,
          item.threadId,
          item.kind === "run" && templates.result.showPreview
            ? item.id
            : undefined,
        )),
        category: item.category,
        occurredAt: item.occurredAt,
      }),
    signal,
    checkAuthorization: () => checkAuthorization(config),
  });
}
