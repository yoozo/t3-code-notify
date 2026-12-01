import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CliError, dataPath } from "../config.js";
import type { Notice } from "./channel.js";

const copy = z.strictObject({
  title: z
    .string()
    .trim()
    .min(1)
    .max(150)
    .regex(/^[^\r\n]+$/),
  detail: z.string().trim().min(1).max(500),
});
type Templates = Record<Notice["category"], z.infer<typeof copy>> & {
  result: { showPreview: boolean };
};
const defaults: Templates = {
  result: {
    showPreview: true,
    title: "💬 T3 · 回复结束",
    detail: "这轮结果仍未读，可以回到会话查看。",
  },
  approval: {
    title: "✋ T3 · 等待审批",
    detail: "这项审批仍待处理，请回到会话确认。",
  },
  question: { title: "❓ T3 · 等待回答", detail: "这个问题仍在等你回答。" },
};
const override = copy.partial().optional();
const overrides = z.strictObject({
  result: copy.extend({ showPreview: z.boolean() }).partial().optional(),
  approval: override,
  question: override,
});

export function loadTemplates(directory = dataPath()): Templates {
  const path = join(directory, "templates.json");
  try {
    const custom = overrides.parse(JSON.parse(readFileSync(path, "utf8")));
    return {
      result: { ...defaults.result, ...custom.result },
      approval: { ...defaults.approval, ...custom.approval },
      question: { ...defaults.question, ...custom.question },
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaults;
    throw new CliError(`无法加载提醒模板，请检查 ${path} 的权限及内容格式。`);
  }
}

const clock = new Intl.DateTimeFormat("en", {
  timeZone: "Asia/Shanghai",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function slackMessage(notice: Notice, templates: Templates) {
  const { title, detail } = templates[notice.category];
  const quote = notice.preview ?? detail;
  const { month, day, hour, minute } = Object.fromEntries(
    clock.formatToParts(notice.occurredAt).map((p) => [p.type, p.value]),
  );
  const project = notice.project ? `📁 ${notice.project}\n` : "";
  const session = notice.session || "查看会话";
  const time = `🕒 ${month}-${day} ${hour}:${minute}（北京时间）`;
  const meta = `${project}🔗 ${session}\n${time}`;
  return {
    text: `${title}\n${meta}\n${quote}`
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;"),
    mrkdwn: false,
    unfurl_links: false,
    unfurl_media: false,
    blocks: [
      { type: "header", text: { type: "plain_text", text: title } },
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_section",
            elements: [
              { type: "text", text: `${project}🔗 ` },
              notice.url
                ? { type: "link", url: notice.url, text: session }
                : { type: "text", text: session },
              { type: "text", text: `\n${time}` },
            ],
          },
        ],
      },
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_quote",
            elements: [{ type: "text", text: quote }],
          },
        ],
      },
    ],
  };
}
