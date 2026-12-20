import assert from "node:assert/strict";

import {
  mkdtemp,
  readFile,
  readdir,
  stat,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import test from "node:test";

import { entry, fixture, serverFor } from "../fixtures/cli.mjs";
function session(subject, token) {
  return {
    subject,
    token,
    sessionId: subject,
    scopes: ["orchestration:read"],
    expiresAt: "2099-01-01T00:00:00Z",
  };
}
const settings = {
  origin: "http://127.0.0.1:1",
  stateSession: session("cli-issued-session", "PRIVATE-STATE"),
  eventsSession: session("mcp-client", "PRIVATE-EVENTS"),
  slackWebhook: "https://hooks.slack.com/services/T123/B123/PRIVATE-WEBHOOK",
};

test("English is the default, --lang overrides the environment, and version matches the package", async (t) => {
  const run = await fixture(t);
  const env = { T3_NOTIFY_LANG: "", LANG: "zh_CN.UTF-8" };
  const help = await run(["--help"], undefined, env);
  assert.match(help.output, /Usage: t3-reminder/);
  assert.doesNotMatch(help.output, /\p{Script=Han}/u);
  assert.match(
    (await run(["status"], undefined, env)).output,
    /Not configured/,
  );
  const version = JSON.parse(
    await readFile(new URL("../../package.json", import.meta.url), "utf8"),
  ).version;
  assert.equal((await run(["--version"])).output.trim(), version);
  const zh = await run(["service", "--lang", "zh", "--help"], undefined, env);
  assert.match(zh.output, /用法/);
  assert.doesNotMatch(
    zh.output,
    /Usage:|Commands:|Options:|display help|\[options\]/,
  );
  assert.match(
    (await run(["--lang=en", "service", "--help"])).output,
    /Restart/,
  );
  assert.match(
    (await run(["service", "help", "restart"])).output,
    /重启后台服务/,
  );
  for (const lang of ["en", "zh"]) {
    const setup = await run(["configure", "--lang", lang, "--help"]);
    assert.match(setup.output, /stateToken.*eventsToken/);
    assert.match(
      setup.output,
      lang === "en" ? /manage their expiry/ : /自行管理有效期/,
    );
  }
  assert.equal((await run(["--lang", "xx", "status"])).code, 1);
});

test("CLI routes nested help and rejects misplaced options without exposing arguments", async (t) => {
  const run = await fixture(t);
  const help = await run(["service", "--help"]);
  assert.equal(help.code, 0);
  for (const name of ["enable", "disable", "status"])
    assert.ok(help.output.includes(name));
  for (const args of [
    ["configure", "--templates"],
    ["status", "--stdin"],
    ["test", "PRIVATE-unknown"],
  ]) {
    const invalid = await run(args);
    assert.equal(invalid.code, 1);
    assert.match(invalid.output, /无效命令/);
  }
  const oversized = await run(["configure", "--stdin"], {
    padding: "测".repeat(24000),
  });
  assert.equal(oversized.code, 1);
  assert.match(oversized.output, /64 KiB/);
});

test("configuration survives a new process and an invalid edit", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "notify-config-"));
  const run = await fixture(t, dir);
  const saved = await run(["configure", "--stdin"], settings);
  assert.equal(saved.code, 0, saved.output);
  assert.match(saved.output, /已保存/);
  const path = join(dir, "config.json");
  assert.equal(
    JSON.parse(await readFile(path, "utf8")).config.slackWebhook,
    settings.slackWebhook,
  );
  if (process.platform !== "win32")
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.ok(!(await readdir(dir)).some((name) => name.includes(".sqlite")));
  const invalid = await run(["configure", "--stdin"], {
    ...settings,
    resultDelaySeconds: -1,
  });
  assert.notEqual(invalid.code, 0);
  for (const bad of [
    { origin: "invalid-url" },
    { slackWebhook: "invalid-url" },
    {
      eventsSession: {
        ...settings.eventsSession,
        scopes: ["orchestration:read", "orchestration:operate"],
      },
    },
    { eventsSession: settings.stateSession },
  ]) {
    const result = await run(["configure", "--stdin"], { ...settings, ...bad });
    assert.equal(result.code, 1);
    assert.match(result.output, new RegExp(Object.keys(bad)[0]));
  }
  const status = await run(["status"]);
  assert.match(status.output, /127\.0\.0\.1:1/);
  assert.match(status.output, /300[\s\S]*60/);
});

