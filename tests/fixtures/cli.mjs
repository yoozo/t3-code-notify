import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const launchctl = new URL("./launchctl.mjs", import.meta.url).href;
export const entry = fileURLToPath(
  new URL("../../dist/main.js", import.meta.url),
);
export async function fixture(t, directory, platform) {
  const dir = directory ?? (await mkdtemp(join(tmpdir(), "notify-test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, "host");
  await mkdir(join(home, "userdata"), { recursive: true });
  await writeFile(
    join(home, "userdata/environment-id"),
    "fixture-environment\n",
  );
  const runtime = join(home, "userdata/server-runtime.json");
  return async (args, data, env = {}, preload, onSpawn) => {
    if (data?.origin && URL.canParse(data.origin))
      await writeFile(
        runtime,
        JSON.stringify({ origin: data.origin, pid: process.pid }),
      );
    const cwd = await mkdtemp(join(dir, "run-"));
    const child = spawn(
      process.execPath,
      [
        "--import",
        launchctl,
        ...(preload ? ["--import", preload] : []),
        entry,
        ...args,
      ],
      {
        cwd,
        stdio: ["pipe", "pipe", "pipe", "ipc"],
        env: {
          ...process.env,
          HOME: dir,
          USERPROFILE: dir,
          ...(platform && { FAKE_PLATFORM: platform }),
          T3_NOTIFY_DATA_DIR: dir,
          T3CODE_HOME: home,
          T3_NOTIFY_LANG: "zh",
          ...env,
        },
      },
    );
    onSpawn?.(child);
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => (output += chunk));
    child.stdin.end(data ? JSON.stringify(data) : undefined);
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        if (signal) output += `\nChild terminated by ${signal}`;
        resolve(code);
      });
    });
    assert.doesNotMatch(output, /PRIVATE-/);
    return { code, output };
  };
}

export async function serverFor(t, handler) {
  const { createServer } = await import("node:http");
  const server = createServer(handler);
  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}
