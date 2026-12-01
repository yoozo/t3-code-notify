import { testSlack } from "../channels/slack.js";
import type { Config } from "../config.js";

export async function runSlackTest(config: Config) {
  const delivery = await testSlack(config.slackWebhook);
  switch (delivery) {
    case "confirmed":
      console.log("Slack 已确认收到测试消息。");
      return 0;
    case "rejected":
      console.error("确定未发出，请检查网络、频道或 Webhook 配置后再试。");
      return 2;
    case "unknown":
      console.error("可能已送达，已停止重发。请检查 Slack 频道。");
      return 3;
  }
}