test("status checks separate read and event credentials through actual T3 routes", async (t) => {
  const run = await fixture(t);
  const events = [
    "thread.run_settled",
    "thread.needs_input",
    "thread.input_resolved",
  ];
  const polled = [];
  let failure = "",
    details = 0;
  const origin = await serverFor(t, async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    const rpc = req.url === "/mcp";
    const token = rpc
      ? settings.eventsSession.token
      : settings.stateSession.token;
    if (
      req.headers.authorization !== `Bearer ${token}` ||
      (failure === "auth" && !rpc) ||
      (failure === "mcp401" && rpc)
    ) {
      res.writeHead(401);
      return res.end("{}");
    }
    let body;
    if (rpc) {
      let raw = "";
      for await (const c of req) raw += c;
      const msg = JSON.parse(raw);
      assert.equal(msg.method, req.headers["mcp-method"]);
      assert.equal(req.headers["mcp-protocol-version"], "2026-07-28");
      assert.ok(
        msg.params._meta["io.modelcontextprotocol/clientCapabilities"]
          .extensions,
      );
      let result = {
        capabilities: { extensions: { "io.modelcontextprotocol/events": {} } },
      };
      if (msg.method === "events/list")
        result = {
          events: events.map((name) => ({
            name,
            delivery: failure === "capability" ? [] : ["poll"],
          })),
        };
      if (msg.method === "events/poll") {
        assert.equal(req.headers["mcp-name"], msg.params.name);
        assert.equal(msg.params.cursor, null);
        assert.deepEqual(msg.params.arguments, {
          includeSubagentChildren: true,
        });
        assert.equal(msg.params.maxEvents, 1);
        polled.push(msg.params.name);
        result = {
          events: [],
          cursor: "epoch.0",
          truncated: false,
          hasMore: false,
          nextPollMs: 1000,
        };
      }
      body = { jsonrpc: "2.0", id: msg.id, result };
    } else if (req.url === "/api/auth/session") {
      body = {
        authenticated: true,
        permissions: ["orchestration:read"],
        expiresAt: "2000-01-01T00:00:00Z",
      };
    } else {
      assert.equal(req.headers["x-t3-orchestration-protocol"], "2");
      if (req.url.endsWith("/shell"))
        body = {
          threads: failure === "empty" ? [] : [{ id: "one" }],
          archivedThreads: [],
        };
      else if (req.url === "/api/orchestration/threads/one") {
        details++;
        body = {
          projection: { thread: { id: "one" }, runs: [], runtimeRequests: [] },
        };
      } else {
        res.writeHead(404);
        body = {};
      }
    }
    res.end(JSON.stringify(body));
  });
  await run(["configure", "--stdin"], { ...settings, origin });
  const good = await run(["status"]);
  assert.equal(good.code, 0, good.output);
  assert.equal(details, 1);
  assert.deepEqual(polled, events);
  const report = await run(["status", "--json"], undefined, {
    T3_NOTIFY_LANG: "en",
  });
  assert.equal(report.code, 0, report.output);
  const data = JSON.parse(report.output);
  assert.ok(data.ok && data.snapshot.ok && data.events.ok);
  assert.doesNotMatch(report.output, /[Tt]oken|[Ww]ebhook|expiresAt/);
  assert.ok(!report.output.includes("\x1b["));
  for (const mode of ["auth", "capability", "mcp401", "empty"]) {
    failure = mode;
    const status = await run(["status"]);
    assert.equal(status.code, mode === "empty" ? 0 : 1, status.output);
    assert.match(
      status.output,
      {
        auth: /授权/,
        mcp401: /授权/,
        capability: /协议|能力/,
        empty: /无线程/,
      }[mode],
    );
  }
});

test("a manual Slack test makes a single POST and reports its delivery outcome", async (t) => {
  const run = await fixture(t);
  let mode = "ok",
    count = 0;
  const receiver = await serverFor(t, async (req, res) => {
    count++;
    let body = "";
    for await (const part of req) body += part;
    assert.equal(req.method, "POST");
    assert.deepEqual(JSON.parse(body), { text: "[测试] T3 延迟提醒连接成功" });
    if (mode === "lost") return req.socket.destroy();
    res.writeHead(
      { ok: 200, reject: 400, limit: 429, down: 503, strange: 200 }[mode],
    );
    res.end(
      {
        ok: "ok",
        reject: "invalid_payload",
        limit: "",
        down: "PRIVATE-SLACK-ERROR",
        strange: "unknown",
      }[mode],
    );
  });
  const preload = new URL("../fixtures/slack-loopback.mjs", import.meta.url)
    .href;
  const env = { TEST_RECEIVER: receiver };
  assert.equal(
    (await run(["configure", "--stdin"], settings, env, preload)).code,
    0,
  );
  assert.equal(count, 0);
  for (const [scenario, code, text] of [
    ["ok", 0, /已确认/],
    ["reject", 2, /确定未发出/],
    ["limit", 2, /确定未发出/],
    ["lost", 3, /可能已送达/],
    ["down", 3, /可能已送达/],
    ["strange", 3, /可能已送达/],
  ]) {
    mode = scenario;
    const before = count;
    const result = await run(["test", "slack"], undefined, env, preload);
    assert.equal(result.code, code, result.output);
    assert.match(result.output, text);
    assert.equal(count, before + 1);
  }
  const dead = new URL(receiver);
  const net = await import("node:net");
  const unused = net.createServer();
  await new Promise((resolve) => unused.listen(0, "127.0.0.1", resolve));
  dead.port = String(unused.address().port);
  await new Promise((resolve) => unused.close(resolve));
  assert.equal(
    (
      await run(
        ["test", "slack"],
        undefined,
        { TEST_RECEIVER: dead.href },
        preload,
      )
    ).code,
    2,
  );
});

