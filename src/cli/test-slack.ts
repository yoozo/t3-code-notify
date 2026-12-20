import { testSlack } from "../channels/slack.js";
import { CliError, type Config } from "../config.js";
import { json, t } from "../language.js";
import { indicator, printError } from "./output.js";

export async function runSlackTest(config: Config) {
  if (!config.slackWebhook)
    throw new CliError(t("Slack is not configured.", "尚未配置 Slack。"));
  const delivery = await testSlack(config.slackWebhook);
  if (json) {
    console.log(JSON.stringify({ ok: delivery === "confirmed", delivery }));
    return delivery === "confirmed" ? 0 : delivery === "unknown" ? 3 : 2;
  }
  switch (delivery) {
    case "confirmed":
      console.log(
        indicator(
          "ok",
          t("Slack confirmed the test message.", "Slack 已确认收到测试消息。"),
        ),
      );
      return 0;
    case "invalid-message":
      printError(
        t(
          "Not delivered. Slack rejected the test message format.",
          "确定未发出，Slack 拒收了测试消息的格式。",
        ),
      );
      return 2;
    case "rejected":
      printError(
        t(
          "Not delivered. Check the network, channel and webhook.",
          "确定未发出，请检查网络、频道或 Webhook 配置后再试。",
        ),
      );
      return 2;
    case "unknown":
      printError(
        t(
          "Delivery uncertain. Check the Slack channel before trying again.",
          "可能已送达，已停止重发。请检查 Slack 频道。",
        ),
      );
      return 3;
  }
}
