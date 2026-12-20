import type { IncomingMessage } from "node:http";
import type { Delivery } from "./channel.js";
import { TLSSocket } from "node:tls";
import { request } from "node:https";

// A lost receipt after the handshake cannot safely be retried.
export function postJson<T = Delivery>(
  url: string,
  payload: object,
  receipt: (res: IncomingMessage) => Promise<T>,
  options: { signal?: AbortSignal; timeout?: number } = {},
): Promise<T | "unknown" | "unavailable"> {
  return new Promise((resolve) => {
    let connected = false;
    const req = request(
      url,
      {
        method: "POST",
        agent: false,
        signal: options.signal,
        headers: { "Content-Type": "application/json" },
      },
      (res) => {
        receipt(res).then(resolve, () => resolve("unknown"));
      },
    );
    const deadline = new Error("deadline");
    const timer = setTimeout(
      () => req.destroy(deadline),
      options.timeout ?? 8000,
    );
    req.on("socket", (socket) =>
      socket.once(
        socket instanceof TLSSocket ? "secureConnect" : "connect",
        () => {
          connected = true;
        },
      ),
    );
    req.on("error", (err: NodeJS.ErrnoException) => {
      const beforeConnect =
        !connected &&
        (err === deadline ||
          [
            "ETIMEDOUT",
            "ENOTFOUND",
            "EAI_AGAIN",
            "ECONNREFUSED",
            "ECONNRESET",
            "ENETUNREACH",
            "EHOSTUNREACH",
          ].includes(err.code ?? ""));
      resolve(beforeConnect ? "unavailable" : "unknown");
    });
    req.on("close", () => clearTimeout(timer));
    req.end(JSON.stringify(payload));
  });
}
