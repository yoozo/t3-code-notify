import { t } from "../language.js";
import { runEvents, requestEvents } from "./events.js";
import { z } from "zod";
import { CliError, type Config } from "../config.js";

import {
  extension,
  incompatible,
  verifyReadSession,
  poll,
  readShell,
  readThread,
  rpc,
} from "./client.js";
async function state(config: Config) {
  await verifyReadSession(config);
  const shell = await readShell(config);
  const first = shell.threads[0] ?? shell.archivedThreads[0];
  if (!first)
    return t(
      "Connected. No threads available to verify details.",
      "已连接，尚无线程验证详情",
    );
  await readThread(config, first.id);
  return t(
    "Connected. Thread and request data are accessible.",
    "已连接，可读取会话与请求状态",
  );
}
async function eventSource(config: Config) {
  z.object({
    capabilities: z.object({
      extensions: z.object({ [extension]: z.object({}) }),
    }),
  }).parse(await rpc(config, "server/discover"));
  const listing = z
    .object({
      events: z.array(
        z.object({ name: z.string(), delivery: z.array(z.string()) }),
      ),
    })
    .parse(await rpc(config, "events/list"));
  for (const name of [...runEvents, ...requestEvents]) {
    if (
      !listing.events.some(
        (e) => e.name === name && e.delivery.includes("poll"),
      )
    )
      throw new CliError(
        t(
          "Required MCP event polling capabilities are missing.",
          "缺少所需的 MCP 事件轮询能力。",
        ),
      );
    await poll(config, name, null, 1);
  }
  return t(
    "Connected. All three event types are available.",
    "已连接，三类提醒事件可读取",
  );
}
async function probe(run: () => Promise<string>) {
  try {
    return { ok: true, message: await run() };
  } catch (error) {
    const message =
      error instanceof CliError
        ? error.message
        : error instanceof z.ZodError || error instanceof SyntaxError
          ? incompatible
          : t(
              "Cannot reach T3. Check the host, port and T3 process.",
              "T3 不可达，请检查主机、端口和 T3 运行状态。",
            );
    return { ok: false, message };
  }
}
export async function status(config: Config) {
  const [snapshot, events] = await Promise.all([
    probe(() => state(config)),
    probe(() => eventSource(config)),
  ]);
  return { snapshot, events };
}
