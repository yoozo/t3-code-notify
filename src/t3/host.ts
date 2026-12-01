import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { CliError, originSchema } from "../config.js";
const home = process.env.T3CODE_HOME || join(homedir(), ".t3");
export async function localOrigin() {
  try {
    const raw = JSON.parse(
      await readFile(join(home, "userdata/server-runtime.json"), "utf8"),
    );
    const record = z
      .object({ origin: originSchema, pid: z.int().positive() })
      .parse(raw);
    process.kill(record.pid, 0);
    return record.origin;
  } catch {
    return undefined;
  }
}
export async function localEnvironmentId() {
  try {
    // v0.1.13 stores this identity alongside server-runtime.json across restarts.
    const id = (
      await readFile(join(home, "userdata/environment-id"), "utf8")
    ).trim();
    if (id) return id;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  throw new CliError("缺少本机 T3 环境标识，请启动 T3 并检查 T3CODE_HOME。");
}
export async function requireLiveHost(origin: string, environmentId?: string) {
  if (origin !== (await localOrigin()))
    throw new CliError(
      "无法确认本机 T3 正在使用该地址，请启动 T3 并检查 T3CODE_HOME 和端口。",
    );
  if (environmentId && environmentId !== (await localEnvironmentId()))
    throw new CliError("本机 T3 环境已改变，请重新运行 configure。");
}
const issued = z.object({
  sessionId: z.string().min(1),
  token: z.string().min(1),
  subject: z.string(),
  scopes: z.tuple([z.literal("orchestration:read")]),
  expiresAt: z.iso.datetime(),
});
async function issue(events: boolean, created: string[]) {
  const launcher = join(home, "bin/t3");
  const cli =
    process.env.T3_CLI_PATH || (existsSync(launcher) ? launcher : "t3");
  try {
    const { stdout } = await promisify(execFile)(
      cli,
      [
        "auth",
        "session",
        "issue",
        "--base-dir",
        home,
        "--scope",
        "orchestration:read",
        "--ttl",
        "30d",
        "--json",
        "--label",
        events ? "notify-events" : "notify-state",
        ...(events ? ["--subject", "mcp-client"] : []),
      ],
      { timeout: 15000, maxBuffer: 65536 },
    );
    const raw = JSON.parse(stdout);
    if (
      typeof raw.sessionId === "string" &&
      /^[a-zA-Z0-9:_-]{1,180}$/.test(raw.sessionId)
    )
      created.push(raw.sessionId);
    const result = issued.parse(raw);
    if (result.subject !== (events ? "mcp-client" : "cli-issued-session"))
      throw Error();
    return result;
  } catch {
    throw new CliError(
      "签发只读授权失败。请核对 T3_CLI_PATH、T3CODE_HOME 和 T3 版本，或提供已有凭据。",
    );
  }
}

export const stateSession = issued.extend({
  subject: z.literal("cli-issued-session"),
});
export const eventsSession = issued.extend({
  subject: z.literal("mcp-client"),
});
export async function issuePair(origin: string, created: string[]) {
  await requireLiveHost(origin);
  const state = await issue(false, created);
  const events = await issue(true, created);
  return {
    stateToken: state.token,
    eventsToken: events.token,
    stateExpiresAt: state.expiresAt,
    eventsExpiresAt: events.expiresAt,
  };
}
