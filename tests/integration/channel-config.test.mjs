import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fixture, serverFor } from "../fixtures/cli.mjs";
import { resolveConfig } from "../../dist/channel-config.js";

const slackWebhook =
  "https://hooks.slack.com/services/T123/B123/PRIVATE-WEBHOOK";
const base = {
  origin: "http://127.0.0.1:1",
  stateToken: "PRIVATE-STATE",
  eventsToken: "PRIVATE-EVENTS",
  resultDelaySeconds: 13,
  inputDelaySeconds: 17,
};
const telegram = { botToken: { env: "MY_BOT" }, chatId: { env: "MY_CHAT" } };
const env = { MY_BOT: "123:PRIVATE-BOT", MY_CHAT: "555111" };
const both = { ...base, slackWebhook, activeChannel: "slack", telegram };
const configure = ["configure", "--stdin"];
const addTelegram = [...configure, "--channel", "telegram"];
const switchTo = (channel) => ["switch", channel, "--json"];
async function setup(t, platform) {
  const dir = await mkdtemp(join(tmpdir(), "t3-channels-"));
  const run = await fixture(t, dir, platform);
  const read = async () =>
    JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
  return { dir, run, read };
}

test("add Telegram to legacy Slack without activating, switch both ways, and isolate missing variables", async (t) => {
  const { run, read, dir } = await setup(t);
  assert.equal((await run(configure, { ...base, slackWebhook })).code, 0);
  const old = await read();
  assert.equal(old.config.activeChannel, undefined);
  assert.match(
    (await run(switchTo("telegram"))).output,
    /configure --channel telegram/,
  );
  for (const bad of [
    { telegram, origin: base.origin },
    { slackWebhook },
    { telegram: { ...telegram, chatId: { env: "$MY_CHAT" } } },
  ])
    assert.equal((await run(addTelegram, bad, env)).code, 1);
  assert.deepEqual(await read(), old);
  await writeFile(
    join(dir, "templates.yaml"),
    "result:\n  showPreview: false\n",
  );
  const added = await run(addTelegram, { telegram }, env);
  assert.equal(added.code, 0, added.output);
  const saved = await read();
  assert.deepEqual(saved.config, {
    ...old.config,
    activeChannel: "slack",
    telegram,
  });
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE-BOT|555111/);
  const status = JSON.parse((await run(["status", "--json"])).output);
  assert.deepEqual(status.configuredChannels, ["slack", "telegram"]);
  assert.equal(status.activeChannel, "slack");
  assert.equal(status.loadState, "stopped");
  for (const vars of [
    {},
    { MY_BOT: "" },
    { MY_BOT: "PRIVATE-invalid" },
    { ...env, MY_CHAT: "PRIVATE-invalid" },
  ]) {
    const result = await run(switchTo("telegram"), undefined, vars);
    assert.equal(result.code, 1);
    assert.match(
      JSON.parse(result.output).error,
      vars.MY_CHAT ? /telegram.chatId.*MY_CHAT/ : /telegram.botToken.*MY_BOT/,
    );
    assert.deepEqual(await read(), saved);
  }
  const switched = await run(switchTo("telegram"), undefined, env);
  assert.equal(switched.code, 0, switched.output);
  assert.equal(JSON.parse(switched.output).activeChannel, "telegram");
  assert.equal((await read()).revision, saved.revision + 1);
  assert.equal(
    JSON.parse((await run(switchTo("telegram"), undefined, env)).output)
      .changed,
    false,
  );
  assert.equal((await read()).revision, saved.revision + 1);
  assert.equal((await run(switchTo("slack"))).code, 0);
  assert.deepEqual((await read()).config, saved.config);
  assert.match(
    await readFile(join(dir, "templates.yaml"), "utf8"),
    /showPreview: false/,
  );
});

