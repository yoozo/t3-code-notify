import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadTemplates } from "../../dist/templates.js";
import { slackMessage } from "../../dist/channels/slack-message.js";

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

test("reply previews keep Markdown styles on truncation and plain notification text", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "preview-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const notice = {
    category: "result",
    session: "讨论",
    occurredAt: 0,
    preview: `建议 **重点** [文档](https://example.com) 和 \`node\` **${"字".repeat(150)}**\n\n另一段`,
  };
  const full = slackMessage(notice, loadTemplates(dir));
  assert.match(full.text, /另一段/);
  assert.ok(JSON.stringify(full.blocks).includes("字".repeat(150)));
  writeFileSync(
    join(dir, "templates.yaml"),
    "result:\n  maxPreviewChars: 120\n",
  );
  const message = slackMessage(notice, loadTemplates(dir));
  const spans = message.blocks[2].elements[0].elements;
  assert.ok(spans.some((s) => s.style?.bold && s.text === "重点"));
  assert.ok(spans.some((s) => s.type === "link" && s.text === "文档"));
  assert.ok(spans.some((s) => s.style?.code && s.text === "node"));
  assert.equal(Array.from(spans.map((s) => s.text).join("")).length, 121);
  assert.doesNotMatch(message.text, /\*\*|https:|另一段/);
  notice.preview = [
    "# Markdown 格式测试",
    "这是一段包含 **粗体**、*斜体* 和 `行内代码` 的文字。",
    "- 第一项\n- 第二项",
    "> 这是一段引用。",
    "```text\n你好，Codex!\n  下一行\n```",
  ].join("\n\n");
  const multi = slackMessage(notice, loadTemplates(dir));
  const blocks = multi.blocks[2].elements;
  assert.deepEqual(
    blocks.map((b) => b.type),
    [
      "rich_text_section",
      "rich_text_section",
      "rich_text_list",
      "rich_text_list",
      "rich_text_quote",
      "rich_text_preformatted",
    ],
  );
  assert.ok(blocks[1].elements.some((s) => s.style?.italic));
  assert.match(
    multi.text,
    /• 第一项\n• 第二项\n这是一段引用。\n你好，Codex!\n {2}下一行/,
  );
});