test("configuration requires two distinct user tokens and never saves expiry metadata", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "notify-tokens-"));
  const run = await fixture(t, dir);
  const env = { T3_NOTIFY_LANG: "en" };
  const base = { origin: settings.origin, slackWebhook: settings.slackWebhook };
  const tokens = { stateToken: "PRIVATE-STATE", eventsToken: "PRIVATE-EVENTS" };
  for (const partial of [
    {},
    { stateToken: tokens.stateToken },
    { eventsToken: tokens.eventsToken },
    { ...tokens, eventsToken: tokens.stateToken },
    { ...tokens, eventsToken: "" },
  ]) {
    const failed = await run(
      ["configure", "--stdin"],
      { ...base, ...partial },
      env,
    );
    assert.equal(failed.code, 1);
    assert.match(failed.output, /token/i);
  }
  const unconfigured = await run(["status", "--json"], undefined, env);
  assert.equal(unconfigured.code, 1);
  assert.equal(JSON.parse(unconfigured.output).ok, false);
  const saved = await run(
    ["configure", "--stdin"],
    { ...base, ...tokens },
    env,
  );
  assert.equal(saved.code, 0, saved.output);
  assert.match(saved.output, /Configuration saved/);
  const path = join(dir, "config.json");
  const rejected = await run(
    ["configure", "--stdin"],
    { ...base, stateToken: "PRIVATE-INCOMPLETE" },
    env,
  );
  assert.equal(rejected.code, 1);
  const record = JSON.parse(await readFile(path, "utf8"));
  assert.equal(record.config.stateToken, tokens.stateToken);
  assert.equal(record.config.eventsToken, tokens.eventsToken);
  assert.doesNotMatch(JSON.stringify(record), /expiresAt/i);
  record.config.stateExpiresAt = "2000-01-01T00:00:00Z";
  record.config.eventsExpiresAt = "2000-01-01T00:00:00Z";
  await writeFile(path, JSON.stringify(record));
  const report = await run(["status", "--json"], undefined, env);
  assert.equal(JSON.parse(report.output).origin, base.origin);
  assert.doesNotMatch(report.output, /expiresAt|2000-01-01|expired/i);
  await writeFile(
    join(dir, "host/userdata/server-runtime.json"),
    JSON.stringify({ origin: base.origin, pid: -1 }),
  );
  assert.match(
    (await run(["status"], undefined, env)).output,
    /Cannot verify the local T3/,
  );
  record.config.unrecognized = "PRIVATE-UNKNOWN";
  await writeFile(path, JSON.stringify(record));
  const invalid = await run(["status", "--json"], undefined, env);
  assert.match(
    JSON.parse(invalid.output).error,
    /Invalid configuration in config.json/,
  );
  await writeFile(path, "{PRIVATE-BROKEN");
  const broken = await run(["status", "--json"], undefined, env);
  assert.match(JSON.parse(broken.output).error, /invalid JSON/);
});

test("a legacy state-only config can be upgraded without starting a service or losing settings", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "notify-upgrade-"));
  const run = await fixture(t, dir, "darwin");
  const path = join(dir, "config.json");
  const defaults = {
    origin: settings.origin,
    slackWebhook: settings.slackWebhook,
    resultDelaySeconds: 75,
    inputDelaySeconds: 12,
  };
  const legacy = JSON.stringify({
    revision: 4,
    config: {
      ...defaults,
      environmentId: "fixture-environment",
      stateToken: "PRIVATE-OLD",
      stateExpiresAt: "2000-01-01T00:00:00Z",
    },
  });
  await writeFile(path, legacy);
  const blocked = await run(["--lang", "en", "service", "restart"]);
  assert.equal(blocked.code, 1);
  assert.match(blocked.output, /eventsToken.*t3-reminder configure/);
  const status = await run(["status", "--json"]);
  assert.equal(status.code, 1);
  assert.match(JSON.parse(status.output).error, /缺少.*eventsToken.*configure/);
  assert.equal(
    JSON.parse((await run(["service", "--json"])).output).installed,
    false,
  );
  const partial = { ...defaults, stateToken: "PRIVATE-NEW" };
  assert.equal((await run(["configure", "--stdin"], partial)).code, 1);
  assert.equal(await readFile(path, "utf8"), legacy);
  const updated = { ...partial, eventsToken: "PRIVATE-EVENTS" };
  const result = await run(["configure", "--stdin"], updated);
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    revision: 5,
    config: { ...updated, environmentId: "fixture-environment" },
  });
  assert.match((await run(["service", "restart"])).output, /未启用/);
});

const telegramConfig = {
  origin: settings.origin,
  stateToken: "PRIVATE-STATE",
  eventsToken: "PRIVATE-EVENTS",
  telegram: { botToken: "123:PRIVATE-BOT", chatId: "-123456" },
};
const telegramOk = JSON.stringify({
  ok: true,
  result: { message_id: 1, text: "好".repeat(3000) },
});

