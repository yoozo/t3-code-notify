export type Delivery =
  | "confirmed"
  | "rejected"
  | "unavailable"
  | "unknown"
  | { retryAt: number };

export type Notice = {
  category: "result" | "approval" | "question";
  session?: string;
  preview?: string;
  project?: string;
  url?: string;
  occurredAt: number;
};

export type Sender = (notice: Notice) => Promise<Delivery>;
