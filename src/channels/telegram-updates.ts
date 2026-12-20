import { z } from "zod";
import { setTimeout as sleep } from "node:timers/promises";
import type { Telegram } from "../config.js";
import { nextRetryDelay } from "../retry.js";
import { botCall, delivery } from "./telegram.js";

const callback = z.object({
  id: z.string().min(1),
  data: z.string(),
  from: z.object({ id: z.int(), is_bot: z.literal(false) }),
  message: z.object({
    message_id: z.int().positive(),
    reply_markup: z
      .object({
        inline_keyboard: z.array(
          z.array(z.object({ callback_data: z.string().optional() })),
        ),
      })
      .optional(),
    chat: z.object({ id: z.int(), type: z.string() }),
  }),
});
export type Click = z.infer<typeof callback>;
const updates = z.array(
  z.object({
    update_id: z.int().nonnegative(),
    callback_query: z.unknown().optional(),
  }),
);

export async function webhookState(bot: Telegram, signal?: AbortSignal) {
  const response = await botCall(bot, "getWebhookInfo", {}, signal);
  if (typeof response === "string" || !response.ok) return "unknown";
  const info = z.object({ url: z.string() }).safeParse(response.result);
  return !info.success ? "unknown" : info.data.url ? "conflict" : "clear";
}

export async function listen(
  bot: Telegram,
  signal: AbortSignal,
  handle: (click: Click) => Promise<void>,
  sweep: () => void,
) {
  let offset: number | undefined;
  let delay = 0;
  while (!signal.aborted) {
    sweep();
    const result = await botCall(
      bot,
      "getUpdates",
      { offset, limit: 10, timeout: 30, allowed_updates: ["callback_query"] },
      signal,
    );
    if (signal.aborted) return;
    if (
      typeof result === "object" &&
      !result.ok &&
      [401, 403, 409].includes(result.error_code ?? 0)
    )
      return "conflict";
    const page = updates.safeParse(
      typeof result === "object" && result.ok && result.result,
    );
    if (!page.success) {
      const failure = delivery(result);
      delay = nextRetryDelay(delay);
      const wait =
        typeof failure === "object"
          ? Math.max(delay, failure.retryAt - Date.now())
          : delay;
      await sleep(Math.min(wait, 2147483647), undefined, { signal }).catch(
        () => {},
      );
      continue;
    }
    delay = 0;
    for (const update of page.data) {
      if (signal.aborted) return;
      if (offset !== undefined && update.update_id < offset) continue;
      const click = callback.safeParse(update.callback_query);
      if (click.success) await handle(click.data);
      offset = update.update_id + 1;
    }
  }
}
