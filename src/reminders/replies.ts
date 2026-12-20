import { replyWarning } from "../channel-config.js";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { AuthorizationError, type Config, type Telegram } from "../config.js";
import { t } from "../language.js";
import { nextRetryDelay } from "../retry.js";
import type { Templates } from "../templates.js";
import type { Notice, RequestRef, Sender } from "../channels/channel.js";
import {
  botCall,
  delivery,
  sendMessage,
  sendTelegram,
} from "../channels/telegram.js";
import { questionMessage } from "../channels/telegram-message.js";
import {
  listen,
  webhookState,
  type Click,
} from "../channels/telegram-updates.js";
import {
  answerValue,
  checkReplyTool,
  readQuestion,
  submitAnswer,
  type Question,
} from "../t3/pending-request.js";

export async function replyStatus(config: Config, signal?: AbortSignal) {
  if (config.repliesSuspended)
    return {
      ok: false,
      reason: "destination",
      message: replyWarning(),
    };
  const bot = config.telegram;
  if (!bot?.replyToken) return;
  const [webhook, access] = await Promise.all([
    webhookState(bot, signal),
    checkReplyTool(config, bot.replyToken).catch((e) =>
      e instanceof AuthorizationError ? "denied" : "unknown",
    ),
  ]);
  if (webhook === "conflict")
    return {
      ok: false,
      reason: "conflict",
      message: t(
        "Webhook in use. Use a dedicated bot.",
        "已有 Webhook，请使用专属机器人。",
      ),
    };
  if (access === "denied" || access === false)
    return {
      ok: false,
      reason: "access",
      message: t(
        "Check the reply token and T3 tool availability.",
        "请检查回复 Token 和 T3 工具支持。",
      ),
    };
  if (webhook !== "clear" || access !== true)
    return {
      ok: false,
      reason: "offline",
      message: t(
        "Cannot verify Telegram or T3.",
        "暂时无法检查 Telegram 或 T3。",
      ),
    };
  return {
    ok: true,
    reason: "ready",
    message: t(
      "Connected. Write permission is checked on submission.",
      "已连接，提交时核验写权限。",
    ),
  };
}

const lifetime = 24 * 60 * 60 * 1000;
type Entry = {
  ref: RequestRef;
  question: Question;
  text: string;
  createdAt: number;
  sent: ReturnType<typeof sendMessage>;
  submitting: boolean;
};
const handled = "☑️ 问题已处理或失效，请回到 T3 查看。";
const expired = "此按钮已过期，请回到 T3 处理。";

