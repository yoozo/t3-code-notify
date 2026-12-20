import type { Question } from "../t3/pending-request.js";
import { noticeMeta, type Notice } from "./channel.js";
import type { Templates } from "../templates.js";

function truncate(text: string, limit: number) {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

export function telegramMessage(
  notice: Notice,
  templates: Templates,
  redirectQuestion = false,
) {
  const { category, session, project, preview } = notice;
  const { title, detail } = templates[category];
  const { icon, time } = noticeMeta(notice);
  const header = [
    `${icon} ${title}`,
    project && `📁 ${truncate(project, 150)}`,
    session && `💭 ${truncate(session, 150)}`,
  ]
    .filter(Boolean)
    .join("\n");
  const footer = `🕐 ${time}`;
  const available = 4096 - header.length - footer.length - 4;
  const body =
    category === "result" && templates.result.showPreview && preview?.trim()
      ? truncate(
          preview,
          Math.min(available, templates.result.maxPreviewChars ?? available),
        )
      : detail;
  return [
    header,
    redirectQuestion && category === "question"
      ? `${body}\n请回到 T3 处理。`
      : body,
    footer,
  ]
    .join("\n\n")
    .toWellFormed();
}

export function questionMessage(
  notice: Notice,
  templates: Templates,
  q: Question,
  key: string,
) {
  const description = [
    q.header,
    q.question,
    ...q.options.map((o, i) =>
      [`${i + 1}. ${o.label}`, o.description, o.preview]
        .filter(Boolean)
        .join("\n"),
    ),
  ]
    .filter(Boolean)
    .join("\n\n");
  const text = telegramMessage(notice, {
    ...templates,
    question: { ...templates.question, detail: description },
  });
  // Never present a choice whose context was truncated. Reserve room for the final status.
  if (text.length > 3850) return;
  const buttons = q.options.map((o, i) => ({
    text: o.label,
    callback_data: `r:${key}:${i}`,
  }));
  return {
    text,
    markup: {
      inline_keyboard:
        buttons.length === 2 && buttons.every((b) => b.text.length <= 12)
          ? [buttons]
          : buttons.map((b) => [b]),
    },
  };
}