test("Telegram configuration and test messages validate destinations, redact errors and never resend", async (t) => {
  const run = await fixture(t);
  const { telegram, ...base } = telegramConfig;
  for (const bad of [
    base,
    { ...settings, telegram },
    { ...base, telegram: { ...telegram, chatId: "abc" } },
    { ...base, telegram: { ...telegram, botToken: "PRIVATE-/bad" } },
  ]) {
    assert.equal((await run(["configure", "--stdin"], bad)).code, 1);
  }
  const setup = await run(["configure", "--stdin"], telegramConfig);
  assert.equal(setup.code, 0, setup.output);
  assert.match(setup.output, /test telegram/);
  assert.equal((await run(["test", "slack"])).code, 1);
  let status,
    description,
    count = 0;
  const receiver = await serverFor(t, async (req, res) => {
    count++;
    let raw = "";
    for await (const chunk of req) raw += chunk;
    assert.equal(req.method, "POST");
    assert.deepEqual(JSON.parse(raw), {
      chat_id: telegram.chatId,
      text: "[测试] T3 延迟提醒连接成功",
      link_preview_options: { is_disabled: true },
    });
    if (!status) return req.socket.destroy();
    res.writeHead(status);
    res.end(
      status === 200
        ? telegramOk
        : JSON.stringify({
            ok: false,
            error_code: status,
            description: `PRIVATE-${description}`,
            parameters: { retry_after: 10 },
          }),
    );
  });
  const preload = new URL("../fixtures/telegram-loopback.mjs", import.meta.url)
    .href;
  for (const [http, detail, code, expected] of [
    [200, "", 0, "confirmed"],
    [400, "chat not found", 2, "rejected"],
    [400, "message is too long", 2, "invalid-message"],
    [403, "blocked", 2, "rejected"],
    [401, "Unauthorized", 2, "rejected"],
    [429, "", 2, "limit"],
    [503, "", 3, "unknown"],
    [0, "", 3, "unknown"],
  ]) {
    status = http;
    description = detail;
    const before = count,
      now = Date.now();
    const result = await run(
      ["test", "telegram", "--json"],
      undefined,
      { TEST_RECEIVER: receiver },
      preload,
    );
    assert.equal(result.code, code, result.output);
    const { delivery, ok } = JSON.parse(result.output);
    assert.equal(ok, code === 0);
    if (expected === "limit") assert.ok(delivery.retryAt >= now + 10000);
    else assert.equal(delivery, expected);
    assert.equal(count, before + 1);
  }
});

for (const channel of ["slack", "telegram"])
  test(`${channel} sends only the still unread result after checking preview details`, (t) =>
    checkUnread(t, channel));
async function checkUnread(t, channel) {
  const run = await fixture(t);
  const receipts = [];
  let visited,
    finished,
    child,
    polls = 0;
  const origin = await serverFor(t, async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/mcp") {
      assert.equal(req.headers.authorization, "Bearer PRIVATE-EVENTS");
      let body = "";
      for await (const chunk of req) body += chunk;
      const { id, params, method } = JSON.parse(body);
      assert.equal(method, "events/poll");
      if (params.name !== "thread.run_settled") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: {
              events: [],
              cursor: null,
              hasMore: false,
              truncated: false,
              nextPollMs: 60000,
            },
          }),
        );
        return;
      }
      assert.equal(params.arguments.includeSubagentChildren, true);
      const events = [];
      if (++polls === 1) assert.equal(params.cursor, null);
      else if (polls === 2) {
        assert.equal(params.cursor, "page1");
        finished = Date.now();
        visited = new Date(finished - 2).toISOString();
        for (const [runId, occurredAt] of [
          ["first", visited],
          ["read-during-preview", new Date(finished - 1).toISOString()],
          ["second", new Date(finished).toISOString()],
          ["second", new Date(finished).toISOString()],
        ]) {
          events.push({
            data: {
              type: params.name,
              threadId: "thread-a",
              runId,
              occurredAt,
              title: "PRIVATE-TITLE",
            },
          });
        }
      }
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            events,
            cursor: `page${polls}`,
            hasMore: polls === 1,
            truncated: false,
            nextPollMs: 5000,
          },
        }),
      );
    } else if (req.url === "/api/orchestration/threads/thread-a") {
      res.end(
        JSON.stringify({
          projection: {
            thread: {
              id: "thread-a",
              title: "发布检查",
              lastVisitedAt: finished
                ? new Date(finished - 1).toISOString()
                : undefined,
            },
            messages: [
              ["second", "assistant", `发布检查完成${"好".repeat(130)}`, false],
              ["first", "assistant", "PRIVATE-earlier", false],
              ["third", "assistant", "PRIVATE-next", false],
              ["second", "user", "PRIVATE-prompt", false],
              ["second", "assistant", "PRIVATE-streaming", true],
            ].map(([runId, role, text, streaming]) => ({
              threadId: "thread-a",
              runId,
              role,
              text,
              streaming,
              createdAt: new Date().toISOString(),
            })),
            runs: [],
            runtimeRequests: [],
          },
        }),
      );
    } else {
      assert.equal(req.url, "/api/orchestration/shell");
      assert.equal(req.headers.authorization, "Bearer PRIVATE-STATE");
      assert.equal(req.headers["x-t3-orchestration-protocol"], "2");
      res.end(
        JSON.stringify({
          threads: [{ id: "thread-a", lastVisitedAt: visited }],
          archivedThreads: [],
        }),
      );
    }
  });
  const receiver = await serverFor(t, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    receipts.push({ at: Date.now(), text: JSON.parse(body).text });
    res.end(channel === "telegram" ? telegramOk : "ok");
    if (receipts.length === 1) setTimeout(() => child.send("stop"), 150);
  });
  assert.equal(
    (
      await run(["configure", "--stdin"], {
        ...settings,
        telegram: telegramConfig.telegram,
        activeChannel: channel,
        origin,
        resultDelaySeconds: 1,
      })
    ).code,
    0,
  );
  const timer = setTimeout(() => child?.kill("SIGKILL"), 8000);
  try {
    const preload = new URL(
      `../fixtures/${channel}-loopback.mjs`,
      import.meta.url,
    ).href;
    const result = await run(
      ["run"],
      undefined,
      { TEST_RECEIVER: receiver, T3_NOTIFY_DEBUG: "1" },
      preload,
      (p) => {
        child = p;
      },
    );
    assert.equal(result.code, 0, result.output);
    assert.match(
      result.output,
      /补查耗时 \d+ ms，读取 1 个会话，失败 0 个，待投递 \d+ 条/,
    );
    assert.doesNotMatch(result.output, /thread-a|发布检查/);
    assert.equal(receipts.length, 1);
    assert.ok(receipts[0].at >= finished + 1000);
    assert.match(
      receipts[0].text,
      channel === "telegram"
        ? /💬 回复结束\n💭 发布检查/
        : /💬 发布检查 · 回复结束/,
    );
    assert.ok(receipts[0].text.includes(`发布检查完成${"好".repeat(130)}`));
    assert.doesNotMatch(receipts[0].text, /PRIVATE-/);
  } finally {
    clearTimeout(timer);
  }
}

