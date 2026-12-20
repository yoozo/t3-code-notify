export type Delivery =
  | "confirmed"
  | "invalid-message"
  | "rejected"
  | "unavailable"
  | "unknown"
  | { retryAt: number };

export type RequestRef = { threadId: string; requestId: string };
export type Notice = {
  request?: RequestRef;
  category: "result" | "approval" | "question";
  session?: string;
  preview?: string;
  project?: string;
  url?: string;
  occurredAt: number;
};

export type Sender = (notice: Notice) => Promise<Delivery>;

const clock = new Intl.DateTimeFormat("en", {
  timeZone: "Asia/Shanghai",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function noticeMeta(notice: Notice) {
  const icon = { result: "💬", approval: "✋", question: "❓" }[
    notice.category
  ];
  const { month, day, hour, minute } = Object.fromEntries(
    clock.formatToParts(notice.occurredAt).map((p) => [p.type, p.value]),
  );
  const time = `${month}-${day} ${hour}:${minute}（北京时间）`;
  return { icon, time };
}
