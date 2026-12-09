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
