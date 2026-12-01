import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  loadTemplates,
  slackMessage,
} from "../../dist/channels/slack-message.js";

test("templates use Beijing event time and override only selected fields", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "templates-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = loadTemplates(dir);
  const notice = {
    category: "result",
    session: "abc",
    occurredAt: Date.parse("2026-11-11T16:07:00Z"),
  };
  assert.match(slackMessage(notice, original).text, /11-12 00:07（北京时间）/);
  const path = join(dir, "templates.json");
  writeFileSync(path, JSON.stringify({ result: { title: "完成了" } }));
  assert.deepEqual(loadTemplates(dir), {
    ...original,
    result: { ...original.result, title: "完成了" },
  });
  for (const raw of ["{", '{"secret":"PRIVATE"}', '{"result":{"title":""}}']) {
    writeFileSync(path, raw);
    assert.throws(
      () => loadTemplates(dir),
      (error) =>
        error.message.includes("templates.json") &&
        !error.message.includes("PRIVATE"),
    );
  }
});
