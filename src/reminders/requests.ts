import { requestEvents } from "../t3/events.js";
import type { Config } from "../config.js";
import { readFullThread, readNoticeContext } from "../t3/client.js";
import { parseRequestEvent, recheckRequest } from "../t3/requests.js";
import type { Change } from "../storage/reminders.js";
import type { Rules } from "./worker.js";

export function requestReminder(
  data: {
    threadId: string;
    requestId: string;
    occurredAt: string;
    kind: "approval" | "user_input";
  },
  delaySeconds: number,
): Change {
  const occurredAt = Date.parse(data.occurredAt);
  return {
    add: {
      kind: "request",
      threadId: data.threadId,
      id: data.requestId,
      occurredAt,
      dueAt: occurredAt + delaySeconds * 1000,
      category: data.kind === "approval" ? "approval" : "question",
    },
  };
}

export function requestRules(config: Config): Rules {
  return {
    kind: "request",
    events: requestEvents,
    decode(name, occurrence) {
      const data = parseRequestEvent(occurrence);
      if (!data || data.type !== name) return;
      if (data.type === "thread.input_resolved")
        return {
          cancel: {
            kind: "request",
            threadId: data.threadId,
            id: data.requestId,
          },
        };
      return requestReminder(data, config.inputDelaySeconds);
    },
    async check(item) {
      const status = await recheckRequest(
        (id) => readFullThread(config, id),
        item.threadId,
        item.id,
      );
      if (status === "terminal" || status === "unknown")
        return status === "terminal" ? "cancel" : "wait";
      const { location } = await readNoticeContext(config, item.threadId);
      return {
        ...location,
        ...(status === "pending-question" &&
          item.category === "question" &&
          config.telegram?.replyToken && {
            request: { threadId: item.threadId, requestId: item.id },
          }),
        category: item.category,
        occurredAt: item.occurredAt,
      };
    },
  };
}
