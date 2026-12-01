#!/usr/bin/env node
import { Command } from "commander";
import { CliError, currentConfig } from "./config.js";
import { runSlackTest } from "./cli/test-slack.js";
import { showStatus } from "./cli/status.js";
import { configure } from "./cli/configure.js";

import {
  disable,
  enable,
  requireMac,
  serviceStatus,
} from "./autostart/launch-agent.js";
import { run } from "./cli/run.js";

function requireConfig() {
  const { config } = currentConfig();
  if (!config) throw new CliError("尚未配置，请先运行 configure。");
  return config;
}

async function main() {
  process.umask(0o077);
  const cli = new Command("t3-code-notify")
    .description("T3 延迟提醒")
    .configureOutput({
      outputError: (_message, write) =>
        write("无效命令或选项，请运行 --help。\n"),
    });
  cli
    .command("configure")
    .description("配置 T3 和 Slack")
    .option("--stdin", "从标准输入读取 JSON")
    .action(async ({ stdin }) => configure(Boolean(stdin)));
  cli
    .command("run")
    .description("在前台运行提醒")
    .action(() => run(requireConfig()));
  cli
    .command("status")
    .description("查看 T3 连接和提醒状态")
    .action(async () => {
      process.exitCode = await showStatus(requireConfig());
    });
  cli
    .command("test")
    .description("测试通知渠道")
    .command("slack")
    .description("发送 Slack 测试消息")
    .action(async () => {
      process.exitCode = await runSlackTest(requireConfig());
    });
  const service = cli
    .command("service")
    .description("管理 macOS 登录后台服务")
    .hook("preAction", () => requireMac());
  service
    .command("enable")
    .description("启用后台提醒")
    .action(() => {
      requireConfig();
      enable();
    });
  service
    .command("disable")
    .description("停止后台提醒并取消自启")
    .action(disable);
  service
    .command("status")
    .description("查看登录后台服务状态")
    .action(() => {
      console.log(serviceStatus());
    });
  cli.action(() => {
    cli.outputHelp();
  });
  await cli.parseAsync();
}

main().catch((error) => {
  console.error(
    error instanceof CliError
      ? error.message
      : "命令失败，请检查参数、配置或本地数据目录。",
  );
  process.exitCode = 1;
});