test("run waits for shell recovery and a matching thread snapshot proving it unread", async (t) => {
  let shellReads = 0;
  const directory = await mkdtemp(join(tmpdir(), "notify-no-preview-"));
  const run = await fixture(t, directory);
  await writeFile(
    join(directory, "templates.yaml"),
    "result:\n  showPreview: false\n",
  );
  let child,
    reads = 0;
  const receipts = [];
  const origin = await serverFor(t, async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/mcp") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { params, id } = JSON.parse(body);
      const events =
        params.cursor === null || params.name !== "thread.run_settled"
          ? []
          : [
              {
                data: {
                  type: "thread.run_settled",
                  runId: "settled",
                  threadId: "archive/2",
                  occurredAt: new Date().toISOString(),
                },
              },
            ];
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            events,
            cursor: "opaque",
            hasMore: params.cursor === null,
            truncated: false,
            nextPollMs: 60000,
          },
        }),
      );
    } else if (req.url === "/api/orchestration/shell") {
      if (++shellReads === 1) res.writeHead(503).end();
      else
        res.end(
          JSON.stringify({
            threads: [],
            archivedThreads: [{ id: "archive/2" }],
          }),
        );
    } else {
      if (req.url.endsWith("/threads/other")) {
        res.end(
          JSON.stringify({
            projection: {
              thread: { id: "other" },
              runs: [],
              runtimeRequests: [],
            },
          }),
        );
        return;
      }
      assert.equal(req.url, "/api/orchestration/threads/archive%2F2");
      reads++;
      const thread = {
        id: reads === 1 ? "other" : "archive/2",
        lastVisitedAt: reads === 2 ? null : "2020-01-01T00:00:00Z",
      };
      res.end(
        JSON.stringify({
          projection: { thread, runs: [], runtimeRequests: [] },
        }),
      );
    }
  });
  const receiver = await serverFor(t, async (req, res) => {
    for await (const _ of req) {
    }
    receipts.push(reads);
    res.end("ok");
    setTimeout(() => child.send("stop"), 50);
  });
  assert.equal(
    (
      await run(["configure", "--stdin"], {
        ...settings,
        origin,
        resultDelaySeconds: 0,
      })
    ).code,
    0,
  );
  const timer = setTimeout(() => child?.kill("SIGKILL"), 10000);
  try {
    const preload = new URL("../fixtures/slack-loopback.mjs", import.meta.url)
      .href;
    const result = await run(
      ["run"],
      undefined,
      { TEST_RECEIVER: receiver },
      preload,
      (p) => {
        child = p;
      },
    );
    assert.deepEqual(receipts, [3], result.output);
    assert.equal(shellReads, 4);
    assert.equal(result.code, 0);
  } finally {
    clearTimeout(timer);
  }
});

for (const channel of ["slack", "telegram"])
  test(`${channel} cancels resolved requests and delays pending questions`, (t) =>
    checkRequest(t, channel));
