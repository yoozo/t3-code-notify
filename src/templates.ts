import { readFileSync, writeFileSync, linkSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { parse, parseDocument } from "yaml";
import { z } from "zod";
import { CliError, dataDirectory } from "./config.js";
import { t } from "./language.js";

const copy = z.strictObject({
  title: z
    .string()
    .trim()
    .min(1)
    .max(150)
    .regex(/^[^\r\n]+$/),
  detail: z.string().trim().min(1).max(500),
});
const result = copy.extend({
  showPreview: z.boolean(),
  maxPreviewChars: z.int().positive().optional(),
});
const complete = z.strictObject({ result, approval: copy, question: copy });
export type Templates = z.output<typeof complete>;
const overrides = z.strictObject({
  result: result.partial().optional(),
  approval: copy.partial().optional(),
  question: copy.partial().optional(),
});
const example = readFileSync(
  new URL("../templates.example.yaml", import.meta.url),
  "utf8",
);
const defaults = complete.parse(parse(example));

function read(path: string) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new CliError(
      t(
        `Cannot read ${path}. Check file permissions.`,
        `无法读取 ${path}，请检查权限。`,
      ),
    );
  }
}
function decode(raw: string, path: string, legacy = false) {
  let data: unknown;
  try {
    if (legacy) data = JSON.parse(raw);
    else {
      const doc = parseDocument(raw);
      if (doc.errors.length) {
        const line = doc.errors[0].linePos?.[0].line ?? 1;
        throw new CliError(
          t(
            `Invalid YAML in ${path}. Check indentation and syntax near line ${line}.`,
            `${path} 的 YAML 格式无效，请检查第 ${line} 行附近的缩进和语法。`,
          ),
        );
      }
      data = doc.contents === null ? {} : doc.toJS();
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(
      t(
        `Invalid format in ${path}. Check the file contents.`,
        `${path} 格式无效，请检查文件内容。`,
      ),
    );
  }
  const checked = overrides.safeParse(data);
  if (!checked.success) {
    const field =
      checked.error.issues[0]?.path.join(".") ||
      t("top-level fields", "顶层字段");
    throw new CliError(
      t(
        `Invalid configuration in ${path}. Check ${field}.`,
        `${path} 配置无效，请检查 ${field}。`,
      ),
    );
  }
  return checked.data;
}

export function loadTemplates(directory = dataDirectory()): Templates {
  const path = join(directory, "templates.yaml");
  let raw = read(path);
  if (raw === undefined) {
    const legacyPath = join(directory, "templates.json");
    const legacy = read(legacyPath);
    let initial = example;
    if (legacy !== undefined) {
      const custom = decode(legacy, legacyPath, true);
      const doc = parseDocument(example);
      for (const [group, fields] of Object.entries(custom)) {
        for (const [key, value] of Object.entries(fields))
          doc.setIn([group, key], value);
      }
      initial = doc.toString();
    }
    // Publish a complete file only if no editor or other process created it first.
    const temp = join(directory, `.templates-${randomUUID()}.tmp`);
    writeFileSync(temp, initial, { flag: "wx", mode: 0o600 });
    try {
      linkSync(temp, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      unlinkSync(temp);
    }
    raw = readFileSync(path, "utf8");
  }
  const custom = decode(raw, path);
  return {
    result: { ...defaults.result, ...custom.result },
    approval: { ...defaults.approval, ...custom.approval },
    question: { ...defaults.question, ...custom.question },
  };
}
