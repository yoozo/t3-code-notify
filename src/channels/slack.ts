import type { Delivery } from "./channel.js";
import type { slackMessage } from "./slack-message.js";
import { getStreamAsBuffer } from "get-stream";
import { postJson } from "./post-json.js";

const channelErrors = new Set([
  "invalid_token",
  "action_prohibited",
  "channel_not_found",
  "channel_is_archived",
  "no_active_hooks",
  "no_service",
  "no_service_id",
  "no_team",
  "posting_to_general_channel_denied",
  "team_disabled",
  "user_not_found",
]);
export async function testSlack(webhook: string) {
  const result = await sendSlack(webhook, "[测试] T3 延迟提醒连接成功");
  return typeof result === "object" || result === "unavailable"
    ? "rejected"
    : result;
}

export function sendSlack(webhook: string, text: string): Promise<Delivery> {
  return postSlack(webhook, { text });
}

export function postSlack(
  webhook: string,
  payload: { text: string } | ReturnType<typeof slackMessage>,
): Promise<Delivery> {
  return postJson(webhook, payload, async (res) => {
    const status = res.statusCode ?? 0;
    if (status === 429) {
      res.resume();
      const now = Date.now();
      const header = res.headers["retry-after"]?.trim() ?? "";
      const until = /^\d+$/.test(header)
        ? now + Number(header) * 1000
        : Date.parse(header);
      return {
        retryAt: Number.isNaN(until)
          ? now + 1000
          : Math.min(Number.MAX_SAFE_INTEGER, Math.max(now + 1000, until)),
      };
    }

    const data = await getStreamAsBuffer(res, { maxBuffer: 4096 });
    const body = data.toString().trim();
    if (status === 200 && body === "ok") return "confirmed";
    else if (status >= 400 && status < 500 && body === "invalid_payload")
      return "invalid-message";
    else if (status >= 400 && status < 500 && channelErrors.has(body))
      return "rejected";
    else return "unknown";
  });
}
