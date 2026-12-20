import { sendTelegram } from "../channels/telegram.js";
import { CliError, type Config } from "../config.js";
import { json, t } from "../language.js";
import { indicator, printError } from "./output.js";

export async function runTelegramTest(config: Config) {
  if (!config.telegram)
    throw new CliError(t("Telegram is not configured.", "尚未配置 Telegram。"));
  const delivery = await sendTelegram(
    config.telegram,
    "[测试] T3 延迟提醒连接成功",
  );
  if (json)
    console.log(JSON.stringify({ ok: delivery === "confirmed", delivery }));
  else if (delivery === "confirmed")
    console.log(
      indicator(
        "ok",
        t(
          "Telegram confirmed the test message.",
          "Telegram 已确认收到测试消息。",
        ),
      ),
    );
  else if (typeof delivery === "object")
    printError(
      t(
        "Telegram rate limit reached. Try again later.",
        "Telegram 已限流，请稍后再试。",
      ),
    );
  else
    printError(
      {
        "invalid-message": t(
          "Telegram rejected the message format.",
          "Telegram 拒收了消息格式。",
        ),
        rejected: t(
          "Check the Bot Token, Chat ID and bot access. Start the bot for private chats.",
          "请检查 Bot Token、Chat ID 和机器人权限。私聊请先点击 Start。",
        ),
        unavailable: t(
          "Cannot connect to Telegram. Check the network.",
          "无法连接 Telegram，请检查网络。",
        ),
        unknown: t(
          "Delivery uncertain. Check Telegram before trying again.",
          "可能已送达，请先检查 Telegram，避免重复发送。",
        ),
      }[delivery],
    );
  return delivery === "confirmed" ? 0 : delivery === "unknown" ? 3 : 2;
}
