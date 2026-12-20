import { t } from "../language.js";
import { getStreamAsBuffer, MaxBufferError } from "get-stream";
import { input, number, password, select, confirm } from "@inquirer/prompts";
import { z } from "zod";
import {
  CliError,
  tokenSettings,
  separateReplyToken,
  telegramSettings,
  type Channel,
  type SavedConfig,
  type Source,
  type Settings,
  type TelegramSource,
  envPath,
  slackSource,
  telegramSource,
  variableName,
  selected,
  requireSettings,
  webhook,
  token,
  settingsSchema,
  defaults,
  currentConfig,
  save,
} from "../config.js";
import { localOrigin, localEnvironmentId } from "../t3/host.js";
import {
  resolveTelegram,
  resolveConfig,
  replyBinding,
  usesReferences,
} from "../channel-config.js";
import { printError } from "./output.js";

// Accept older piped session records, but keep only the two user-supplied tokens.
const session = z.object({
  token,
  scopes: z.tuple([z.literal("orchestration:read")]),
});
const legacyInput = settingsSchema
  .safeExtend({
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

async function promptSource(
  label: string,
  schema: z.ZodType<string>,
  previous?: Source,
): Promise<Source> {
  const reference = typeof previous === "object";
  const mode = await select({
    message: label,
    choices: [
      {
        value: "direct",
        name: t(
          "Enter directly (stored in config.json)",
          "直接填写（保存在 config.json）",
        ),
      },
      { value: "env", name: t("Environment variable", "环境变量") },
    ],
    default: reference ? "env" : "direct",
  });
  if (mode === "env") {
    const env = await input({
      message: t("Variable name", "变量名"),
      default: reference ? previous.env : undefined,
      validate: (name) =>
        variableName.safeParse(name).success ||
        t("Enter a variable name.", "请输入合法的变量名。"),
    });
    return { env };
  }
  return secretPrompt(
    label,
    (value) =>
      schema.safeParse(value).success || t("Invalid value.", "输入值无效。"),
    reference ? undefined : previous,
  );
}

function otherUsesReferences(channel: Channel, previous?: SavedConfig) {
  return channel === "slack"
    ? Boolean(previous?.telegram && usesReferences(previous.telegram))
    : typeof previous?.slackWebhook === "object";
}

async function promptChannel(channel: Channel, previous?: SavedConfig) {
  const old = previous?.telegram;
  const fields =
    channel === "slack"
      ? {
          slackWebhook: await promptSource(
            "Slack Webhook",
            webhook,
            previous?.slackWebhook,
          ),
        }
      : {
          telegram: {
            botToken: await promptSource(
              "Telegram Bot Token",
              telegramSettings.shape.botToken,
              old?.botToken,
            ),
            chatId: await promptSource(
              "Telegram Chat ID",
              telegramSettings.shape.chatId,
              old?.chatId,
            ),
          } as TelegramSource,
        };
  let envFile = previous?.envFile;
  const refs = fields.telegram
    ? usesReferences(fields.telegram)
    : typeof fields.slackWebhook === "object";
  if (refs && !otherUsesReferences(channel, previous)) {
    const file = await confirm({
      message: t(
        "Use a private envFile instead of the process environment?",
        "从私有 envFile 读取变量？选择否将读取进程环境。",
      ),
      default: !!envFile,
    });
    envFile = file
      ? await input({
          message: t("Absolute envFile path", "envFile 绝对路径"),
          default: envFile,
          validate: (path) =>
            envPath.safeParse(path).success ||
            t("Use an absolute path.", "请填写绝对路径。"),
        })
      : undefined;
  }
  let confirmedBinding: string | undefined;
  if (fields.telegram) {
    console.log(
      t(
        "Reply previews are on by default. Use a trusted chat.",
        "默认发送回复预览，请选择可信的聊天。",
      ),
    );
    const bot = resolveTelegram(fields.telegram, envFile);
    const reusable =
      old &&
      (usesReferences(old)
        ? previous?.replyBinding === replyBinding(bot)
        : old.botToken === bot.botToken && old.chatId === bot.chatId)
        ? old.replyToken
        : undefined;
    if (
      !bot.chatId.startsWith("-") &&
      (await confirm({
        message: t(
          "Enable single-choice replies for this private bot and chat? Questions will be sent to Telegram and an operation token is required.",
          "确认对当前专属机器人私聊启用单选按钮回复？题目将发送至 Telegram，需要 T3 操作权限。",
        ),
        default: Boolean(reusable),
      }))
    ) {
      confirmedBinding = replyBinding(bot);
      fields.telegram.replyToken = await secretPrompt(
        t(
          "Reply token (mcp-client, orchestration:operate)",
          "回复 Token（mcp-client，orchestration:operate）",
        ),
        validToken,
        reusable,
      );
    }
  }
  return { fields: { ...fields, envFile }, confirmedBinding };
}

async function promptInput(
  previous: SavedConfig | undefined,
  environmentId: string,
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
  const saved =
    previous?.origin === new URL(origin).origin &&
    previous.environmentId === environmentId
      ? previous
      : undefined;
  const channel = await select<Channel>({
    message: t("Notification channel", "通知渠道"),
    choices: [
      { name: "Slack", value: "slack" },
      { name: "Telegram", value: "telegram" },
    ],
    default: saved ? selected(saved) : "slack",
  });
  const { fields: destination, confirmedBinding } = await promptChannel(
    channel,
    saved,
  );
  const resultDelaySeconds = await delayPrompt(
    t("Result delay in seconds", "结果等待秒数"),
    previous?.resultDelaySeconds ?? defaults.resultDelaySeconds,
  );
  const inputDelaySeconds = await delayPrompt(
    t("Request delay in seconds", "请求等待秒数"),
    previous?.inputDelaySeconds ?? defaults.inputDelaySeconds,
  );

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
    confirmedBinding,
    fields: {
      origin,
      slackWebhook: saved?.slackWebhook,
      telegram: saved?.telegram,
      activeChannel: channel,
      ...destination,
      resultDelaySeconds,
      inputDelaySeconds,
      stateToken,
      eventsToken,
    },
  };
}

function invalid(field?: string) {
  return new CliError(
    t(
      `Invalid configuration. Check ${field || "the input fields"}.`,
      `配置无效，请检查 ${field || "输入字段"}。`,
    ),
  );
}

function checkChannel(
  config: Settings,
  target: Channel,
  confirmedBinding?: string,
) {
  if (!separateReplyToken(config))
    throw new CliError(
      t("Use a separate MCP reply token.", "请使用独立的 MCP 回复 Token。"),
    );
  if (target === "slack") {
    resolveConfig(config, target);
    return;
  }
  const source = config.telegram;
  if (!source) throw invalid("telegram");
  const bot = resolveTelegram(source, config.envFile);
  config.replyBinding = undefined;
  if (!bot.replyToken || !usesReferences(source)) return;
  if (bot.chatId.startsWith("-"))
    throw invalid(
      typeof source.chatId === "string"
        ? "telegram.chatId"
        : `telegram.chatId (${source.chatId.env})`,
    );
  // An envFile can change between the interactive confirmation and the final save.
  const binding = replyBinding(bot);
  if (confirmedBinding && binding !== confirmedBinding)
    throw new CliError(
      t(
        "Telegram destination changed. Confirm it again.",
        "Telegram 目标已改变，请重新确认。",
      ),
    );
  config.replyBinding = binding;
}

async function configureChannel(stdin: boolean, channel: Channel) {
  const { config, revision } = requireSettings();
  const { fields, confirmedBinding } = stdin
    ? { fields: await readInput(), confirmedBinding: undefined }
    : await promptChannel(channel, config);
  const shape =
    channel === "slack"
      ? z.strictObject({
          slackWebhook: slackSource,
          envFile: envPath.optional(),
        })
      : z.strictObject({
          telegram: telegramSource,
          envFile: envPath.optional(),
        });
  const patch = shape.safeParse(fields);
  if (!patch.success) throw invalid(patch.error.issues[0]?.path.join("."));
  if (
    "envFile" in patch.data &&
    patch.data.envFile !== config.envFile &&
    otherUsesReferences(channel, config)
  )
    throw new CliError(
      t(
        "Shared envFile. Use a full configuration to change it.",
        "另一渠道也引用了变量，请通过完整配置修改共享 envFile。",
      ),
    );
  if (
    channel === "telegram" &&
    "telegram" in patch.data &&
    patch.data.telegram.replyToken &&
    config.environmentId !== (await localEnvironmentId())
  )
    throw new CliError(
      t(
        "T3 environment changed. Run t3-reminder configure.",
        "T3 环境已更改，请运行 t3-reminder configure。",
      ),
    );
  const next = { ...config, ...patch.data, activeChannel: selected(config) };
  checkChannel(next, channel, confirmedBinding);
  await save(next, revision);
  console.log(
    t(
      `Saved ${channel}. Selected: ${next.activeChannel}. Restart to load any active changes.`,
      `已保存 ${channel}。当前选择 ${next.activeChannel}，如修改了当前渠道请重启生效。`,
    ),
  );
}

export async function configure(stdin: boolean, channel?: Channel) {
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
  if (channel) return configureChannel(stdin, channel);
  const previous = currentConfig();
  const environmentId = await localEnvironmentId();
  const { fields, confirmedBinding } = stdin
    ? { fields: await readInput(), confirmedBinding: undefined }
    : await promptInput(previous.config, environmentId);
  const legacy =
    fields &&
    typeof fields === "object" &&
    ("stateSession" in fields || "eventsSession" in fields);
  const parsed = (legacy ? legacyInput : tokenSettings).safeParse(fields);
  if (!parsed.success) throw invalid(parsed.error.issues[0]?.path.join("."));
  if (parsed.data.stateToken === parsed.data.eventsToken)
    throw new CliError(
      t(
        "Use different stateToken and eventsToken values.",
        "stateToken 和 eventsToken 必须不同。",
      ),
    );
  const next: Settings = { ...parsed.data, environmentId };
  const active = selected(next);
  if (active === "slack" && next.telegram?.replyToken) {
    // An unrelated interactive Slack edit must never reauthorize a changed Telegram destination.
    if (!stdin) next.replyBinding = previous.config?.replyBinding;
    else checkChannel(next, "telegram");
  }
  checkChannel(next, active, confirmedBinding);
  await save(next, previous.revision);
  console.log(
    t(
      `Configuration saved. Run t3-reminder status to check T3 or t3-reminder test ${active} to verify the channel.`,
      `配置已保存。运行 status 检查 T3，或运行 test ${active} 验证渠道。`,
    ),
  );
}
