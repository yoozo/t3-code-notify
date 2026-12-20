import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";
if (process.env.HOME) os.homedir = () => process.env.HOME;
// Windows cannot deliver SIGTERM gracefully; IPC drives the same handler in tests.
if (process.argv.at(-1) === "run") {
  process.on("message", (message) => {
    if (message === "stop") {
      process.emit("SIGTERM");
      process.disconnect();
    }
  });
  process.channel?.unref();
}

if (process.env.FAKE_PLATFORM)
  Object.defineProperty(process, "platform", {
    value: process.env.FAKE_PLATFORM,
  });
let starts = 0;
const original = childProcess.spawnSync;
childProcess.spawnSync = (cmd, args, options) => {
  if (cmd !== "/bin/launchctl") return original(cmd, args, options);
  const marker = join(process.env.HOME, "loaded");
  const target = `gui/${process.getuid?.()}`;
  const label = "com.t3-code-notify.agent";
  const plist = join(
    process.env.HOME,
    "Library/LaunchAgents",
    `${label}.plist`,
  );
  const loaded = existsSync(marker);
  const [action, domain, file] = args;
  if (action === process.env.FAIL_LAUNCHCTL) return { status: 1 };
  if (action === "print" && domain === `${target}/${label}`)
    return {
      status: loaded ? 0 : 113,
      stdout: !loaded
        ? ""
        : process.env.FAIL_START
          ? "state = waiting\nlast exit code = 1\n"
          : `state = running\npid = ${readFileSync(marker, "utf8")}\n`,
      stderr: "",
    };
  if (
    action === "bootstrap" &&
    domain === target &&
    file === plist &&
    existsSync(file) &&
    !loaded
  ) {
    const pid = process.pid + starts++;
    writeFileSync(marker, String(pid));
    // Only the switch tests opt into the worker acknowledgement handshake.
    if (process.env.MOCK_WORKER) {
      const configPath = join(process.env.T3_NOTIFY_DATA_DIR, "config.json");
      const doc = JSON.parse(readFileSync(configPath, "utf8"));
      const channel = doc.config.activeChannel ?? "slack";
      if (process.env.MOCK_WORKER === "concurrent") {
        doc.revision++;
        doc.config.inputDelaySeconds = 39;
        writeFileSync(configPath, JSON.stringify(doc));
      }
      if (
        process.env.MOCK_WORKER === channel ||
        process.env.MOCK_WORKER === "both"
      )
        writeFileSync(
          join(process.env.T3_NOTIFY_DATA_DIR, "worker.json"),
          JSON.stringify({ pid, revision: doc.revision, channel }),
        );
    }
    return { status: 0 };
  }
  if (action === "bootout" && domain === `${target}/${label}` && loaded) {
    unlinkSync(marker);
    return { status: 0 };
  }
  return { status: 1 };
};
syncBuiltinESMExports();
