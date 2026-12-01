import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { existsSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

Object.defineProperty(process, "platform", {
  value: process.env.FAKE_PLATFORM || "darwin",
});
const original = childProcess.spawnSync;
childProcess.spawnSync = (cmd, args, options) => {
  if (cmd !== "/bin/launchctl") return original(cmd, args, options);
  const marker = join(process.env.HOME, "loaded");
  const target = `gui/${process.getuid()}`;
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
