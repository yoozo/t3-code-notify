import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { TLSSocket } from "node:tls";
import test from "node:test";

test("timeouts and connection resets retry only before the TLS handshake completes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { sendSlack } = await import("../../dist/channels/slack.js");
  for (const stage of ["connecting", "tcp-connected", "tls-connected"]) {
    for (const code of ["ETIMEDOUT", "ECONNRESET", null]) {
      const req = new EventEmitter();
      req.destroy = (error) => {
        req.emit("error", error);
        req.emit("close");
      };
      req.end = () => {
        const socket = Object.setPrototypeOf(
          new EventEmitter(),
          TLSSocket.prototype,
        );
        req.emit("socket", socket);
        if (stage !== "connecting") socket.emit("connect");
        if (stage === "tls-connected") socket.emit("secureConnect");
        if (code) req.destroy(Object.assign(new Error(), { code }));
      };
      const mock = t.mock.method(https, "request", () => req);
      syncBuiltinESMExports();
      try {
        const result = sendSlack("https://example.invalid", "test");
        t.mock.timers.tick(8000);
        assert.equal(
          await result,
          stage === "tls-connected" ? "unknown" : "unavailable",
        );
      } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
      }
    }
  }
});
