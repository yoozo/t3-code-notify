import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import writeFileAtomic from "write-file-atomic";
import { z } from "zod";
import {
  channelName,
  dataPath,
  selected,
  type Channel,
  type SavedConfig,
} from "../config.js";

const record = z.strictObject({
  pid: z.int().positive(),
  revision: z.int().positive(),
  channel: channelName,
});
const path = () => join(dataPath(), "worker.json");

// The caller holds worker.lock until after cleanup.
export function markLoaded(channel: Channel, revision: number) {
  writeFileAtomic.sync(
    path(),
    JSON.stringify({ pid: process.pid, revision, channel }),
    { mode: 0o600 },
  );
}
export function clearLoaded() {
  rmSync(path(), { force: true });
}

export function loadedWorker(servicePid?: number | null) {
  try {
    const saved = record.parse(JSON.parse(readFileSync(path(), "utf8")));
    if (servicePid !== undefined) {
      if (saved.pid !== servicePid) return;
    } else {
      if (
        !lockfile.checkSync(dataPath(), {
          lockfilePath: join(dataPath(), "worker.lock"),
        })
      )
        return;
      process.kill(saved.pid, 0);
    }
    return saved;
  } catch {
    return;
  }
}

export function channelStatus(
  config: SavedConfig,
  revision: number,
  service: { running: boolean; pid: number | null } | null,
) {
  const worker = loadedWorker(service?.running ? service.pid : undefined);
  const activeChannel = selected(config);
  return {
    configuredChannels: [
      ...(config.slackWebhook ? ["slack"] : []),
      ...(config.telegram ? ["telegram"] : []),
    ],
    activeChannel,
    loadedChannel: worker?.channel ?? null,
    loadState: worker
      ? worker.revision === revision && worker.channel === activeChannel
        ? "loaded"
        : "restart-required"
      : service?.running
        ? "unknown"
        : "stopped",
  };
}