async function checkRequest(t, channel) {
  const dir = await mkdtemp(join(tmpdir(), "notify-template-"));
  const run = await fixture(t, dir);
  await writeFile(
    join(dir, "templates.json"),
    JSON.stringify({ question: { detail: "请查看待回答的问题 <!channel>。" } }),
  );
  const threadId = "thread-a";
  let child,
    createdAt,
    reads = 0;
  const messages = [];
  const origin = await serverFor(t, async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/mcp") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { id, params } = JSON.parse(body);
      const events = [];
      if (params.name === "thread.needs_input") {
        createdAt = Date.now();
        for (const [requestId, kind] of [
          ["first", "approval"],
          ["second", "user_input"],
        ]) {
          events.push({
            data: {
              type: params.name,
              threadId,
              requestId,
              kind,
              occurredAt: new Date(createdAt).toISOString(),
              details: "PRIVATE-DATA",
            },
          });
        }
      } else if (params.name === "thread.input_resolved") {
        events.push({
          data: {
            type: params.name,
            threadId,
            requestId: "first",
            kind: "approval",
            resolution: "resolved",
            occurredAt: new Date().toISOString(),
          },
        });
      }
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            events,
            cursor: "done",
            hasMore: false,
            truncated: false,
            nextPollMs: 60000,
          },
        }),
      );
    } else if (req.url.endsWith("/shell")) {
      res.end(
        JSON.stringify({
          threads: [{ id: threadId, projectId: "p", title: "登录页设计" }],
          archivedThreads: [],
          projects: [{ id: "p", title: "我的项目" }],
        }),
      );
    } else {
      assert.equal(req.url, "/api/orchestration/threads/thread-a");
      reads++;
      res.end(
        JSON.stringify({
          projection: {
            thread: { id: threadId, lastVisitedAt: new Date().toISOString() },
            runs: [],
            runtimeRequests: [
              { id: "first", status: "resolved" },
              { id: "second", status: "pending" },
            ],
          },
        }),
      );
    }
  });
  const receiver = await serverFor(t, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    messages.push({ payload: JSON.parse(body), at: Date.now() });
    res.end(channel === "telegram" ? telegramOk : "ok");
    setTimeout(() => child.send("stop"), 100);
  });
  const configured = await run(["configure", "--stdin"], {
    ...(channel === "telegram" ? telegramConfig : settings),
    origin,
    inputDelaySeconds: 1,
  });
  assert.equal(configured.code, 0, configured.output);
  const timer = setTimeout(() => child?.kill("SIGKILL"), 8000);
  try {
    const preload = new URL(
      `../fixtures/${channel}-loopback.mjs`,
      import.meta.url,
    ).href;
    const result = await run(
      ["run"],
      undefined,
      { TEST_RECEIVER: receiver },
      preload,
      (p) => {
        child = p;
      },
    );
    assert.equal(result.code, 0, result.output);
    assert.ok(reads >= 1);
    assert.equal(messages.length, 1);
    const { text, blocks } = messages[0].payload;
    assert.doesNotMatch(JSON.stringify(messages[0].payload), /PRIVATE-/);
    assert.ok(messages[0].at >= createdAt + 1000);
    if (channel === "telegram") {
      assert.match(text, /❓ 等待回答\n📁 我的项目\n💭 登录页设计/);
      assert.match(text, /请查看待回答的问题 <!channel>。/);
      return;
    }
    assert.match(text, /^❓ 登录页设计 · 等待回答\n/);
    assert.deepEqual(blocks[0], { type: "divider" });
    assert.match(blocks[3].elements[0].text, /我的项目 · /);
    assert.deepEqual(blocks[1].elements[0].elements[1], {
      type: "link",
      text: "登录页设计",
      style: { bold: true },
      url: "t3code://threads/fixture-environment/thread-a",
    });
    assert.equal(blocks[2].elements[0].type, "rich_text_section");
    assert.deepEqual(blocks[2].elements[0].elements, [
      { type: "text", text: "请查看待回答的问题 <!channel>。" },
    ]);
    assert.match(text, /&lt;!channel&gt;/);
  } finally {
    clearTimeout(timer);
  }
}

test("each new run skips pre-start pending requests and results, including the previous session's", async (t) => {
  const invoke = await fixture(t);
  let phase = 0,
    child,
    occurredAt;
  const receipts = [];
  const old = "2020-01-01T00:00:00Z";
  const origin = await serverFor(t, async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/mcp") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { id } = JSON.parse(body);
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            events: [],
            cursor: "cursor",
            truncated: false,
            hasMore: false,
            nextPollMs: 1000,
          },
        }),
      );
    } else if (req.url.endsWith("/shell")) {
      res.end(
        JSON.stringify({
          threads: [{ id: "one", lastVisitedAt: old }],
          archivedThreads: [],
        }),
      );
    } else {
      const now = new Date().toISOString();
      occurredAt ??= now;
      res.end(
        JSON.stringify({
          projection: {
            thread: { id: "one" },
            runs: [
              {
                id: "old",
                startedAt: old,
                completedAt: old,
                status: "completed",
              },
            ],
            runtimeRequests: [
              {
                id: "old",
                kind: "permission",
                createdAt: old,
                status: "pending",
              },
              {
                id: "first",
                kind: "command",
                createdAt: occurredAt,
                status: "pending",
              },
              ...(phase === 2
                ? [
                    {
                      id: "second",
                      kind: "user_input",
                      createdAt: now,
                      status: "pending",
                    },
                  ]
                : []),
            ],
          },
        }),
      );
    }
  });
  const receiver = await serverFor(t, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    receipts.push(JSON.parse(body).text);
    if (phase === 1) {
      const competing = await invoke(["run"]);
      assert.equal(competing.code, 1);
      assert.match(competing.output, /已有提醒进程/);
    }
    res.end("ok");
    setTimeout(() => child?.send("stop"), 80);
  });
  assert.equal(
    (
      await invoke(["configure", "--stdin"], {
        ...settings,
        origin,
        inputDelaySeconds: 0,
        resultDelaySeconds: 0,
      })
    ).code,
    0,
  );
  for (phase = 1; phase <= 2; phase++) {
    const timer = setTimeout(() => child?.kill("SIGKILL"), 4000);
    try {
      const result = await invoke(
        ["run"],
        undefined,
        { TEST_RECEIVER: receiver },
        new URL("../fixtures/slack-loopback.mjs", import.meta.url).href,
        (p) => {
          child = p;
        },
      );
      assert.equal(result.code, 0, result.output);
    } finally {
      clearTimeout(timer);
    }
  }
  assert.deepEqual(
    receipts.map((text) => text.split("\n")[0]),
    ["✋ 查看会话 · 等待审批", "❓ 查看会话 · 等待回答"],
  );
});

