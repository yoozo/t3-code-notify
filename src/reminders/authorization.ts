import { t } from "../language.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import writeFileAtomic from "write-file-atomic";
import { z } from "zod";
import { CliError, dataDirectory, type Config } from "../config.js";
import type { Delivery } from "../channels/channel.js";

const record = z.object({ key: z.string(), retryAt: z.number().nullable() });
function key(config: Config) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        config.origin,
        config.stateToken,
        config.eventsToken,
        config.slackWebhook ??
          (config.telegram && {
            botToken: config.telegram.botToken,
            chatId: config.telegram.chatId,
          }),
      ]),
    )
    .digest("hex");
}
function read(directory: string) {
  try {
    return record.parse(
      JSON.parse(
        readFileSync(join(directory, "authorization-alert.json"), "utf8"),
      ),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new CliError(
      t(
        "Cannot read the authorization alert record. Check your local data directory.",
        "无法读取授权告警记录，请检查本地数据目录。",
      ),
    );
  }
}
export function authorizationPaused(
  config: Config,
  directory = dataDirectory(),
) {
  return read(directory)?.key === key(config);
}

export async function alertAuthorization(
  config: Config,
  send: (text: string) => Promise<Delivery>,
  signal: AbortSignal,
  directory = dataDirectory(),
) {
  const fingerprint = key(config);
  let previous = read(directory);
  while (!signal.aborted) {
    if (previous?.key === fingerprint) {
      if (previous.retryAt === null) return;
      try {
        await sleep(Math.max(1, previous.retryAt - Date.now()), undefined, {
          signal,
        });
      } catch (error) {
        if (signal.aborted) return;
        throw error;
      }
    }
    if (signal.aborted) return;
    // Persist before sending: a crash or missing receipt must not duplicate the alert.
    const path = join(directory, "authorization-alert.json");
    await writeFileAtomic(
      path,
      JSON.stringify({ key: fingerprint, retryAt: null }),
      { mode: 0o600 },
    );
    const result = await send(
      "[T3 提醒已暂停] T3 拒绝了访问。请自行生成两份只读 Token，运行 t3-reminder configure 输入新 Token 并重启提醒程序。",
    ).catch(() => "unknown" as const);
    if (result !== "unavailable" && typeof result !== "object") {
      if (result === "invalid-message")
        console.error(
          t(
            "The channel rejected the alert format. Reminders remain paused.",
            "通知渠道拒收了授权告警的消息格式。提醒仍已暂停。",
          ),
        );
      else if (result === "rejected")
        console.error(
          t(
            "The channel rejected the authorization alert. Check channel settings. Reminders remain paused.",
            "通知渠道拒收授权告警，请检查渠道配置。提醒仍已暂停。",
          ),
        );
      return;
    }
    previous = {
      key: fingerprint,
      retryAt: typeof result === "object" ? result.retryAt : Date.now() + 1000,
    };
    await writeFileAtomic(path, JSON.stringify(previous), { mode: 0o600 });
  }
}
