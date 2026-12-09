import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadTemplates } from "../../dist/templates.js";
import { slackMessage } from "../../dist/channels/slack-message.js";

test("messages show the event time in Beijing time", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "message-time-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const message = slackMessage(
    { category: "result", occurredAt: Date.parse("2026-11-11T16:07:00Z") },
    loadTemplates(dir),
  );
  assert.match(message.text, /11-12 00:07（北京时间）/);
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