export function createReplies(
  config: Config,
  bot: Telegram,
  credential: string,
  templates: Templates,
  signal: AbortSignal,
) {
  const entries = new Map<string, Entry>();
  let ready = false;
  const polling = new AbortController();
  const pollSignal = AbortSignal.any([signal, polling.signal]);
  let disabled = false;

  async function remove(id: number) {
    await botCall(
      bot,
      "editMessageReplyMarkup",
      {
        chat_id: bot.chatId,
        message_id: id,
        reply_markup: { inline_keyboard: [] },
      },
      signal,
    );
  }
  async function finish(key: string, entry: Entry, status: string) {
    if (!entries.delete(key)) return;
    const { id } = await entry.sent;
    if (!id || signal.aborted) return;
    const edit = await botCall(
      bot,
      "editMessageText",
      {
        chat_id: bot.chatId,
        message_id: id,
        text: `${status}\n\n${entry.text}`,
        link_preview_options: { is_disabled: true },
        reply_markup: { inline_keyboard: [] },
      },
      signal,
    );
    if (!signal.aborted && delivery(edit) !== "confirmed") {
      await remove(id);
      await sendTelegram(
        bot,
        `${status}\n${entry.question.question.slice(0, 300)}`,
      );
    }
  }
  function resolved(threadId: string, requestId: string) {
    for (const [key, entry] of entries) {
      if (
        !entry.submitting &&
        entry.ref.threadId === threadId &&
        entry.ref.requestId === requestId
      )
        void finish(key, entry, handled);
    }
  }
  function sweep() {
    for (const [key, entry] of entries) {
      if (!entry.submitting && Date.now() - entry.createdAt >= lifetime)
        void finish(key, entry, expired);
    }
  }
  async function disable() {
    if (disabled || signal.aborted) return;
    disabled = true;
    polling.abort();
    const message =
      "Telegram 按钮回复已暂停，请检查回复 Token、T3 工具支持和机器人占用情况，修复后重启。普通提醒继续发送。";
    console.error(
      t(
        "Telegram replies paused. Check the reply token and dedicated bot, then restart.",
        message,
      ),
    );
    for (const [key, entry] of entries)
      void finish(key, entry, "回复已暂停，请回到 T3 处理。");
    await sendTelegram(bot, message);
  }

  async function handle(click: Click) {
    const { from, message, data } = click;
    const ack = (text: string) =>
      botCall(
        bot,
        "answerCallbackQuery",
        { callback_query_id: click.id, text },
        signal,
      );
    if (
      message.chat.type !== "private" ||
      String(message.chat.id) !== bot.chatId ||
      from.id !== message.chat.id
    ) {
      await ack("无权操作。");
      return;
    }
    const match = /^r:([a-f0-9-]{36}):(0|[1-9]\d?)$/.exec(data);
    if (!match) {
      await ack("无效操作。");
      return;
    }
    const [, key, index] = match;
    const entry = entries.get(key);
    if (!entry) {
      await ack(expired);
      // Never clear a live keyboard on the strength of an unrecognized callback.
      if (
        message.reply_markup?.inline_keyboard.some((row) =>
          row.some((button) => button.callback_data === data),
        )
      )
        await remove(message.message_id);
      return;
    }
    const option = entry.question.options[Number(index)];
    if (!option || (await entry.sent).id !== message.message_id) {
      await ack("无效操作。");
      return;
    }
    if (entry.submitting) {
      await ack("正在提交，请勿重复点击。");
      return;
    }
    if (Date.now() - entry.createdAt >= lifetime) {
      await ack(expired);
      await finish(key, entry, expired);
      return;
    }
    void ack("正在核对问题…");
    let current: Question | undefined;
    try {
      current = await readQuestion(config, entry.ref);
    } catch {
      await sendTelegram(
        bot,
        "无法核对问题，尚未提交。请稍后重试或回到 T3 处理。",
      );
      return;
    }
    if (signal.aborted || disabled || !entries.has(key) || entry.submitting)
      return;
    if (
      Date.now() - entry.createdAt >= lifetime ||
      !current ||
      JSON.stringify(current) !== JSON.stringify(entry.question)
    ) {
      await finish(key, entry, handled);
      return;
    }
    // No await between the final check and this lock. Never replay a write after a lost receipt.
    entry.submitting = true;
    let result: Awaited<ReturnType<typeof submitAnswer>>;
    try {
      result = await submitAnswer(
        config,
        credential,
        entry.ref,
        current.id,
        answerValue(option),
      );
    } catch (e) {
      if (e instanceof AuthorizationError) {
        await disable();
        return;
      }
      result = "unknown";
    }
    if (result === "unknown") {
      const pending = await readQuestion(config, entry.ref).catch(
        () => undefined,
      );
      await finish(
        key,
        entry,
        pending
          ? "⚠️ 提交未确认，问题仍待处理。请回到 T3 回答。"
          : "⚠️ 提交结果未知，已停止重发，请回 T3 确认。",
      );
    } else if (result === "confirmed")
      await finish(key, entry, `✅ 已回答：${option.label}`);
    else
      await finish(key, entry, "T3 未接受答案，请回到 T3 核对权限和问题状态。");
  }

  const firstCheck = replyStatus(config, signal);
  async function start() {
    let delay = 0;
    while (!signal.aborted) {
      const state = await (delay ? replyStatus(config, signal) : firstCheck);
      if (signal.aborted) return;
      if (state?.ok) break;
      if (state?.reason !== "offline") return disable();
      delay = nextRetryDelay(delay);
      await sleep(delay, undefined, { signal }).catch(() => {});
    }
    if (signal.aborted) return;
    ready = true;
    if ((await listen(bot, pollSignal, handle, sweep)) === "conflict")
      await disable();
  }
  const running = start().catch(disable);
  async function send(notice: Notice, plain: Sender) {
    const ref = notice.request;
    if (notice.category !== "question" || !ref || disabled)
      return plain(notice);
    if (!ready) await firstCheck;
    if (!ready || disabled || signal.aborted) return plain(notice);
    const question = await readQuestion(config, ref).catch(() => undefined);
    if (signal.aborted) return "unknown";
    if (!question || disabled) return plain(notice);
    const key = randomUUID();
    const payload = questionMessage(notice, templates, question, key);
    if (!payload) return plain(notice);
    const sent = sendMessage(bot, payload.text, payload.markup);
    entries.set(key, {
      ref,
      question,
      createdAt: Date.now(),
      sent,
      text: payload.text,
      submitting: false,
    });
    const { outcome } = await sent;
    if (outcome !== "confirmed") entries.delete(key);
    return outcome === "invalid-message" ? plain(notice) : outcome;
  }
  return { running, send, resolved };
}
