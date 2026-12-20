import { getStreamAsBuffer } from "get-stream";
import type { Telegram } from "../config.js";
import { postJson } from "./post-json.js";
import type { Delivery } from "./channel.js";
import { z } from "zod";

const envelope = z.object({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error_code: z.number().optional(),
  description: z.string().optional(),
  parameters: z.object({ retry_after: z.number().optional() }).optional(),
});
export function botCall(
  { botToken }: Telegram,
  method: string,
  payload: object,
  signal?: AbortSignal,
) {
  const polling = method === "getUpdates";
  return postJson<z.infer<typeof envelope>>(
    `https://api.telegram.org/bot${botToken}/${method}`,
    payload,
    async (res) => {
      const data = await getStreamAsBuffer(res, {
        maxBuffer: polling ? 1024 * 1024 : 65536,
      });
      const body = envelope.parse(JSON.parse(data.toString()));
      if (body.ok && res.statusCode !== 200)
        throw new Error("Unexpected status");
      return body;
    },
    { signal, timeout: polling ? 40000 : 8000 },
  );
}

export function delivery(body: Awaited<ReturnType<typeof botCall>>): Delivery {
  if (typeof body === "string") return body;
  if (body.ok) return "confirmed";
  const code = body.error_code;
  if (code === 429) {
    const seconds = body.parameters?.retry_after ?? 1;
    return {
      retryAt:
        Date.now() +
        1000 *
          (Number.isSafeInteger(seconds) && seconds > 0 && seconds < 2147483648
            ? seconds
            : 1),
    };
  }
  if (code === 401 || code === 403 || code === 404) return "rejected";
  if (code === 400) {
    const detail = String(body.description);
    if (
      /chat not found|chat_id|not enough rights|group chat was upgraded|bot is not a member/i.test(
        detail,
      )
    )
      return "rejected";
    return "invalid-message";
  }
  return "unknown";
}

export async function sendMessage(
  bot: Telegram,
  text: string,
  markup?: object,
) {
  const response = await botCall(bot, "sendMessage", {
    chat_id: bot.chatId,
    text,
    link_preview_options: { is_disabled: true },
    reply_markup: markup,
  });
  const outcome = delivery(response);
  const id =
    typeof response === "object" && response.ok
      ? z.object({ message_id: z.int().positive() }).safeParse(response.result)
          .data?.message_id
      : undefined;
  return {
    outcome: outcome === "confirmed" && !id ? ("unknown" as const) : outcome,
    id,
  };
}
export async function sendTelegram(bot: Telegram, text: string) {
  return (await sendMessage(bot, text)).outcome;
}
