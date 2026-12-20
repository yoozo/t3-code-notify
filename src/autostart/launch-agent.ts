import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { build } from "plist";
import writeFileAtomic from "write-file-atomic";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CliError, dataDirectory } from "../config.js";
import { setTimeout as sleep } from "node:timers/promises";
import { t } from "../language.js";

const label = "com.t3-code-notify.agent";
const plist = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
function domain() {
  return `gui/${process.getuid?.()}`;
}
export function requireMac() {
  if (process.platform !== "darwin")
    throw new CliError(
      t(
        "Background services require macOS. Use t3-reminder run in the foreground.",
        "登录后台服务仅支持 macOS。可用 run 在前台运行。",
      ),
    );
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
    throw new CliError(
      t(
        "Cannot query the service. Sign in to macOS and try again.",
        "无法查询后台服务，请在当前 macOS 用户登录后重试。",
      ),
    );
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
    throw new CliError(
      t(
        "The service path contains unsupported control characters.",
        "服务路径包含不支持的控制字符。",
      ),
    );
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
export function checkServiceDefinition() {
  if (currentDefinition() !== definition())
    throw new CliError(
      t(
        "The login service uses another installation or data directory. Check it before running t3-reminder service enable.",
        "登录项使用其他安装路径或数据目录。请核对后运行 t3-reminder service enable。",
      ),
    );
}

function unload() {
  if (launchctl("bootout", `${domain()}/${label}`).status !== 0)
    throw new CliError(
      t(
        "Cannot stop the service. Check the signed-in user and try again.",
        "停止后台服务失败，请检查当前登录用户后重试。",
      ),
    );
}

export function serviceStatus() {
  requireMac();
  const state = job();
  const running = /^\s*state = running\s*$/m.test(state ?? "");
  const pid = running && state?.match(/^\s*pid = (\d+)\s*$/m)?.[1];
  const exit = state?.match(/^\s*last exit code = (-?\d+)\s*$/m)?.[1];
  return {
    platform: process.platform,
    installed: currentDefinition() !== undefined,
    loaded: state !== undefined,
    running,
    pid: pid ? Number(pid) : null,
    lastExitCode: exit ? Number(exit) : null,
  };
}

function bootstrap() {
  if (launchctl("bootstrap", domain(), plist).status !== 0)
    throw new CliError(
      t(
        "Cannot load the service. Check the signed-in user and retry t3-reminder service enable.",
        "后台服务加载失败，请检查当前登录用户，再运行 service enable 重试。",
      ),
    );
}

async function verifyRunning(previousPid?: number | null) {
  // A successful bootstrap only confirms registration with launchd.
  const deadline = Date.now() + 3000;
  do {
    await sleep(150);
    const state = serviceStatus();
    if (
      state.running &&
      (!previousPid || (state.pid && state.pid !== previousPid))
    )
      return state;
  } while (Date.now() < deadline);
  throw new CliError(
    t(
      "The service is not running as expected. Check t3-reminder service status and t3-reminder status.",
      "后台服务未按预期运行，请检查 t3-reminder service status 和 t3-reminder status。",
    ),
  );
}

export async function enable() {
  const next = definition();
  const changed = currentDefinition() !== next;
  const before = serviceStatus();
  if (!changed && before.running) return { state: before, changed: false };
  if (changed) {
    mkdirSync(dirname(plist), { recursive: true });
    if (before.loaded) unload();
    try {
      writeFileAtomic.sync(plist, next, { mode: 0o600 });
    } catch (error) {
      if (before.loaded) launchctl("bootstrap", domain(), plist);
      throw error;
    }
  }
  if (!before.loaded || changed) bootstrap();
  return { state: await verifyRunning(before.pid), changed: true };
}

export async function restart() {
  const before = serviceStatus();
  if (!before.installed)
    throw new CliError(
      t(
        "Service not enabled. Run t3-reminder service enable first.",
        "后台服务未启用，请先运行 t3-reminder service enable。",
      ),
    );
  if (before.loaded) unload();
  // launchd may still be removing the old job immediately after bootout.
  try {
    bootstrap();
  } catch (error) {
    if (!before.loaded) throw error;
    await sleep(500);
    bootstrap();
  }
  return verifyRunning(before.pid);
}
export function disable() {
  if (job() !== undefined) unload();
  rmSync(plist, { force: true });
  const state = serviceStatus();
  if (state.loaded || state.installed)
    throw new CliError(
      t(
        "The service is still registered. Retry t3-reminder service disable.",
        "后台服务仍已注册，请重试 t3-reminder service disable。",
      ),
    );
  return state;
}
