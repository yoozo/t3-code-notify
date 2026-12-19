import { parseArgs } from "node:util";

// Help and argument errors need a language before Commander dispatches an action.
const { values } = parseArgs({
  strict: false,
  allowPositionals: true,
  options: { lang: { type: "string" }, json: { type: "boolean" } },
});
export const chinese = (values.lang ?? process.env.T3_NOTIFY_LANG) === "zh";
export const json = values.json === true;

export function t(en: string, zh: string) {
  return chinese ? zh : en;
}
