import { join } from "node:path";
import lockfile from "proper-lockfile";
import { CliError, dataDirectory, type Config } from "../config.js";
import { poll, readNoticeLocation } from "../t3/client.js";
import { ReminderStore } from "../storage/reminders.js";
import type { Sender } from "../channels/channel.js";
import { loadTemplates } from "../templates.js";
import { slackMessage } from "../channels/slack-message.js";
import { postSlack } from "../channels/slack.js";
import { requestRules } from "../reminders/requests.js";
import { runRules } from "../reminders/runs.js";
import { recovery } from "../t3/recovery.js";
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
    await runQueue(config, controller.signal);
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
  });
}
