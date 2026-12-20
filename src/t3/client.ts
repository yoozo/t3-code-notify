import { t } from "../language.js";
import { getStreamAsBuffer, MaxBufferError } from "get-stream";
import { z } from "zod";
import {
  AuthorizationError,
  CliError,
  rethrowAuthorization,
  type Config,
} from "../config.js";

import { parseSnapshot, maxResponseBytes, tooLarge } from "./snapshot.js";
import { requireLiveHost } from "./host.js";
const version = "2026-07-28";
export const extension = "io.modelcontextprotocol/events";
export const incompatible = t(
  "Incompatible protocol or data format. Check your T3 version (target v0.1.13).",
  "协议或数据格式不兼容，请检查 T3 版本（目标 v0.1.13）。",
);
export const denied = t(
  "Invalid or insufficient authorization. Run t3-reminder configure again.",
  "授权无效或不足，请重新运行 configure。",
);
async function responseBody(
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
    if (res.status === 401 || res.status === 403)
      throw new AuthorizationError(denied);
    throw new CliError(
      res.ok
        ? incompatible
        : t(
            `Read failed (HTTP ${res.status}).`,
            `读取失败，HTTP ${res.status}。`,
          ),
    );
  }
  if (!res.body) throw new CliError(incompatible);
  return res.body;
}
export async function json(
  config: Config,
  path: string,
  token: string,
  init: RequestInit = {},
) {
  const body = await responseBody(config, path, token, init);
  try {
    const data = await getStreamAsBuffer(body, {
      maxBuffer: maxResponseBytes,
    });
    return JSON.parse(data.toString());
  } catch (error) {
    if (error instanceof MaxBufferError) throw tooLarge();
    throw error;
  }
}
export async function rpc(
  config: Config,
  method: string,
  params: Record<string, unknown> = {},
  credential = config.eventsToken,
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
          name: "t3-reminder",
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
      await json(config, "/mcp", credential, {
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
  return json(config, `/api/orchestration/${path}`, config.stateToken, {
    headers: { "x-t3-orchestration-protocol": "2" },
  });
}
const thread = z.object({
  id: z.string().min(1),
  title: z.string().optional().catch(undefined),
  projectId: z.string().optional().catch(undefined),
  lastVisitedAt: z.iso
    .datetime({ offset: true })
    .transform(Date.parse)
    .optional()
    .catch(undefined),
});
const shellThread = thread.extend({
  latestRunId: z.string().nullish(),
  latestRunRequestedAt: z.iso
    .datetime({ offset: true })
    .transform(Date.parse)
    .nullish(),
  latestUserAuthoredMessageAt: z.iso
    .datetime({ offset: true })
    .transform(Date.parse)
    .nullish(),
  latestRunBackgroundWake: z.boolean().optional(),
  activeRunId: z.string().nullish(),
  pendingBackgroundTasks: z.array(z.object({ kind: z.string() })).optional(),
});
export type ShellThread = z.infer<typeof shellThread>;
export async function readShell(config: Config) {
  return z
    .object({
      threads: z.array(shellThread),
      archivedThreads: z.array(shellThread),
      projects: z
        .array(z.object({ id: z.string(), title: z.string() }))
        .catch([]),
    })
    .parse(await read(config, "shell"));
}
function shortTitle(title?: string) {
  return title?.replace(/\s+/gu, " ").trim().slice(0, 150) || undefined;
}

export async function readNoticeContext(config: Config, threadId: string) {
  const shell = await readShell(config).catch(rethrowAuthorization);
  const thread =
    shell?.threads.find((t) => t.id === threadId) ??
    shell?.archivedThreads.find((t) => t.id === threadId);
  const project = shortTitle(
    shell?.projects.find((p) => p.id === thread?.projectId)?.title,
  );
  const parts = [config.environmentId ?? "", threadId];
  const url = parts.every(
    (id) => id && id !== "." && id !== ".." && id.isWellFormed(),
  )
    ? `t3code://threads/${parts.map(encodeURIComponent).join("/")}`
    : undefined;
  return {
    thread,
    lastVisitedAt: thread?.lastVisitedAt,
    location: { project, url, session: shortTitle(thread?.title) },
  };
}

export async function readResultDetail(
  config: Config,
  threadId: string,
  runId?: string,
) {
  const detail = await readThread(config, threadId, runId).catch(
    rethrowAuthorization,
  );
  if (!detail) return;
  return {
    lastVisitedAt: detail.thread.lastVisitedAt,
    session: shortTitle(detail.thread.title),
    preview: detail.preview,
  };
}
async function fetchSnapshot(config: Config, threadId: string, runId?: string) {
  if (!threadId || threadId === "." || threadId === "..")
    throw new CliError(incompatible);
  const body = await responseBody(
    config,
    `/api/orchestration/threads/${encodeURIComponent(threadId)}`,
    config.stateToken,
    {
      headers: { "x-t3-orchestration-protocol": "2" },
    },
  );
  return parseSnapshot(body, threadId, runId);
}
export async function readFullThread(config: Config, threadId: string) {
  return (await fetchSnapshot(config, threadId)).snapshot;
}
export async function readThread(
  config: Config,
  threadId: string,
  runId?: string,
) {
  const { snapshot, preview } = await fetchSnapshot(config, threadId, runId);
  const { projection } = z
    .object({
      projection: z.object({
        thread: thread.extend({ id: z.literal(threadId) }),
        runs: z.array(z.unknown()),
        runtimeRequests: z.array(z.unknown()),
      }),
    })
    .parse(snapshot);
  return { ...projection, preview };
}
export const eventFilter = { includeSubagentChildren: true } as const;
export async function poll(
  config: Config,
  name: string,
  cursor: string | null,
  maxEvents?: number,
) {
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
  const session = z
    .object({
      authenticated: z.boolean(),
      permissions: z.array(z.string()).optional(),
      scopes: z.array(z.string()).optional(),
    })
    .parse(await json(config, "/api/auth/session", config.stateToken));
  if (!session.authenticated) throw new AuthorizationError(denied);
  const permissions = session.permissions ?? session.scopes;
  if (permissions?.length !== 1 || permissions[0] !== "orchestration:read")
    throw new AuthorizationError(
      t(
        "Use a read-only credential with only the orchestration:read scope.",
        "需要仅含 orchestration:read 的只读授权。",
      ),
    );
}