for (const gapType of ["截断", "断线重连"])
  test(
    gapType +
      " recovers an overdue request while another snapshot is still offline",
    async (t) => {
      const run = await fixture(t);
      let child,
        epoch = 1,
        firstScan = false,
        slowResponse;
      const texts = [];
      const origin = await serverFor(t, async (req, res) => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/mcp") {
          let body = "";
          for await (const chunk of req) body += chunk;
          const { id, params } = JSON.parse(body);
          const runStream = params.name === "thread.run_settled";
          const gap = runStream && epoch === 1 && firstScan;
          if (gap) {
            epoch = 2;
            if (gapType === "断线重连") {
              res.writeHead(503);
              res.end();
              return;
            }
          }
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              result: {
                events: [],
                cursor: `e${epoch}`,
                truncated: gap,
                hasMore: false,
                nextPollMs: runStream && epoch === 1 ? 50 : 30000,
              },
            }),
          );
          return;
        }
        if (req.url.endsWith("/shell")) {
          res.end(
            JSON.stringify({
              threads:
                epoch === 1
                  ? [{ id: "first" }]
                  : [{ id: "first" }, { id: "slow" }],
              archivedThreads: [],
            }),
          );
          return;
        }
        if (req.url.endsWith("/threads/slow")) {
          slowResponse = res;
          return;
        }
        firstScan = true;
        res.end(
          JSON.stringify({
            projection: {
              thread: { id: "first" },
              runs: [],
              runtimeRequests:
                epoch === 1
                  ? []
                  : [
                      {
                        id: "needed",
                        kind: "mcp-elicitation",
                        createdAt: new Date().toISOString(),
                        status: "pending",
                      },
                    ],
            },
          }),
        );
      });
      const receiver = await serverFor(t, async (req, res) => {
        let body = "";
        for await (const part of req) body += part;
        texts.push(JSON.parse(body).text);
        res.end("ok");
        setTimeout(() => {
          child.send("stop");
          slowResponse?.destroy();
        }, 80);
      });
      assert.equal(
        (
          await run(["configure", "--stdin"], {
            ...settings,
            origin,
            inputDelaySeconds: 0,
          })
        ).code,
        0,
      );
      const timer = setTimeout(() => {
        child?.kill("SIGKILL");
        slowResponse?.destroy();
      }, 3000);
      try {
        const result = await run(
          ["run"],
          undefined,
          { TEST_RECEIVER: receiver },
          new URL("../fixtures/slack-loopback.mjs", import.meta.url).href,
          (p) => {
            child = p;
          },
        );
        assert.equal(texts.length, 1, result.output);
        assert.match(texts[0], /^❓ 查看会话 · 等待回答\n/);
        assert.equal(result.code, 0);
      } finally {
        clearTimeout(timer);
      }
    },
  );

for (const channel of ["slack", "telegram"])
  test(`${channel} alerts once on T3 refusal across restarts`, (t) =>
    checkAuthAlert(t, channel));
async function checkAuthAlert(t, channel) {
  const run = await fixture(t);
  let alerts = 0;
  const receiver = await serverFor(t, async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { text } = JSON.parse(body);
    assert.match(text, /提醒已暂停.*configure/);
    assert.doesNotMatch(body, /PRIVATE-/);
    alerts++;
    res.end(channel === "telegram" ? telegramOk : "ok");
  });
  const origin = await serverFor(t, (_req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end("{}");
  });
  assert.equal(
    (
      await run(["configure", "--stdin"], {
        ...settings,
        telegram: telegramConfig.telegram,
        activeChannel: channel,
        origin,
      })
    ).code,
    0,
  );
  const preload = new URL(
    `../fixtures/${channel}-loopback.mjs`,
    import.meta.url,
  ).href;
  async function startPaused() {
    let child,
      stopped = false;
    const timer = setTimeout(() => child?.kill("SIGKILL"), 8000);
    try {
      const result = await run(
        ["run"],
        undefined,
        { TEST_RECEIVER: receiver },
        preload,
        (p) => {
          child = p;
          p.stderr.on("data", (chunk) => {
            if (!stopped && chunk.toString().includes("提醒已暂停")) {
              stopped = true;
              setTimeout(() => {
                if (process.platform === "win32") p.send("stop");
                else p.kill("SIGTERM");
              }, 200);
            }
          });
        },
      );
      assert.equal(result.code, 0, result.output);
      assert.match(result.output, /提醒已暂停.*configure/);
    } finally {
      clearTimeout(timer);
    }
  }
  await startPaused();
  assert.equal(alerts, 1);
  await startPaused();
  assert.equal(alerts, 1);
  const paused = await run(["status"]);
  assert.equal(paused.code, 1);
  assert.match(paused.output, /提醒已暂停/);
  // A user-supplied replacement token has a distinct alert fingerprint.
  await run(["configure", "--stdin"], {
    ...(channel === "telegram" ? telegramConfig : settings),
    origin,
    ...(channel === "telegram"
      ? { stateToken: "PRIVATE-NEW" }
      : { stateSession: session("cli-issued-session", "PRIVATE-NEW") }),
  });
  await startPaused();
  assert.equal(alerts, 2);
}

