import assert from "node:assert/strict";
import test from "node:test";
import * as requests from "../../dist/t3/requests.js";
import { AuthorizationError } from "../../dist/config.js";

const created = "2026-12-01T00:00:00.000Z";
const input = {
  type: "thread.needs_input",
  kind: "approval",
  threadId: "thread/one",
  requestId: "request-a",
  occurredAt: created,
};

test("projected requests normalize protocol kinds before reminder recovery", () => {
  for (const [kind, normalized] of [
    ["command", "approval"],
    ["permission", "approval"],
    ["mcp-elicitation", "user_input"],
  ]) {
    assert.deepEqual(
      requests.parseProjectedRequest("t", {
        id: "r",
        status: "pending",
        kind,
        createdAt: created,
      }),
      {
        pending: {
          threadId: "t",
          requestId: "r",
          occurredAt: created,
          kind: normalized,
        },
      },
    );
  }
  assert.deepEqual(
    requests.parseProjectedRequest("t", { id: "r", status: "resolved" }),
    { terminalId: "r" },
  );
  assert.equal(
    requests.parseProjectedRequest("t", {
      id: "r",
      status: "pending",
      kind: "unknown",
      createdAt: created,
    }),
    undefined,
  );
});

test("authorization refusal cannot be mistaken for an unknown pending request", async () => {
  const error = new AuthorizationError("请重新运行 configure");
  await assert.rejects(
    requests.recheckRequest(
      async () => {
        throw error;
      },
      "t",
      "r",
    ),
    (caught) => caught === error,
  );
});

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

test("recovery skips only requests known to predate this process", () => {
  const start = Date.parse(created);
  const row = { id: "r", status: "resolved", createdAt: created };
  assert.equal(requests.parseProjectedRequest("t", row, start + 1), undefined);
  assert.deepEqual(requests.parseProjectedRequest("t", row, start), {
    terminalId: "r",
  });
  assert.deepEqual(
    requests.parseProjectedRequest(
      "t",
      { ...row, createdAt: undefined },
      start,
    ),
    { terminalId: "r" },
  );
});
