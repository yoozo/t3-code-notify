import { t } from "../language.js";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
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
  throw new CliError(
    t(
      "Missing local T3 environment ID. Start T3 and check T3CODE_HOME.",
      "缺少本机 T3 环境标识，请启动 T3 并检查 T3CODE_HOME。",
    ),
  );
}
export async function requireLiveHost(origin: string, environmentId?: string) {
  if (origin !== (await localOrigin()))
    throw new CliError(
      t(
        "Cannot verify the local T3 address. Start T3 and check T3CODE_HOME and the port.",
        "无法确认本机 T3 正在使用该地址，请启动 T3 并检查 T3CODE_HOME 和端口。",
      ),
    );
  if (environmentId && environmentId !== (await localEnvironmentId()))
    throw new CliError(
      t(
        "The local T3 environment changed. Run t3-reminder configure again.",
        "本机 T3 环境已改变，请重新运行 configure。",
      ),
    );
}