test("private envFile is exclusive, reloads rotated values, and never populates config or login items", async (t) => {
  const { dir, run, read } = await setup(t, "darwin");
  const envFile = join(dir, "notify.env");
  const config = { ...both, slackWebhook: { env: "HOOK" }, envFile };
  const vars = { HOOK: slackWebhook, ...env };
  await writeFile(envFile, "HOOK=\n", { mode: 0o600 });
  assert.match(
    (await run(configure, config, vars)).output,
    /slackWebhook.*HOOK/,
  );
  await writeFile(envFile, `HOOK=${slackWebhook}\nMY_CHAT=555111\n`);
  assert.equal((await run(configure, config)).code, 0);
  assert.match(
    (await run(switchTo("telegram"), undefined, vars)).output,
    /MY_BOT/,
  );
  const saved = await read();
  assert.doesNotMatch(
    JSON.stringify(saved),
    /PRIVATE-WEBHOOK|555111|PRIVATE-BOT/,
  );
  assert.equal((await run(["service", "enable"])).code, 0);
  const xml = await readFile(
    join(dir, "Library/LaunchAgents/com.t3-code-notify.agent.plist"),
    "utf8",
  );
  assert.doesNotMatch(xml, /PRIVATE-|555111|MY_CHAT|MY_BOT|notify.env/);
  for (const token of ["123:PRIVATE-BOT", "123:PRIVATE-ROTATED"]) {
    await writeFile(envFile, `MY_BOT=${token}\nMY_CHAT="555111"\n`);
    const live = resolveConfig(saved.config, "telegram");
    assert.equal(live.telegram.botToken, token);
    assert.equal(live.slackWebhook, undefined);
  }
  if (process.platform !== "win32") {
    await chmod(envFile, 0o644);
    assert.throws(() => resolveConfig(saved.config, "telegram"), /0600/);
  }
  assert.deepEqual(await read(), saved);
});

test("replies stay bound to one bot and chat, independent of secret rotation", async (t) => {
  const { run, read, dir } = await setup(t);
  const envFile = join(dir, "reply.env");
  const update = async (bot, chat) =>
    writeFile(envFile, `MY_BOT=${bot}\nMY_CHAT=${chat}\n`, { mode: 0o600 });
  await update(env.MY_BOT, env.MY_CHAT);
  const data = {
    ...base,
    envFile,
    telegram: { ...telegram, replyToken: "PRIVATE-REPLY" },
  };
  assert.equal((await run(configure, data)).code, 0);
  const saved = await read();
  await update("123:PRIVATE-ROTATED", env.MY_CHAT);
  assert.equal(
    resolveConfig(saved.config).telegram.replyToken,
    "PRIVATE-REPLY",
  );
  for (const [bot, chat] of [
    [env.MY_BOT, "456"],
    ["456:PRIVATE-OTHER", env.MY_CHAT],
    [env.MY_BOT, "-123"],
  ]) {
    await update(bot, chat);
    const target = resolveConfig(saved.config);
    assert.equal(target.telegram.replyToken, undefined);
    assert.equal(target.repliesSuspended, true);
    const status = JSON.parse((await run(["status", "--json"])).output);
    assert.equal(status.replies.reason, "destination");
  }
  assert.equal((await run(configure, data)).code, 1);
  assert.deepEqual(await read(), saved);
});

test("explicit test sends only to the inactive channel using a mixed reference and literal", async (t) => {
  const { run, read } = await setup(t);
  const data = { ...both, telegram: { ...telegram, chatId: "555111" } };
  assert.equal((await run(configure, data)).code, 0);
  const saved = await read();
  let calls = 0;
  const receiver = await serverFor(t, async (req, res) => {
    calls++;
    let text = "";
    for await (const chunk of req) text += chunk;
    assert.equal(JSON.parse(text).chat_id, "555111");
    res.end(JSON.stringify({ ok: true, result: { message_id: 1 } }));
  });
  const preload = new URL("../fixtures/telegram-loopback.mjs", import.meta.url)
    .href;
  const result = await run(
    ["test", "telegram", "--json"],
    undefined,
    { MY_BOT: env.MY_BOT, TEST_RECEIVER: receiver },
    preload,
  );
  assert.equal(result.code, 0, result.output);
  assert.equal(calls, 1);
  assert.deepEqual(await read(), saved);
});

