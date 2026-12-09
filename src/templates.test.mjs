import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadTemplates } from "../dist/templates.js";

test("templates override only selected fields and reject invalid edits", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "templates-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = loadTemplates(dir);
  const path = join(dir, "templates.yaml");
  writeFileSync(path, "# 自定义标题\nresult:\n  title: 完成了\n");
  assert.deepEqual(loadTemplates(dir), {
    ...original,
    result: { ...original.result, title: "完成了" },
  });
  for (const raw of [
    '{"result":{"maxPreviewChars":0}}',
    "{",
    '{"secret":"PRIVATE"}',
    '{"result":{"title":""}}',
  ]) {
    writeFileSync(path, raw);
    assert.throws(
      () => loadTemplates(dir),
      (error) =>
        error.message.includes("templates.yaml") &&
        !error.message.includes("PRIVATE"),
    );
  }
});

test("legacy templates migrate once into a commented YAML file; later edits win", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "legacy-templates-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = join(dir, "templates.json"),
    yaml = join(dir, "templates.yaml");
  const raw = JSON.stringify({
    result: { showPreview: false, maxPreviewChars: 65 },
    question: { detail: "第一行\n第二行" },
  });
  writeFileSync(old, raw);
  const migrated = loadTemplates(dir);
  assert.equal(migrated.result.maxPreviewChars, 65);
  assert.equal(migrated.result.showPreview, false);
  assert.equal(migrated.question.detail, "第一行\n第二行");
  assert.equal(readFileSync(old, "utf8"), raw);
  assert.match(readFileSync(yaml, "utf8"), /#.*默认显示全文/);
  writeFileSync(yaml, "# 我的注释\nresult:\n  maxPreviewChars: 20\n");
  assert.equal(loadTemplates(dir).result.maxPreviewChars, 20);
  assert.match(readFileSync(yaml, "utf8"), /我的注释/);
});
