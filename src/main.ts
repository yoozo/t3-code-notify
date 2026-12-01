#!/usr/bin/env node
import { parseArgs } from "node:util";
import { CliError, currentConfig, openStore } from "./config.js";
import { deliveryWarning } from "./storage/reminders.js";
import { testSlack } from "./channels/slack.js";
import { status } from "./t3/status.js";
import { configure } from "./cli/configure.js";

import {
	disable,
	enable,
	requireMac,
	serviceStatus,
} from "./autostart/launch-agent.js";
import { run } from "./cli/run.js";

async function main() {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		options: {
			stdin: { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
	const command = positionals.join(" ");
	if (values.help || !command) {
		console.log(
			"用法：t3-code-notify configure [--stdin] | status | test slack | run | service enable | service disable | service status",
		);
		return;
	}
	if (
		![
			"configure",
			"status",
			"test slack",
			"run",
			"service enable",
			"service disable",
			"service status",
		].includes(command) ||
		(values.stdin && command !== "configure")
	)
		throw new CliError("无效命令，请运行 --help。");
	process.umask(0o077);
	if (command.startsWith("service ")) requireMac();
	if (command === "service disable") return disable();
	if (command === "configure") {
		const db = openStore();
		try {
			return await configure(db, !!values.stdin);
		} finally {
			db.close();
		}
	}
	const { config, revision } = currentConfig();
	if (command === "status" || command === "service status") {
		const warning = config && deliveryWarning(config, revision);
		if (warning) {
			console.log(warning);
			process.exitCode = 1;
		}
	}
	if (command === "service status") return console.log(serviceStatus());
	if (!config) throw new CliError("尚未配置，请先运行 configure。");
	if (command === "service enable") return enable();
	if (command === "run") return await run(config, revision);
	if (command === "status") {
		console.log(
			"T3",
			config.origin,
			"· 等待秒数（结果/请求）",
			config.resultDelaySeconds,
			"/",
			config.inputDelaySeconds,
		);
		if (await status(config)) process.exitCode = 1;
		console.log(serviceStatus());
	} else {
		const delivery = await testSlack(config.slackWebhook);
		if (delivery === "confirmed") console.log("Slack 已确认收到测试消息。");
		else if (delivery === "rejected") {
			console.error("确定未发出，请检查网络、频道或 Webhook 配置后再试。");
			process.exitCode = 2;
		} else {
			console.error("可能已送达，已停止重发。请检查 Slack 频道。");
			process.exitCode = 3;
		}
	}
}

main().catch((error) => {
	console.error(
		error instanceof CliError
			? error.message
			: "命令失败，请检查参数、配置或本地数据目录。",
	);
	process.exitCode = 1;
});
