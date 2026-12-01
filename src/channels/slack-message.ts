import type { Notice } from "./channel.js";
import type { Templates } from "../templates.js";
import { markdownPreview } from "./markdown-preview.js";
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
  const preview =
    notice.preview &&
    notice.category === "result" &&
    templates.result.showPreview
      ? markdownPreview(notice.preview, templates.result.maxPreviewChars)
      : undefined;
  const body = preview?.elements.length
    ? preview
    : {
        text: detail,
        elements: [
          {
            type: "rich_text_section",
            elements: [{ type: "text", text: detail }],
          },
        ],
      };
  const icon = { result: "💬", approval: "✋", question: "❓" }[
    notice.category
  ];
  const { month, day, hour, minute } = Object.fromEntries(
    clock.formatToParts(notice.occurredAt).map((p) => [p.type, p.value]),
  );
  const session = notice.session || "查看会话";
  const time = `${month}-${day} ${hour}:${minute}（北京时间）`;
  const meta = [notice.project, time].filter(Boolean).join(" · ");
  return {
    text: `${icon} ${session} · ${title}\n${body.text}\n${meta}`
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;"),
    mrkdwn: false,
    unfurl_links: false,
    unfurl_media: false,
    blocks: [
      { type: "divider" },
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_section",
            elements: [
              { type: "text", text: `${icon} ` },
              notice.url
                ? {
                    type: "link",
                    url: notice.url,
                    text: session,
                    style: { bold: true },
                  }
                : { type: "text", text: session, style: { bold: true } },
              { type: "text", text: ` · ${title}`, style: { bold: true } },
            ],
          },
        ],
      },
      {
        type: "rich_text",
        elements: body.elements,
      },
      { type: "context", elements: [{ type: "plain_text", text: meta }] },
    ],
  };
}
