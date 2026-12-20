import { setTimeout as sleep } from "node:timers/promises";
import { replyWarning, resolveConfig } from "../channel-config.js";
import {
  CliError,
  requireSettings,
  selected,
  save,
  type Channel,
} from "../config.js";
import {
  restart,
  serviceStatus,
  checkServiceDefinition,
} from "../autostart/launch-agent.js";
import { json, t } from "../language.js";
import { channelStatus, loadedWorker } from "./runtime.js";

async function reload(channel: Channel, revision: number) {
  await restart();
  const deadline = Date.now() + 4000;
  do {
    const service = serviceStatus();
    const worker = loadedWorker(service.pid);
    if (
      service.running &&
      worker?.revision === revision &&
      worker.channel === channel
    )
      return service;
    await sleep(150);
  } while (Date.now() < deadline);
  throw new CliError(
    t(
      "Could not confirm the loaded configuration.",
      "无法确认后台已加载配置。",
    ),
  );
}

export async function switchChannel(channel: Channel) {
  const { config, revision } = requireSettings();
  const previous = selected(config);
  const target = resolveConfig(config, channel);
  const before = process.platform === "darwin" ? serviceStatus() : null;
  const changed = channel !== previous;
  let service = before;
  const next = { ...config, activeChannel: channel };
  if (changed) {
    if (before?.running) {
      checkServiceDefinition();
      if (!json)
        console.log(
          t(
            "Restarting clears pending reminders and invalidates old reply buttons.",
            "重启将清空待发提醒，旧的回复按钮会失效。",
          ),
        );
    }
    await save(next, revision);
    if (before?.running) {
      try {
        service = await reload(channel, revision + 1);
      } catch {
        // save checks the revision under the config lock. Never undo another edit.
        try {
          await save(config, revision + 1);
          await reload(previous, revision + 2);
          if (requireSettings().revision !== revision + 2) throw new Error();
        } catch {
          throw new CliError(
            t(
              "Switch failed. Could not verify recovery. Delivery may be interrupted. Check t3-reminder status and run t3-reminder service enable.",
              "切换失败，无法确认已恢复，推送可能中断。请检查 t3-reminder status 并运行 t3-reminder service enable。",
            ),
          );
        }
        throw new CliError(
          t(
            `Switch failed. Restored ${previous}. Check that the login service can read the variables or envFile.`,
            `切换失败，已恢复 ${previous}。请检查登录后台能否读取环境变量或 envFile。`,
          ),
        );
      }
      if (requireSettings().revision !== revision + 1)
        throw new CliError(
          t(
            "Configuration changed during restart. Check t3-reminder status.",
            "重启期间配置发生变化，请检查 t3-reminder status。",
          ),
        );
    }
  }
  const state = channelStatus(next, revision + Number(changed), service);
  if (json) {
    console.log(
      JSON.stringify({
        ok: true,
        changed,
        ...state,
        repliesSuspended: !!target.repliesSuspended,
      }),
    );
    return;
  }
  console.log(
    changed
      ? t(
          `Selected ${previous} → ${channel}.`,
          `已选择 ${previous} → ${channel}。`,
        )
      : t(`Already selected: ${channel}.`, `已选择 ${channel}，未重复切换。`),
  );
  if (state.loadState === "loaded")
    console.log(t(`Loaded: ${channel}.`, `进程已加载 ${channel}。`));
  else if (service?.running)
    console.log(
      t(
        "Load unconfirmed. Check t3-reminder status and restart the service.",
        "尚未确认生效，请检查 t3-reminder status 并重启后台。",
      ),
    );
  else
    console.log(
      t(
        "Applies on next start. Restart any foreground process.",
        "下次启动生效。若正在前台运行，请手动重启。",
      ),
    );
  if (target.repliesSuspended) console.log(replyWarning());
}
