import { readFileSync } from "node:fs";
import { styleText } from "node:util";
import { chinese, json, t } from "../language.js";

export const version: string = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
).version;

export function heading() {
  console.log(styleText("bold", `T3 Reminder v${version}`));
}

// Our Chinese labels and full-width punctuation occupy two terminal columns.
export function labelWidth(label: string) {
  return Array.from(label).reduce(
    (n, ch) => n + (ch.charCodeAt(0) > 127 ? 2 : 1),
    0,
  );
}

export function row(label: string, value: string | number) {
  const width = labelWidth(label);
  console.log(
    `  ${label}${" ".repeat(Math.max(2, (chinese ? 14 : 19) - width))}${value}`,
  );
}

export function indicator(state: "ok" | "warning" | "error", message: string) {
  const color = { ok: "green", warning: "yellow", error: "red" } as const;
  return styleText(color[state], `● ${message}`);
}

export function printError(message: string) {
  if (json) console.log(JSON.stringify({ ok: false, error: message }));
  else
    console.error(
      styleText("red", t("Error", "错误"), { stream: process.stderr }),
      message,
    );
}
