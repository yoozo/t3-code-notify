export type Delivery =
  | "confirmed"
  | "rejected"
  | "unavailable"
  | "unknown"
  | { retryAt: number };

export type Sender = (text: string) => Promise<Delivery>;
