import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  stat,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const launchctl = fileURLToPath(
  new URL("../fixtures/launchctl.mjs", import.meta.url),
);
const entry = fileURLToPath(new URL("../../dist/main.js", import.meta.url));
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

async function fixture(t, directory, platform) {
  const dir = directory ?? (await mkdtemp(join(tmpdir(), "notify-test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const home = join(dir, "host");
  await mkdir(join(home, "userdata"), { recursive: true });
  await writeFile(
    join(home, "userdata/environment-id"),
    "fixture-environment\n",
  );
  const runtime = join(home, "userdata/server-runtime.json");
  return async (args, data, env = {}, preload, onSpawn) => {
    if (data?.origin && URL.canParse(data.origin))
      await writeFile(
        runtime,
        JSON.stringify({ origin: data.origin, pid: process.pid }),
      );
    const cwd = await mkdtemp(join(dir, "run-"));
    const child = spawn(
      process.execPath,
      [
        "--import",
        launchctl,
        ...(preload ? ["--import", preload] : []),
        entry,
        ...args,
      ],
      {
        cwd,
        stdio: ["pipe", "pipe", "pipe", "ipc"],
        env: {
          ...process.env,
          HOME: dir,
          USERPROFILE: dir,
          ...(platform && { FAKE_PLATFORM: platform }),
          T3_NOTIFY_DATA_DIR: dir,
          T3CODE_HOME: home,
          ...env,
        },
      },
    );
    onSpawn?.(child);
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => (output += chunk));
    child.stdin.end(data ? JSON.stringify(data) : undefined);
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    assert.doesNotMatch(output, /PRIVATE-/);
    return { code, output };
  };
}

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
  assert.match(status.output, /300.*60/);
});

