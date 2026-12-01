import assert from "node:assert/strict";
import test from "node:test";
import * as requests from "../../dist/t3/requests.js";

const created = "2026-12-01T00:00:00.000Z";
const input = {
  type: "thread.needs_input",
  kind: "approval",
  threadId: "thread/one",
  requestId: "request-a",
  occurredAt: created,
};

test("poll occurrence preserves request identity and original time, dropping details", () => {
  assert.deepEqual(
    requests.parseRequestEvent({
      timestamp: "2026-12-02T00:00:00Z",
      data: { ...input, details: "private approval content" },
    }),
    input,
  );
});

test("a resolved event identifies the individual approval or question and its terminal status", () => {
  for (const resolution of ["resolved", "expired", "cancelled"]) {
    const data = {
      ...input,
      type: "thread.input_resolved",
      kind: "user_input",
      requestId: "request-b",
      resolution,
    };
    assert.deepEqual(requests.parseRequestEvent({ data }), data);
  }
  for (const change of [
    { kind: "unknown" },
    { occurredAt: "today" },
    { requestId: "" },
    { threadId: null },
    { type: "thread.run_settled" },
    { type: "thread.input_resolved", resolution: "pending" },
  ]) {
    assert.equal(
      requests.parseRequestEvent({ data: { ...input, ...change } }),
      undefined,
    );
  }
});

test("opening the thread and answering one question leaves its sibling approval pending", async () => {
  const readFullThread = async (id) => {
    assert.equal(id, input.threadId);
    return {
      projection: {
        thread: { id, lastVisitedAt: "2026-12-01T03:01:02Z" },
        runtimeRequests: [
          { id: "request-b", status: "resolved" },
          { id: "request-a", status: "pending" },
        ],
      },
    };
  };
  assert.equal(
    await requests.recheckRequest(readFullThread, input.threadId, "request-b"),
    "terminal",
  );
  assert.equal(
    await requests.recheckRequest(readFullThread, input.threadId, "request-a"),
    "pending",
  );
});

test("only one matching request in the right snapshot can confirm its status", async () => {
  for (const [threadId, rows, expected] of [
    ["thread/one", [{ id: "r", status: "expired" }], "terminal"],
    ["thread/one", [{ id: "r", status: "cancelled" }], "terminal"],
    ["another", [{ id: "r", status: "pending" }], "unknown"],
    ["thread/one", [], "unknown"],
    ["thread/one", [{ id: "r", status: "new-status" }], "unknown"],
    [
      "thread/one",
      [
        { id: "r", status: "resolved" },
        { id: "r", status: "pending" },
      ],
      "unknown",
    ],
    ["thread/one", null, "unknown"],
  ]) {
    const read = async () => ({
      projection: { thread: { id: threadId }, runtimeRequests: rows },
    });
    assert.equal(
      await requests.recheckRequest(read, input.threadId, "r"),
      expected,
    );
  }
  assert.equal(
    await requests.recheckRequest(
      async () => {
        throw new Error("unreachable");
      },
      input.threadId,
      "r",
    ),
    "unknown",
  );
});

test("the full-thread reader encodes the ID and uses the ordinary read-only credential", async (t) => {
  const { createServer } = await import("node:http");
  const { mkdir, mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = await mkdtemp(join(tmpdir(), "notify-request-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const previous = process.env.T3CODE_HOME;
  process.env.T3CODE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.T3CODE_HOME;
    else process.env.T3CODE_HOME = previous;
  });
  const { readFullThread } = await import("../../dist/t3/client.js");
  const calls = [];
  const server = createServer((req, res) => {
    calls.push([
      req.method,
      req.url,
      req.headers.authorization,
      req.headers["x-t3-orchestration-protocol"],
    ]);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        projection: {
          thread: { id: input.threadId },
          runtimeRequests: [{ id: input.requestId, status: "pending" }],
        },
      }),
    );
  });
  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  await mkdir(join(home, "userdata"));
  await writeFile(
    join(home, "userdata/server-runtime.json"),
    JSON.stringify({ pid: process.pid, origin }),
  );
  const config = {
    origin,
    stateToken: "test-state",
    eventsToken: "test-events",
  };
  const read = (id) => readFullThread(config, id);
  assert.equal(
    await requests.recheckRequest(read, input.threadId, input.requestId),
    "pending",
  );
  for (const id of [".", "..", ""]) await assert.rejects(() => read(id));
  assert.deepEqual(calls, [
    [
      "GET",
      "/api/orchestration/threads/thread%2Fone",
      "Bearer test-state",
      "2",
    ],
  ]);
});
