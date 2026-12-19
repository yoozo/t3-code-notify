export function nextRetryDelay(previousMs: number) {
  return Math.min(30_000, previousMs ? previousMs * 2 : 1000);
}
