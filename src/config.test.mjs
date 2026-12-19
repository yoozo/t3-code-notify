import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { currentConfig, save } from "../dist/config.js";

test("a stale token configuration cannot overwrite a concurrent edit", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "notify-race-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.T3_NOTIFY_DATA_DIR = dir;
  const config = {
    origin: "http://127.0.0.1:1",
    slackWebhook: "https://hooks.slack.com/services/T1/T2/PRIVATE",
    stateToken: "PRIVATE-state",
    eventsToken: "PRIVATE-events",
  };
  const { revision } = currentConfig();
  await save({ ...config, inputDelaySeconds: 32 }, revision);
  await assert.rejects(save(config, revision), /another process|另一进程/i);
  assert.equal(currentConfig().config.inputDelaySeconds, 32);
});
