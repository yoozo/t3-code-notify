import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes } from "mdast";

type Style = { bold?: boolean; italic?: boolean; code?: boolean };
type Span = {
  type: "text" | "link";
  text: string;
  style?: Style;
  url?: string;
};

// Inline formatting is independent of the surrounding Slack block.
function* spans(node: Nodes, style: Style = {}, url?: string): Generator<Span> {
  if (node.type === "definition" || node.type === "html") return;
  if (node.type === "strong" || node.type === "heading")
    style = { ...style, bold: true };
  if (node.type === "emphasis") style = { ...style, italic: true };
  if (node.type === "inlineCode") style = { ...style, code: true };
  if (
    node.type === "link" &&
    /^https?:$/.test(URL.parse(node.url)?.protocol ?? "")
  )
    url = node.url;
  if ("children" in node) {
    for (const child of node.children) {
      if (
        child.type === "definition" ||
        child.type === "thematicBreak" ||
        child.type === "html"
      )
        continue;
      yield* spans(child, style, url);
    }
  } else {
    const text =
      "value" in node
        ? node.value
        : "alt" in node
          ? node.alt
          : node.type === "break"
            ? "\n"
            : "";
    if (text)
      yield {
        type: url ? "link" : "text",
        text:
          node.type === "code" || node.type === "break"
            ? text
            : text.replace(/\s+/gu, " "),
        ...(url && { url }),
        ...(Object.keys(style).length && { style }),
      };
  }
}
type Row = {
  node: Nodes;
  type: "rich_text_section" | "rich_text_quote" | "rich_text_preformatted";
  list?: { style: "ordered" | "bullet"; index: number; indent: number };
};

function* rows(node: Nodes, quoted = false, depth = 0): Generator<Row> {
  switch (node.type) {
    case "root":
    case "blockquote":
    case "listItem":
      for (const child of node.children)
        yield* rows(child, quoted || node.type === "blockquote", depth);
      break;
    case "list":
      for (const [i, item] of node.children.entries()) {
        for (const row of rows(item, quoted, depth + 1)) {
          yield row.list
            ? row
            : {
                ...row,
                list: {
                  style: node.ordered ? "ordered" : "bullet",
                  index: (node.start ?? 1) + i,
                  indent: Math.min(depth, 8),
                },
              };
        }
      }
      break;
    case "code":
      yield { type: "rich_text_preformatted", node };
      break;
    case "paragraph":
    case "heading":
      yield { type: quoted ? "rich_text_quote" : "rich_text_section", node };
  }
}

type Section = { type: Row["type"]; elements: Span[] };
type List = {
  type: "rich_text_list";
  style: "ordered" | "bullet";
  offset: number;
  indent: number;
  elements: Section[];
};

export function markdownPreview(source: string, maxChars?: number) {
  const elements: (Section | List)[] = [];
  const lines: string[] = [];
  let remaining = maxChars ?? Infinity;
  for (const row of rows(fromMarkdown(source))) {
    const content: Span[] = [];
    let truncated = false;
    for (const span of spans(row.node)) {
      if (remaining === Infinity) {
        content.push(span);
        continue;
      }
      const chars = Array.from(span.text);
      if (chars.length > remaining) {
        if (remaining)
          content.push({ ...span, text: chars.slice(0, remaining).join("") });
        content.push({ type: "text", text: "…" });
        truncated = true;
        break;
      }
      content.push(span);
      remaining -= chars.length;
    }
    if (!content.length) continue;
    const section: Section = { type: row.type, elements: content };
    let prefix = "";
    if (row.list) {
      const { style, index, indent } = row.list;
      elements.push({
        type: "rich_text_list",
        style,
        offset: style === "ordered" ? index - 1 : 0,
        indent,
        elements: [{ type: "rich_text_section", elements: content }],
      });
      prefix = style === "ordered" ? `${index}. ` : "• ";
    } else elements.push(section);
    lines.push(prefix + content.map((s) => s.text).join(""));
    if (truncated) break;
  }
  return { elements, text: lines.join("\n") };
}