async function serverFor(t, handler) {
  const { createServer } = await import("node:http");
  const server = createServer(handler);
  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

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
        expiresAt:
          failure === "expiry"
            ? "2000-01-01T00:00:00Z"
            : "2099-01-01T00:00:00Z",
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
  for (const mode of ["auth", "expiry", "capability", "mcp401", "empty"]) {
    failure = mode;
    const status = await run(["status"]);
    assert.equal(status.code, mode === "empty" ? 0 : 1, status.output);
    assert.match(
      status.output,
      {
        auth: /授权/,
        mcp401: /授权/,
        expiry: /过期/,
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

test("automatic configuration requests two scoped credentials for the selected host", async (t) => {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const run = await fixture(t);
  const home = await mkdtemp(join(tmpdir(), "notify-host-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const launcher = join(home, "fake-t3.cjs");
  await mkdir(join(home, "userdata"));
  await writeFile(
    join(home, "userdata/environment-id"),
    "fixture-environment\n",
  );
  await writeFile(
    join(home, "userdata/server-runtime.json"),
    JSON.stringify({ origin: settings.origin, pid: process.pid }),
  );
  await writeFile(
    launcher,
    `#!/usr/bin/env node
const args=process.argv.slice(2);
const field=k=>args[args.indexOf(k)+1];
if (args.slice(0,3).join(' ')!=='auth session issue' || field('--scope')!=='orchestration:read' || field('--base-dir')!==process.env.T3CODE_HOME || field('--ttl')!=='30d' || !args.includes('--json'))process.exit(1);
const kind=args.includes('--subject')?field('--subject'):'cli-issued-session';
if(process.env.FAIL_SECOND && kind==='mcp-client')process.exit(1);
console.log(JSON.stringify({subject:kind,sessionId:'session-'+kind,scopes:['orchestration:read'],token:'PRIVATE-'+kind,expiresAt:'2099-01-01T00:00:00Z'}));
`,
    { mode: 0o700 },
  );
  const env = { T3CODE_HOME: home, T3_CLI_PATH: launcher };
  const data = { origin: settings.origin, slackWebhook: settings.slackWebhook };
  const interrupted = await run(["configure", "--stdin"], data, {
    ...env,
    FAIL_SECOND: "1",
  });
  assert.equal(interrupted.code, 1);
  assert.match(interrupted.output, /session-cli-issued-session/);
  assert.match((await run(["status"])).output, /尚未配置/);
  assert.equal((await run(["configure", "--stdin"], data, env)).code, 0);
  assert.match((await run(["status"], undefined, env)).output, /2099-01-01/);
  await writeFile(
    join(home, "userdata/server-runtime.json"),
    JSON.stringify({ origin: settings.origin, pid: -1 }),
  );
  assert.match(
    (await run(["status"], undefined, env)).output,
    /无法确认本机 T3/,
  );
  const stale = await run(["configure", "--stdin"], data, env);
  assert.equal(stale.code, 1);
  assert.doesNotMatch(stale.output, /session-cli-issued-session/);
});

test("a slow configuration cannot overwrite a concurrent edit", async (t) => {
  const { access } = await import("node:fs/promises");
  const { setTimeout: sleep } = await import("node:timers/promises");
  const run = await fixture(t);
  const home = await mkdtemp(join(tmpdir(), "notify-race-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, "userdata"));
  await writeFile(
    join(home, "userdata/environment-id"),
    "fixture-environment\n",
  );
  await writeFile(
    join(home, "userdata/server-runtime.json"),
    JSON.stringify({ origin: settings.origin, pid: process.pid }),
  );
  const launcher = join(home, "issuer.cjs");
  await writeFile(
    launcher,
    `#!/usr/bin/env node
const fs=require('node:fs');
const path=require('node:path');
const home=process.env.T3CODE_HOME;
fs.writeFileSync(path.join(home,'started'),'');
const until=setInterval(()=>{
if(!fs.existsSync(path.join(home,'release')))return;
clearInterval(until);
const subject=process.argv.includes('--subject')?'mcp-client':'cli-issued-session';
console.log(JSON.stringify({subject,token:'PRIVATE-'+subject,scopes:['orchestration:read'],sessionId:subject,expiresAt:'2099-01-01T00:00:00Z'}));
},25);`,
    { mode: 0o700 },
  );
  const env = { T3CODE_HOME: home, T3_CLI_PATH: launcher };
  const first = run(
    ["configure", "--stdin"],
    { origin: settings.origin, slackWebhook: settings.slackWebhook },
    env,
  );
  try {
    const deadline = Date.now() + 5000;
    while (
      !(await access(join(home, "started")).then(
        () => true,
        () => false,
      ))
    ) {
      assert.ok(Date.now() < deadline, "issuer failed to start");
      await sleep(25);
    }
    const second = await run(
      ["configure", "--stdin"],
      { ...settings, inputDelaySeconds: 32 },
      env,
    );
    assert.equal(second.code, 0, second.output);
  } finally {
    await writeFile(join(home, "release"), "");
  }
  const stale = await first;
  assert.match(stale.output, /被另一进程修改/);
  assert.equal(stale.code, 1);
  assert.match((await run(["status"], undefined, env)).output, /300.*32/);
});

test("run waits for each round and only sends the still unread result", async (t) => {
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
        visited = new Date(finished - 1).toISOString();
        for (const [runId, occurredAt] of [
          ["first", visited],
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
            thread: { id: "thread-a", title: "发布检查" },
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
    res.end("ok");
    setTimeout(() => child.send("stop"), 150);
  });
  assert.equal(
    (
      await run(["configure", "--stdin"], {
        ...settings,
        origin,
        resultDelaySeconds: 1,
      })
    ).code,
    0,
  );
  const timer = setTimeout(() => child?.kill("SIGKILL"), 8000);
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
    assert.equal(result.code, 0, result.output);
    assert.equal(receipts.length, 1);
    assert.ok(receipts[0].at >= finished + 1000);
    assert.match(receipts[0].text, /💬 发布检查 · 回复结束/);
    assert.ok(receipts[0].text.includes(`发布检查完成${"好".repeat(130)}`));
    assert.doesNotMatch(receipts[0].text, /PRIVATE-/);
  } finally {
    clearTimeout(timer);
  }
});

test("run falls back when shell fails and waits until a matching thread snapshot proves it unread", async (t) => {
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
      res.writeHead(503).end();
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
        lastVisitedAt:
          reads === 2
            ? null
            : reads === 3
              ? "yesterday"
              : "2020-01-01T00:00:00Z",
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
  const timer = setTimeout(() => child?.kill("SIGKILL"), 6500);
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
    assert.deepEqual(receipts, [4], result.output);
    assert.equal(result.code, 0);
  } finally {
    clearTimeout(timer);
  }
});

test("run cancels one request and sends only its sibling's short reminder after the input delay", async (t) => {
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
    res.end("ok");
    setTimeout(() => child.send("stop"), 100);
  });
  const configured = await run(["configure", "--stdin"], {
    ...settings,
    origin,
    inputDelaySeconds: 1,
  });
  assert.equal(configured.code, 0, configured.output);
  const timer = setTimeout(() => child?.kill("SIGKILL"), 8000);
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
    assert.equal(result.code, 0, result.output);
    assert.ok(reads >= 1);
    assert.equal(messages.length, 1);
    const { text, blocks } = messages[0].payload;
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
    assert.doesNotMatch(JSON.stringify(messages[0].payload), /PRIVATE-/);
    assert.ok(messages[0].at >= createdAt + 1000);
  } finally {
    clearTimeout(timer);
  }
});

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

test("expired or revoked credentials pause CLI reminders and alert once across restarts", async (t) => {
  const run = await fixture(t);
  let alerts = 0;
  const receiver = await serverFor(t, async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { text } = JSON.parse(body);
    assert.match(text, /提醒已暂停.*configure/);
    assert.doesNotMatch(body, /PRIVATE-/);
    alerts++;
    res.end("ok");
  });
  const origin = await serverFor(t, (_req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end("{}");
  });
  const expired = {
    ...settings,
    origin,
    stateSession: {
      ...settings.stateSession,
      expiresAt: "2000-01-01T00:00:00Z",
    },
  };
  assert.equal((await run(["configure", "--stdin"], expired)).code, 0);
  const preload = new URL("../fixtures/slack-loopback.mjs", import.meta.url)
    .href;
  async function startPaused() {
    let child,
      stopped = false;
    const timer = setTimeout(() => child?.kill("SIGKILL"), 3000);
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
              setTimeout(() => p.send("stop"), 200);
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
  // Fresh credentials clear the previous fingerprint; a new 401 must alert again.
  await run(["configure", "--stdin"], { ...settings, origin });
  await startPaused();
  assert.equal(alerts, 2);
});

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
