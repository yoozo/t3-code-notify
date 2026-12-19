import assert from "node:assert/strict";
import test from "node:test";
import { parseSnapshot, maxResponseBytes } from "../../dist/t3/snapshot.js";

const reply = {
  role: "assistant",
  streaming: false,
  threadId: "t",
  runId: "r",
  createdAt: "2026-12-19T10:00:00Z",
  text: '最新的回复 🐈 "ok"',
};
const data = JSON.stringify({
  projection: {
    thread: { id: "t", title: "中文" },
    messages: [
      reply,
      { ...reply, text: "older", createdAt: "2026-12-18T10:00:00Z" },
      { ...reply, text: "other", runId: "other" },
      { ...reply, text: "private", notification: {} },
      { ...reply, text: "partial", streaming: true },
    ],
    runs: [{ id: "r", status: "completed", details: "unused" }],
    runtimeRequests: [
      { id: "q", status: "pending", payload: { command: "private" } },
    ],
    turnItems: [{ text: "unused" }],
  },
});
test("streamed snapshots discard unrelated content and retain only the requested preview", async () => {
  for (const runId of [undefined, "r"]) {
    const bytes = Buffer.from(data);
    const body = new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    const { snapshot, preview } = await parseSnapshot(body, "t", runId);
    assert.deepEqual(snapshot.projection, {
      thread: { id: "t", title: "中文" },
      runs: [{ id: "r", status: "completed" }],
      runtimeRequests: [{ id: "q", status: "pending" }],
      ...(runId ? { messages: [] } : {}),
    });
    assert.equal(preview, runId ? reply.text : undefined);
  }
});
test("truncated JSON cannot authorize delivery even after a valid projection", async () => {
  await assert.rejects(
    parseSnapshot(new Response(data.slice(0, -1)).body, "t"),
  );
});
test("discarded fields count toward the snapshot byte limit", async () => {
  const chunk = Buffer.alloc(65536, 97);
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from('{"unused":"'));
      for (let n = 0; n < maxResponseBytes; n += chunk.length)
        controller.enqueue(chunk);
      controller.close();
    },
  });
  await assert.rejects(parseSnapshot(body, "t"), /too large|大小上限/);
});
