#!/usr/bin/env node
import { Command } from "commander";
import { CliError, requireSettings, channelName } from "./config.js";
import { resolveConfig } from "./channel-config.js";
import { runTelegramTest } from "./cli/test-telegram.js";
import { runSlackTest } from "./cli/test-slack.js";
import { showService, showStatus } from "./cli/status.js";
import { labelWidth, printError, version } from "./cli/output.js";
import { chinese, t } from "./language.js";
import { configure } from "./cli/configure.js";

import {
  disable,
  enable,
  requireMac,
  restart,
  serviceStatus,
} from "./autostart/launch-agent.js";
import { switchChannel } from "./cli/switch.js";
import { run } from "./cli/run.js";

function parseChannel(value: string) {
  const parsed = channelName.safeParse(value);
  if (!parsed.success)
    throw new CliError(
      t("Choose slack or telegram.", "请选择 slack 或 telegram。"),
    );
  return parsed.data;
}

async function main() {
  process.umask(0o077);
  const jsonHelp = t("Print machine-readable JSON", "输出 JSON 数据");
  const helpText = t("Show help", "显示帮助");
  const localizeUsage = (value: string) =>
    value.replaceAll("[options]", "[选项]").replaceAll("[command]", "[命令]");
  const titles: Record<string, string> = {
    "Usage:": "用法：",
    "Options:": "选项：",
    "Commands:": "命令：",
    "Global Options:": "全局选项：",
  };
  const cli = new Command("t3-reminder")
    .description(t("Delayed reminders for T3 Code", "T3 延迟提醒"))
    .version(
      version,
      "-V, --version",
      t("Show the installed version", "显示当前版本"),
    )
    .option(
      "--lang <en|zh>",
      t("Output language (default: en)", "命令行语言（默认 en）"),
      (value) => {
        if (value !== "en" && value !== "zh")
          throw new CliError(
            t("Use --lang en or --lang zh.", "请使用 --lang en 或 --lang zh。"),
          );
        return value;
      },
    )
    .helpOption("-h, --help", helpText)
    .configureHelp({
      showGlobalOptions: true,
      ...(chinese && {
        displayWidth: labelWidth,
        styleTitle: (title: string) => titles[title] ?? title,
        styleUsage: localizeUsage,
        styleSubcommandTerm: localizeUsage,
      }),
    })
    .configureOutput({
      outputError: () =>
        printError(
          t(
            "Invalid command or option. Run t3-reminder --help.",
            "无效命令或选项，请运行 t3-reminder --help。",
          ),
        ),
    });
  cli
    .command("configure")
    .description(
      t(
        "Configure Slack or Telegram and two user-provided T3 tokens",
        "配置 Slack 或 Telegram，输入两份自行生成的 T3 Token",
      ),
    )
    .option(
      "--channel <slack|telegram>",
      t(
        "Update only this channel, keeping the current selection",
        "只配置指定渠道，保留当前选择",
      ),
      parseChannel,
    )
    .option(
      "--stdin",
      t("Read JSON configuration from standard input", "从标准输入读取 JSON"),
    )
    .addHelpText(
      "after",
      t(
        '\nGenerate two distinct T3 tokens with only orchestration:read. You manage their expiry.\n--stdin replaces all settings (origin, stateToken, eventsToken, slackWebhook or telegram, activeChannel if both). With --channel, supply only that channel. Use { "env": "NAME" } for a Webhook, botToken or chatId. Direct values remain on disk.\nRun t3-reminder status to check both tokens.',
        '\n请自行生成两份不同的 T3 Token，只授予 orchestration:read 权限，并自行管理有效期。\n--stdin 覆盖完整配置，包括 origin、stateToken、eventsToken、slackWebhook 或 telegram，双渠道须指定 activeChannel。配合 --channel 只需提供对应渠道。Webhook、botToken 和 chatId 支持 { "env": "变量名" }。直接填写的值会保存在本地。\n配置后可运行 t3-reminder status 检查两份 Token。',
      ),
    )
    .action(async ({ stdin, channel }) => configure(Boolean(stdin), channel));
  cli
    .command("switch <channel>")
    .description(
      t(
        "Switch to slack or telegram. Restarts a running login service and clears pending reminders.",
        "切换至 slack 或 telegram，自动重启运行中的登录后台并清空待发提醒。",
      ),
    )
    .option("--json", jsonHelp)
    .action(async (channel: string) => switchChannel(parseChannel(channel)));
  cli
    .command("run")
    .description(t("Run reminders in the foreground", "在前台运行提醒"))
    .action(() => {
      const { config, revision } = requireSettings();
      return run(resolveConfig(config), revision);
    });
  cli
    .command("status")
    .description(
      t("Check T3 access and reminder status", "查看 T3 连接和提醒状态"),
    )
    .option("--json", jsonHelp)
    .action(async () => {
      process.exitCode = await showStatus(requireSettings());
    });
  const test = cli
    .command("test")
    .description(t("Test a notification channel", "测试通知渠道"))
    .helpCommand(t("help [command]", "help [命令]"), helpText);
  test
    .command("slack")
    .description(t("Send a Slack test message", "发送 Slack 测试消息"))
    .option("--json", jsonHelp)
    .action(async () => {
      process.exitCode = await runSlackTest(
        resolveConfig(requireSettings().config, "slack"),
      );
    });
  test
    .command("telegram")
    .description(t("Send a Telegram test message", "发送 Telegram 测试消息"))
    .option("--json", jsonHelp)
    .action(async () => {
      process.exitCode = await runTelegramTest(
        resolveConfig(requireSettings().config, "telegram"),
      );
    });
  const service = cli
    .command("service")
    .description(
      t(
        "Show or manage the macOS login service",
        "查看或管理 macOS 登录后台服务",
      ),
    )
    .option("--json", jsonHelp)
    .hook("preAction", () => requireMac())
    .action(() => showService(serviceStatus()));
  service
    .command("enable")
    .description(t("Start now and at login", "启用后台提醒和登录自启"))
    .action(async () => {
      resolveConfig(requireSettings().config);
      const { state, changed } = await enable();
      showService(
        state,
        changed
          ? t(
              "Service started. It will start at login.",
              "后台服务已启动，登录时会自动启动。",
            )
          : t("Service is already running.", "后台服务已在运行。"),
      );
    });
  service
    .command("restart")
    .description(
      t(
        "Restart the installed service and clear pending reminders",
        "重启后台服务并清空待发提醒",
      ),
    )
    .action(async () => {
      resolveConfig(requireSettings().config);
      showService(
        await restart(),
        t(
          "Service restarted. Pending reminders were cleared.",
          "后台服务已重启，待发提醒已清空。",
        ),
      );
    });
  service
    .command("disable")
    .description(t("Stop and remove the login item", "停止后台提醒并取消自启"))
    .action(() =>
      showService(
        disable(),
        t(
          "Service stopped. Login item removed.",
          "已停用后台服务并移除登录启动项。",
        ),
      ),
    );
  service
    .command("status")
    .description(t("Show local service status", "查看本机后台服务状态"))
    .action(() => showService(serviceStatus()));
  service.helpCommand(t("help [command]", "help [命令]"), helpText);
  cli.helpCommand(t("help [command]", "help [命令]"), helpText);
  cli.action(() => {
    cli.outputHelp();
  });
  await cli.parseAsync();
}

main().catch((error) => {
  printError(
    error instanceof CliError
      ? error.message
      : t(
          "Command failed. Check your arguments, configuration and data directory.",
          "命令失败，请检查参数、配置或本地数据目录。",
        ),
  );
  process.exitCode = 1;
});
