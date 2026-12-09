import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { existsSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";
import { promisify } from "node:util";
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
// The issuer fixtures are JavaScript files, not native T3 executables.
const execFile = childProcess.execFile;
childProcess.execFile = (file, args, ...options) =>
  file.endsWith(".cjs")
    ? execFile(process.execPath, [file, ...args], ...options)
    : execFile(file, args, ...options);
childProcess.execFile[promisify.custom] = (...args) =>
  new Promise((resolve, reject) => {
    childProcess.execFile(...args, (error, stdout, stderr) =>
      error ? reject(error) : resolve({ stdout, stderr }),
    );
  });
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
      stdout: loaded ? "state = running\n" : "",
      stderr: "",
    };
  if (
    action === "bootstrap" &&
    domain === target &&
    file === plist &&
    existsSync(file) &&
    !loaded
  ) {
    writeFileSync(marker, "");
    return { status: 0 };
  }
  if (action === "bootout" && domain === `${target}/${label}` && loaded) {
    unlinkSync(marker);
    return { status: 0 };
  }
  return { status: 1 };
};
syncBuiltinESMExports();
