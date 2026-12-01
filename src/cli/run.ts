import { join } from "node:path";
import { createHash } from "node:crypto";
import lockfile from "proper-lockfile";
import { CliError, dataDirectory, type Config } from "../config.js";
import { poll } from "../t3/client.js";
import { ReminderStore } from "../storage/reminders.js";
import type { Sender } from "../channels/channel.js";
import { sendSlack } from "../channels/slack.js";
import { requestRules } from "../reminders/requests.js";
import { runRules } from "../reminders/runs.js";
import { recovery } from "../t3/recovery.js";
import { work } from "../reminders/worker.js";

function shortId(id: string) {
  if (/^[A-Za-z0-9_-]{1,16}$/.test(id)) return id;
  const digest = createHash("sha256").update(id).digest("hex").slice(0, 10);
  return `${id.slice(0, 8).replace(/[^a-zA-Z0-9_-]/g, "_")}-${digest}`;
}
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
  const channels: Record<string, Sender> = {
    slack: (text) => sendSlack(config.slackWebhook, text),
  };
  const queue = new ReminderStore(Object.keys(channels));
  const runs = runRules(config),
    requests = requestRules(config);
  await work({
    rules: [runs, requests],
    queue,
    recover: recovery(config, queue),
    poll: (name, cursor) => poll(config, name, cursor),
    send: (item) =>
      channels[item.channel](`会话 ${shortId(item.threadId)} ${item.label}`),
    signal,
  });
}
