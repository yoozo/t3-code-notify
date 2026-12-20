import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  alertAuthorization,
  authorizationPaused,
} from "../../dist/reminders/authorization.js";

const config = {
  origin: "http://127.0.0.1:1",
  stateToken: "PRIVATE-state",
  eventsToken: "PRIVATE-events",
  slackWebhook: "PRIVATE-webhook",
};
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), "authorization-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
test("confirmed and uncertain alerts survive restarts without duplicates or stored secrets", async (t) => {
  for (const result of ["confirmed", "unknown"]) {
    const dir = directory(t);
    let attempts = 0;
    const send = async (message) => {
      attempts++;
      assert.match(message, /configure/);
      assert.doesNotMatch(message, /PRIVATE/);
      return result;
    };
    assert.equal(authorizationPaused(config, dir), false);
    const signal = new AbortController().signal;
    await alertAuthorization(config, send, signal, dir);
    await alertAuthorization(config, send, signal, dir);
    assert.equal(attempts, 1);
    assert.equal(authorizationPaused(config, dir), true);
    const path = join(dir, "authorization-alert.json");
    assert.doesNotMatch(readFileSync(path, "utf8"), /PRIVATE/);
    if (process.platform !== "win32")
      assert.equal(statSync(path).mode & 0o777, 0o600);
    const renewed = { ...config, stateToken: "PRIVATE-new" };
    assert.equal(authorizationPaused(renewed, dir), false);
    await alertAuthorization(renewed, send, signal, dir);
    assert.equal(attempts, 2);
  }
});
test("rate limited alerts wait for Retry-After before another attempt", async (t) => {
  const dir = directory(t);
  const times = [];
  let retryAt;
  await alertAuthorization(
    config,
    async () => {
      times.push(Date.now());
      if (times.length === 1) {
        retryAt = Date.now() + 50;
        return { retryAt };
      }
      return "confirmed";
    },
    new AbortController().signal,
    dir,
  );
  assert.equal(times.length, 2);
  assert.ok(times[1] >= retryAt);
});
test("definitely unsent alerts can retry after restart; lost receipts cannot", async (t) => {
  const dir = directory(t);
  const stop = new AbortController();
  let attempts = 0;
  await alertAuthorization(
    config,
    async () => {
      attempts++;
      stop.abort();
      return "unavailable";
    },
    stop.signal,
    dir,
  );
  // Advance the persisted retry deadline, without sleeping in the test.
  const path = join(dir, "authorization-alert.json");
  const pending = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...pending, retryAt: 0 }));
  const send = async () => {
    attempts++;
    throw new Error("PRIVATE-receipt");
  };
  await alertAuthorization(config, send, new AbortController().signal, dir);
  await alertAuthorization(config, send, new AbortController().signal, dir);
  assert.equal(attempts, 2);
});

test("changing the optional Reply Token does not reset the read authorization pause", async (t) => {
  const dir = directory(t);
  const telegram = { botToken: "123:PRIVATE-BOT", chatId: "123" };
  const base = { ...config, slackWebhook: undefined, telegram };
  await alertAuthorization(
    base,
    async () => "confirmed",
    new AbortController().signal,
    dir,
  );
  assert.equal(
    authorizationPaused(
      { ...base, telegram: { ...telegram, replyToken: "PRIVATE-REPLY" } },
      dir,
    ),
    true,
  );
  assert.equal(
    authorizationPaused(
      { ...base, telegram: { ...telegram, chatId: "321" } },
      dir,
    ),
    false,
  );
});
