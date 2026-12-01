import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { build } from "plist";
import writeFileAtomic from "write-file-atomic";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CliError, dataDirectory } from "../config.js";

const label = "com.t3-code-notify.agent";
const plist = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
function domain() {
  return `gui/${process.getuid?.()}`;
}
export function requireMac() {
  if (process.platform !== "darwin")
    throw new CliError("登录后台服务仅支持 macOS。可用 run 在前台运行。");
}
function launchctl(...args: string[]) {
  return spawnSync("/bin/launchctl", args, {
    encoding: "utf8",
    timeout: 10000,
  });
}
function job() {
  const result = launchctl("print", `${domain()}/${label}`);
  if (result.status === 113) return undefined;
  if (result.status !== 0)
    throw new CliError("无法查询后台服务，请在当前 macOS 用户登录后重试。");
  return result.stdout;
}
function definition() {
  const environment = {
    T3_NOTIFY_DATA_DIR: resolve(dataDirectory()),
    ...(process.env.T3CODE_HOME && {
      T3CODE_HOME: resolve(process.env.T3CODE_HOME),
    }),
  };
  try {
    return build({
      Label: label,
      ProgramArguments: [
        process.execPath,
        fileURLToPath(new URL("../main.js", import.meta.url)),
        "run",
      ],
      EnvironmentVariables: environment,
      RunAtLoad: true,
      KeepAlive: true,
    });
  } catch {
    throw new CliError("服务路径包含不支持的控制字符。");
  }
}
function currentDefinition() {
  try {
    return readFileSync(plist, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
function unload() {
  if (launchctl("bootout", `${domain()}/${label}`).status !== 0)
    throw new CliError("停止后台服务失败，请检查当前登录用户后重试。");
}
export function enable() {
  const next = definition();
  const changed = currentDefinition() !== next;
  const loaded = job() !== undefined;
  if (changed) {
    mkdirSync(dirname(plist), { recursive: true });
    if (loaded) unload();
    try {
      writeFileAtomic.sync(plist, next, { mode: 0o600 });
    } catch (error) {
      if (loaded) launchctl("bootstrap", domain(), plist);
      throw error;
    }
  }
  if (
    (!loaded || changed) &&
    launchctl("bootstrap", domain(), plist).status !== 0
  )
    throw new CliError(
      "后台服务加载失败，请检查当前登录用户，再运行 service enable 重试。",
    );
  console.log("已启用后台服务，当前用户登录后会自动启动。");
}
export function serviceStatus() {
  if (process.platform !== "darwin")
    return "后台服务仅支持 macOS。可用 run 在前台运行。";
  const installed = currentDefinition() !== undefined;
  const state = job();
  if (state === undefined)
    return installed
      ? "后台服务已安装但未加载，请运行 service enable。"
      : "后台服务未启用。";
  const activity = /^\s*state = running\s*$/m.test(state)
    ? "运行中"
    : "已加载，等待运行";
  return `后台服务${activity}；${installed ? "登录后自动启动" : "缺少登录启动项，请运行 service enable"}。`;
}
export function disable() {
  if (job() !== undefined) unload();
  rmSync(plist, { force: true });
  console.log("已停用后台服务并移除登录启动项。");
}