test("service enable registers the configured run entry for this login", async (t) => {
  const run = await fixture(t, undefined, "darwin");
  const home = await mkdtemp(join(tmpdir(), "notify & service-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { HOME: home, USERPROFILE: home, T3_NOTIFY_DATA_DIR: home };
  assert.equal((await run(["configure", "--stdin"], settings, env)).code, 0);
  for (let i = 0; i < 2; i++) {
    const enabled = await run(["service", "enable"], undefined, env);
    assert.equal(enabled.code, 0, enabled.output);
  }
  const xml = await readFile(
    join(home, "Library/LaunchAgents/com.t3-code-notify.agent.plist"),
    "utf8",
  );
  for (const value of [
    process.execPath,
    entry,
    "run",
    home.replace("&", "&amp;"),
  ])
    assert.ok(xml.includes(`<string>${value}</string>`));
  assert.match(xml, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.doesNotMatch(xml, /PRIVATE-|hooks\.slack/);
});

test("service status distinguishes login registration and a running job", async (t) => {
  const run = await fixture(t, undefined, "darwin");
  const empty = await run(["service", "status"]);
  assert.equal(empty.code, 0, empty.output);
  assert.match(empty.output, /未启用/);
  assert.match((await run(["service", "enable"])).output, /configure/);
  await run(["configure", "--stdin"], settings);
  await run(["service", "enable"]);
  assert.match((await run(["service", "status"])).output, /运行中/);
  assert.match((await run(["status"])).output, /运行中/);
});

test("service defaults to status, restart keeps the login item and verifies the new process", async (t) => {
  const run = await fixture(t, undefined, "darwin");
  const env = { T3_NOTIFY_LANG: "" };
  const status = async () => {
    const result = await run(["service", "--json"], undefined, env);
    assert.equal(result.code, 0, result.output);
    return JSON.parse(result.output);
  };
  const initial = await status();
  assert.equal(initial.installed, false);
  assert.equal(initial.running, false);
  const color = await run(["service"], undefined, { ...env, FORCE_COLOR: "1" });
  assert.ok(color.output.includes("\x1b[33m"));
  const noColor = await run(["service"], undefined, { ...env, NO_COLOR: "1" });
  assert.ok(!noColor.output.includes("\x1b["));
  const jsonError = await run(["service", "restart", "--json"], undefined, env);
  assert.equal(jsonError.code, 1);
  assert.equal(JSON.parse(jsonError.output).ok, false);
  assert.equal(
    (await run(["service"], undefined, env)).output,
    (await run(["service", "status"], undefined, env)).output,
  );
  await run(["configure", "--stdin"], settings, env);
  assert.equal((await run(["service", "restart"], undefined, env)).code, 1);
  assert.deepEqual(await status(), initial);
  const started = await run(["service", "enable"], undefined, env);
  assert.match(started.output, /Running/);
  assert.ok(!started.output.includes("\x1b["));
  const before = await status();
  assert.ok(before.pid > 0 && before.running);
  const twice = await run(["service", "enable"], undefined, env);
  assert.match(twice.output, /already running/);
  assert.equal((await status()).pid, before.pid);
  const restart = await run(["service", "restart", "--json"], undefined, env);
  assert.equal(restart.code, 0, restart.output);
  const after = JSON.parse(restart.output);
  assert.equal(after.installed, true);
  assert.equal(after.running, true);
  assert.notEqual(after.pid, before.pid);
  assert.equal(after.pid, (await status()).pid);
});

test("successful bootstrap without a running process reports a startup failure", async (t) => {
  const run = await fixture(t, undefined, "darwin");
  await run(["configure", "--stdin"], settings);
  const env = { FAIL_START: "1", T3_NOTIFY_LANG: "en" };
  const failed = await run(["service", "enable"], undefined, env);
  assert.equal(failed.code, 1, failed.output);
  assert.match(failed.output, /not running/i);
  const state = JSON.parse(
    (await run(["service", "status", "--json"], undefined, env)).output,
  );
  assert.equal(state.loaded, true);
  assert.equal(state.running, false);
  assert.equal(state.lastExitCode, 1);
  assert.equal((await run(["service", "restart"])).code, 0);
});

test("service disable stops the job, removes autostart and can be repeated", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "notify-disable-"));
  const run = await fixture(t, dir, "darwin");
  await run(["configure", "--stdin"], settings);
  assert.equal((await run(["service", "enable"])).code, 0);
  await rm(join(dir, "config.json"));
  for (let i = 0; i < 2; i++) {
    const stopped = await run(["service", "disable"]);
    assert.equal(stopped.code, 0, stopped.output);
    assert.match((await run(["service", "status"])).output, /未启用/);
  }
  for (const action of ["enable", "status", "disable"]) {
    const unsupported = await run(["service", action], undefined, {
      FAKE_PLATFORM: "linux",
    });
    assert.equal(unsupported.code, 1);
    assert.match(unsupported.output, /macOS.*run/);
  }
});

test("failed launchctl operations report recoverable status and can be retried", async (t) => {
  const run = await fixture(t, undefined, "darwin");
  await run(["configure", "--stdin"], settings);
  const failed = await run(["service", "enable"], undefined, {
    FAIL_LAUNCHCTL: "bootstrap",
  });
  assert.equal(failed.code, 1);
  assert.match(failed.output, /加载失败/);
  assert.match((await run(["service", "status"])).output, /已安装但未加载/);
  assert.equal((await run(["service", "enable"])).code, 0);
  assert.equal(
    (
      await run(["service", "disable"], undefined, {
        FAIL_LAUNCHCTL: "bootout",
      })
    ).code,
    1,
  );
  assert.match((await run(["service", "status"])).output, /运行中/);
  assert.equal((await run(["service", "disable"])).code, 0);
});
