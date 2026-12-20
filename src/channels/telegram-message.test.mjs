import test from "node:test";
import assert from "node:assert/strict";
import { telegramMessage } from "../../dist/channels/telegram-message.js";

const templates = {
  result: { title: "完成", detail: "查看结果", showPreview: true },
  question: { title: "等待回答", detail: "请回答" },
  approval: { title: "等待审批", detail: "请审批" },
};
const notice = {
  category: "result",
  occurredAt: Date.UTC(2026, 11, 20, 6, 32),
  project: "项目",
  session: "测试",
  preview: "PRIVATE-preview",
};

test("Telegram keeps titles, time and complete emoji within the single-message limit", () => {
  const message = telegramMessage(
    { ...notice, preview: "🌟".repeat(5000) },
    templates,
  );
  assert.ok(message.length <= 4096 && message.length >= 4095);
  assert.ok(message.isWellFormed());
  assert.match(message, /💬 完成\n📁 项目\n💭 测试/);
  assert.match(message.slice(-40), /…\n\n🕐 12-20 14:32（北京时间）$/);
  assert.match(
    telegramMessage(notice, {
      result: { ...templates.result, maxPreviewChars: 4 },
    }),
    /PRI…/,
  );
});
test("Telegram only includes previews for enabled result messages", () => {
  for (const category of ["question", "approval", "result"]) {
    const message = telegramMessage(
      { ...notice, category },
      { ...templates, result: { ...templates.result, showPreview: false } },
    );
    assert.ok(message.includes(templates[category].detail));
    assert.doesNotMatch(message, /PRIVATE/);
  }
  assert.match(
    telegramMessage({ ...notice, preview: "" }, templates),
    /查看结果/,
  );
});
