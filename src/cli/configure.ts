import { t } from "../language.js";
import { getStreamAsBuffer, MaxBufferError } from "get-stream";
import { input, number, password } from "@inquirer/prompts";
import { z } from "zod";
import {
  CliError,
  tokenSettings,
  token,
  settingsSchema,
  defaults,
  currentConfig,
  save,
} from "../config.js";
import { localOrigin, localEnvironmentId } from "../t3/host.js";
import { printError } from "./output.js";

// Accept older piped session records, but keep only the two user-supplied tokens.
const session = z.object({
  token,
  scopes: z.tuple([z.literal("orchestration:read")]),
});
const legacyInput = settingsSchema
  .extend({
    stateSession: session.extend({ subject: z.literal("cli-issued-session") }),
    eventsSession: session.extend({ subject: z.literal("mcp-client") }),
  })
  .transform(({ stateSession, eventsSession, ...settings }) => ({
    ...settings,
    stateToken: stateSession.token,
    eventsToken: eventsSession.token,
  }));

async function readInput() {
  try {
    const data = await getStreamAsBuffer(process.stdin, { maxBuffer: 65536 });
    return JSON.parse(data.toString());
  } catch (error) {
    if (error instanceof MaxBufferError)
      throw new CliError(
        t("Configuration input exceeds 64 KiB.", "配置输入超过 64 KiB。"),
      );
    throw new CliError(
      t(
        "Provide valid JSON on standard input.",
        "请从标准输入提供 JSON 配置。",
      ),
    );
  }
}

// Start with a blank field after an invalid paste so secrets never concatenate.
async function secretPrompt(
  message: string,
  validate: (value: string) => true | string,
  previous?: string,
) {
  if (previous)
    message += t(" (press Enter to keep the current one)", "（回车沿用）");
  for (;;) {
    const entered = await password({ message, mask: "*", toggleMask: false });
    const value = entered === "" && previous ? previous : entered;
    const result = validate(value);
    if (result === true) return value;
    printError(result);
  }
}

function validToken(value: string) {
  return (
    token.safeParse(value).success ||
    t("Paste just the token value.", "请只粘贴 Token 值。")
  );
}

function delayPrompt(message: string, seconds: number) {
  return number({
    message,
    default: seconds,
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
    theme: {
      style: {
        error: () =>
          t(
            "Enter a non-negative whole number of seconds.",
            "请输入非负整数秒。",
          ),
      },
    },
  });
}

async function promptInput(
  previous: ReturnType<typeof currentConfig>["config"],
) {
  const origin = await input({
    message: t("Local T3 URL", "本机 T3 地址"),
    default: previous?.origin ?? (await localOrigin()),
    validate: (value) =>
      settingsSchema.shape.origin.safeParse(value).success ||
      t(
        "Enter the local T3 URL without a path.",
        "请输入本机 T3 地址，不要附带路径。",
      ),
  });
  const slackWebhook = await secretPrompt(
    t("Slack webhook", "Slack Webhook"),
    (value) =>
      settingsSchema.shape.slackWebhook.safeParse(value).success ||
      t(
        "Enter a valid Slack webhook URL.",
        "请输入有效的 Slack Webhook 地址。",
      ),
    previous?.slackWebhook,
  );
  const resultDelaySeconds = await delayPrompt(
    t("Result delay in seconds", "结果等待秒数"),
    previous?.resultDelaySeconds ?? defaults.resultDelaySeconds,
  );
  const inputDelaySeconds = await delayPrompt(
    t("Request delay in seconds", "请求等待秒数"),
    previous?.inputDelaySeconds ?? defaults.inputDelaySeconds,
  );
  const saved =
    previous?.origin === new URL(origin).origin ? previous : undefined;
  if (!saved?.eventsToken)
    console.log(
      t(
        "Use two distinct T3 tokens with only orchestration:read. You manage their expiry. Paste only the token values.",
        "请使用两份不同的 T3 Token，仅授予 orchestration:read 权限并自行管理有效期。只需粘贴 Token 值。",
      ),
    );
  const stateToken = await secretPrompt(
    t(
      "State token (cli-issued-session)",
      "状态读取 Token（cli-issued-session）",
    ),
    validToken,
    saved?.stateToken,
  );
  const eventsToken = await secretPrompt(
    t("Events token (mcp-client)", "事件读取 Token（mcp-client）"),
    (value) =>
      value === stateToken
        ? t(
            "Use a different token for events.",
            "事件读取 Token 必须与状态读取 Token 不同。",
          )
        : validToken(value),
    saved?.eventsToken,
  );
  return {
    origin,
    slackWebhook,
    resultDelaySeconds,
    inputDelaySeconds,
    stateToken,
    eventsToken,
  };
}

export async function configure(stdin: boolean) {
  if (!stdin && (!process.stdin.isTTY || !process.stdout.isTTY))
    throw new CliError(
      t(
        "For non-interactive setup, use t3-reminder configure --stdin.",
        "非交互配置请使用 configure --stdin。",
      ),
    );
  if (stdin && process.stdin.isTTY)
    throw new CliError(
      t(
        "Pipe or redirect JSON into --stdin. For interactive setup, run t3-reminder configure.",
        "--stdin 只接受管道或重定向输入。交互终端请运行 configure。",
      ),
    );
  const previous = currentConfig();
  const fields = stdin ? await readInput() : await promptInput(previous.config);
  const legacy =
    fields &&
    typeof fields === "object" &&
    ("stateSession" in fields || "eventsSession" in fields);
  const parsed = (legacy ? legacyInput : tokenSettings).safeParse(fields);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    throw new CliError(
      t(
        `Invalid configuration. Check ${String(field ?? "the input fields")}.`,
        `配置无效，请检查 ${String(field ?? "输入字段")}。`,
      ),
    );
  }
  if (parsed.data.stateToken === parsed.data.eventsToken)
    throw new CliError(
      t(
        "Use different stateToken and eventsToken values.",
        "stateToken 和 eventsToken 必须不同。",
      ),
    );
  const environmentId = await localEnvironmentId();
  await save({ ...parsed.data, environmentId }, previous.revision);
  console.log(
    t(
      "Configuration saved. Run t3-reminder status to check T3 or t3-reminder test slack to verify the channel.",
      "配置已保存。运行 status 检查 T3，或运行 test slack 验证频道。",
    ),
  );
}
