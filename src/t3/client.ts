import { getStreamAsBuffer, MaxBufferError } from "get-stream";
import { z } from "zod";
import { CliError, type Config } from "../config.js";

import { requireLiveHost } from "./host.js";
const version = "2026-07-28";
export const extension = "io.modelcontextprotocol/events";
export const incompatible =
  "协议或数据格式不兼容，请检查 T3 版本（目标 v0.1.13）。";
export const denied = "授权无效或不足，请重新运行 configure。";
export async function json(
  config: Config,
  path: string,
  token: string,
  init: RequestInit = {},
) {
  await requireLiveHost(config.origin, config.environmentId);
  const res = await fetch(config.origin + path, {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (
    !res.ok ||
    !res.headers.get("content-type")?.toLowerCase().includes("application/json")
  ) {
    await res.body?.cancel();
    if (res.status === 401 || res.status === 403) throw new CliError(denied);
    throw new CliError(
      res.ok ? incompatible : `读取失败，HTTP ${res.status}。`,
    );
  }
  if (!res.body) throw new CliError(incompatible);
  try {
    const data = await getStreamAsBuffer(res.body, {
      maxBuffer: 32 * 1024 * 1024,
    });
    return JSON.parse(data.toString());
  } catch (error) {
    if (error instanceof MaxBufferError)
      throw new CliError("快照超过检查大小上限，暂无法验证。");
    throw error;
  }
}
export function checkExpiry(expiresAt?: string) {
  if (expiresAt && Date.parse(expiresAt) <= Date.now())
    throw new CliError("授权已过期，请重新运行 configure。");
}
export async function rpc(
  config: Config,
  method: string,
  params: Record<string, unknown> = {},
) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "Mcp-Protocol-Version": version,
    "Mcp-Method": method,
  };
  if (typeof params.name === "string") headers["Mcp-Name"] = params.name;
  const body = {
    jsonrpc: "2.0",
    id: 1,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientInfo": {
          name: "t3-code-notify",
          version: "0.0.0",
        },
        "io.modelcontextprotocol/clientCapabilities": {
          extensions: { [extension]: {} },
        },
      },
    },
  };
  const reply = z
    .object({
      jsonrpc: z.literal("2.0"),
      id: z.literal(1),
      result: z.record(z.string(), z.unknown()),
    })
    .parse(
      await json(config, "/mcp", config.eventsToken, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }),
    );
  return reply.result;
}

export const pageSchema = z.object({
  events: z.array(z.unknown()),
  cursor: z.string().nullable(),
  hasMore: z.boolean(),
  truncated: z.boolean(),
  nextPollMs: z.int().nonnegative(),
});

function read(config: Config, path: string) {
  checkExpiry(config.stateExpiresAt);
  return json(config, `/api/orchestration/${path}`, config.stateToken, {
    headers: { "x-t3-orchestration-protocol": "2" },
  });
}
const thread = z.object({
  id: z.string().min(1),
  lastVisitedAt: z.unknown().optional(),
});
export async function readShell(config: Config) {
  return z
    .object({ threads: z.array(thread), archivedThreads: z.array(thread) })
    .parse(await read(config, "shell"));
}
export async function readFullThread(
  config: Config,
  threadId: string,
): Promise<unknown> {
  if (!threadId || threadId === "." || threadId === "..")
    throw new CliError(incompatible);
  return read(config, `threads/${encodeURIComponent(threadId)}`);
}
export async function readThread(config: Config, threadId: string) {
  const { projection } = z
    .object({
      projection: z.object({
        thread: thread.extend({ id: z.literal(threadId) }),
        runs: z.array(z.unknown()),
        runtimeRequests: z.array(z.unknown()),
      }),
    })
    .parse(await readFullThread(config, threadId));
  return projection;
}
export const eventFilter = { includeSubagentChildren: true } as const;
export async function poll(
  config: Config,
  name: string,
  cursor: string | null,
  maxEvents?: number,
) {
  checkExpiry(config.eventsExpiresAt);
  return pageSchema.parse(
    await rpc(config, "events/poll", {
      name,
      cursor,
      arguments: eventFilter,
      maxEvents,
    }),
  );
}

export async function verifyReadSession(config: Config) {
  checkExpiry(config.stateExpiresAt);
  const session = z
    .object({
      authenticated: z.boolean(),
      permissions: z.array(z.string()).optional(),
      scopes: z.array(z.string()).optional(),
      expiresAt: z.iso.datetime().optional(),
    })
    .parse(await json(config, "/api/auth/session", config.stateToken));
  if (!session.authenticated) throw new CliError(denied);
  const permissions = session.permissions ?? session.scopes;
  if (permissions?.length !== 1 || permissions[0] !== "orchestration:read")
    throw new CliError("需要仅含 orchestration:read 的只读授权。");
  checkExpiry(session.expiresAt);
}