test("switch restarts only a running service, verifies its worker, and ignores mismatched PIDs", async (t) => {
  const { run, read, dir } = await setup(t, "darwin");
  const vars = { ...env, MOCK_WORKER: "both" };
  assert.equal((await run(configure, both)).code, 0);
  assert.equal((await run(["service", "enable"], undefined, vars)).code, 0);
  const loaded = () => readFile(join(dir, "loaded"), "utf8");
  const before = await loaded();
  const result = await run(switchTo("telegram"), undefined, vars);
  assert.equal(result.code, 0, result.output);
  assert.equal(JSON.parse(result.output).loadedChannel, "telegram");
  const pid = await loaded();
  assert.notEqual(before, pid);
  assert.equal((await run(switchTo("telegram"), undefined, vars)).code, 0);
  assert.equal(await loaded(), pid);
  const revision = (await read()).revision;
  for (const [workerPid, rev, state] of [
    [Number(pid), revision - 1, "restart-required"],
    [Number(pid) + 1, revision, "unknown"],
  ]) {
    await writeFile(
      join(dir, "worker.json"),
      JSON.stringify({ channel: "telegram", pid: workerPid, revision: rev }),
    );
    const report = JSON.parse(
      (await run(["status", "--json"], undefined, vars)).output,
    );
    assert.equal(report.loadState, state);
  }
  assert.equal((await run(switchTo("slack"), undefined, vars)).code, 0);
});

for (const mode of ["slack", "concurrent", "none"]) {
  test(`unverified switch: ${mode} recovery`, async (t) => {
    const { run, read } = await setup(t, "darwin");
    await run(configure, both);
    await run(["service", "enable"], undefined, { MOCK_WORKER: "both" });
    const result = await run(switchTo("telegram"), undefined, {
      ...env,
      MOCK_WORKER: mode,
    });
    assert.equal(result.code, 1, result.output);
    const saved = await read();
    if (mode === "concurrent") {
      assert.equal(saved.config.inputDelaySeconds, 39);
      assert.equal(saved.config.activeChannel, "telegram");
    } else {
      assert.equal(saved.config.activeChannel, "slack");
    }
    assert.match(
      JSON.parse(result.output).error,
      mode === "slack" ? /已恢复 slack/ : /可能中断/,
    );
  });
}

test("a foreground worker reports its actual channel until restarted, then clears its record", async (t) => {
  const { dir, run } = await setup(t);
  assert.equal((await run(configure, both)).code, 0);
  const path = join(dir, "worker.json");
  let child;
  const processResult = run(["run"], undefined, {}, undefined, (p) => {
    child = p;
  });
  try {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (await readFile(path, "utf8").catch(() => "")) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const worker = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(worker, { pid: child.pid, revision: 1, channel: "slack" });
    const result = await run(switchTo("telegram"), undefined, env);
    assert.equal(result.code, 0, result.output);
    const state = JSON.parse(result.output);
    assert.equal(state.loadState, "restart-required");
    assert.equal(state.activeChannel, "telegram");
    assert.equal(state.loadedChannel, "slack");
    const report = JSON.parse((await run(["status", "--json"])).output);
    assert.match(report.error, /MY_BOT/);
    assert.equal(report.loadedChannel, "slack");
  } finally {
    if (child?.connected) child.send("stop");
    const result = await processResult;
    assert.equal(result.code, 0, result.output);
  }
  await assert.rejects(readFile(path), { code: "ENOENT" });
});

test("editing Slack preserves inactive Telegram references and protects the shared source", async (t) => {
  const { run, read, dir } = await setup(t);
  const original = {
    ...base,
    telegram: { botToken: env.MY_BOT, chatId: telegram.chatId },
  };
  assert.equal((await run(configure, original, env)).code, 0);
  const addSlack = [...configure, "--channel", "slack"];
  const source = { slackWebhook: { env: "MY_SLACK" } };
  const variables = { MY_SLACK: slackWebhook };
  const setupResult = await run(addSlack, source, variables);
  assert.equal(setupResult.code, 0, setupResult.output);
  const saved = await read();
  assert.equal(saved.config.activeChannel, "telegram");
  assert.deepEqual(saved.config.telegram, original.telegram);
  assert.deepEqual(saved.config.slackWebhook, source.slackWebhook);
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE-WEBHOOK|555111/);
  const envFile = join(dir, "shared.env");
  await writeFile(envFile, `MY_SLACK=${slackWebhook}\n`, { mode: 0o600 });
  assert.equal((await run(addSlack, { ...source, envFile })).code, 1);
  assert.deepEqual(await read(), saved);
  assert.equal((await run(switchTo("slack"), undefined, variables)).code, 0);
  const status = await run(["status", "--json"], undefined, {
    MY_SLACK: "PRIVATE-BAD",
  });
  assert.match(JSON.parse(status.output).error, /slackWebhook.*MY_SLACK/);
});
