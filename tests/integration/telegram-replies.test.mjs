import assert from "node:assert/strict";
import test from "node:test";
import { fixture, serverFor } from "../fixtures/cli.mjs";

const replyConfig = {
  origin: "http://127.0.0.1:1",
  stateToken: "PRIVATE-STATE",
  eventsToken: "PRIVATE-EVENTS",
  inputDelaySeconds: 0,
  telegram: {
    botToken: "123:PRIVATE-BOT",
    chatId: "123456",
    replyToken: "PRIVATE-REPLY",
  },
};
const replyPreload = new URL(
  "../fixtures/telegram-replies.mjs",
  import.meta.url,
).href;

test("Telegram replies require a separate credential and a private chat", async (t) => {
  const run = await fixture(t);
  for (const invalid of [
    { chatId: "-456" },
    { replyToken: "PRIVATE-STATE" },
    { replyToken: "PRIVATE-EVENTS" },
    { replyToken: "123:PRIVATE-BOT" },
  ]) {
    const result = await run(["configure", "--stdin"], {
      ...replyConfig,
      telegram: { ...replyConfig.telegram, ...invalid },
    });
    assert.equal(result.code, 1);
  }
});

for (const scenario of [
  "answer",
  "changed",
  "lost",
  "external",
  "multi",
  "several",
  "sensitive",
  "invalid-token",
  "retry-poll",
  "stale",
  "approval",
  "denied",
  "webhook",
  "conflict",
  "edit-failed",
]) {
  test(`Telegram button flow: ${scenario}`, { timeout: 12000 }, async (t) => {
    const run = await fixture(t);
    const ref = { threadId: "thread-test", requestId: "request-1" };
    const q = {
      id: "choice",
      header: "确认",
      question: "继续吗？",
      options: [
        { label: "继续", value: "go", description: "运行测试" },
        { label: "停止", description: "取消" },
      ],
    };
    let reads = 0,
      posts = 0,
      updates = 0,
      child,
      waiting,
      button,
      stopping = false;
    const edits = [],
      acks = [],
      messages = [];
    function stop() {
      if (stopping) return;
      stopping = true;
      setTimeout(() => child?.send("stop"), 70);
    }
    const noButtons = [
      "multi",
      "several",
      "sensitive",
      "invalid-token",
      "approval",
      "webhook",
      "conflict",
    ].includes(scenario);
    const conflict = Promise.withResolvers();
    const fulfilled = () => scenario === "external" && button;
    const origin = await serverFor(t, async (req, res) => {
      res.setHeader("Content-Type", "application/json");
      const now = new Date().toISOString();
      if (req.url === "/api/orchestration/shell")
        return res.end(
          JSON.stringify({
            threads: [{ id: ref.threadId, title: "示例会话" }],
            archivedThreads: [],
          }),
        );
      if (req.url.startsWith("/api/orchestration/threads/"))
        return res.end(
          JSON.stringify({
            projection: {
              thread: { id: ref.threadId },
              runs: [],
              runtimeRequests: [
                {
                  id: ref.requestId,
                  kind: scenario === "approval" ? "command" : "user_input",
                  createdAt: now,
                  status: fulfilled() ? "resolved" : "pending",
                },
              ],
            },
          }),
        );
      assert.equal(req.url, "/mcp");
      let raw = "";
      for await (const c of req) raw += c;
      const { method, id, params } = JSON.parse(raw);
      const done = (result) =>
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      const auth = req.headers.authorization;
      if (method === "tools/list") {
        assert.equal(auth, "Bearer PRIVATE-REPLY");
        if (scenario === "invalid-token") return res.writeHead(401).end("{}");
        return done({ tools: [{ name: "t3_pending_request" }] });
      }
      if (method === "events/poll") {
        assert.equal(auth, "Bearer PRIVATE-EVENTS");
        const input = params.name === "thread.needs_input" && !params.cursor;
        const terminal = params.name === "thread.input_resolved" && fulfilled();
        if (input && scenario === "conflict") await conflict.promise;
        return done({
          events:
            input || terminal
              ? [
                  {
                    data: {
                      ...ref,
                      type: params.name,
                      kind: scenario === "approval" ? "approval" : "user_input",
                      occurredAt: now,
                      ...(terminal && { resolution: "resolved" }),
                    },
                  },
                ]
              : [],
          cursor: "start",
          hasMore: false,
          truncated: false,
          nextPollMs: scenario === "external" ? 50 : 60000,
        });
      }
      assert.equal(method, "tools/call");
      assert.equal(params.name, "t3_pending_request");
      if (params.arguments.action === "read") {
        assert.equal(auth, "Bearer PRIVATE-EVENTS");
        assert.deepEqual(params.arguments, { ...ref, action: "read" });
        reads++;
        const question = { ...q, multiSelect: scenario === "multi" };
        if (scenario === "sensitive") question.isSecret = true;
        if (scenario === "changed" && reads > 1)
          question.options = [...q.options].reverse();
        return done({
          structuredContent: {
            requestId: ref.requestId,
            questions:
              scenario === "several" ? [question, question] : [question],
          },
        });
      }
      posts++;
      assert.equal(auth, "Bearer PRIVATE-REPLY");
      assert.deepEqual(params.arguments, {
        ...ref,
        action: "respond",
        answers: { choice: scenario === "edit-failed" ? "停止" : "go" },
      });
      if (scenario === "lost") return req.socket.destroy();
      if (scenario === "denied")
        return done({
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({ code: "capability_denied" }),
            },
          ],
        });
      return done({ structuredContent: { sequence: 17 } });
    });
    function flush() {
      if (!waiting || !button || scenario === "external") return;
      const click = {
        id: "button",
        message: { message_id: 42, chat: { id: 123456, type: "private" } },
        from: { id: 123456, is_bot: false },
        data: button.callback_data,
      };
      const invalid = [
        { from: { id: 4, is_bot: false } },
        { message: { ...click.message, chat: { type: "private", id: 789 } } },
        { message: { ...click.message, message_id: 41 } },
        { data: "not-a-button" },
        { data: `${button.callback_data.slice(0, -1)}9` },
      ];
      if (scenario === "stale") {
        click.data = "r:ccd39e3d-51bf-44c2-85d0-4f257528859a:1";
        click.message.message_id = 81;
        click.message.reply_markup = {
          inline_keyboard: [[{ callback_data: click.data }]],
        };
        waiting.end(
          JSON.stringify({
            ok: true,
            result: [{ update_id: 7, callback_query: click }],
          }),
        );
        waiting = undefined;
        return;
      }
      const page = [...invalid, {}, {}].map((patch, i) => ({
        update_id: i + 1,
        callback_query: { ...click, ...patch, id: String(i) },
      }));
      waiting.end(JSON.stringify({ ok: true, result: page }));
      waiting = undefined;
    }
    const receiver = await serverFor(t, async (req, res) => {
      let raw = "";
      for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      assert.doesNotMatch(raw, /PRIVATE-|request-1|thread-test/);
      const ok = (result) => res.end(JSON.stringify({ ok: true, result }));
      switch (req.url) {
        case "/getWebhookInfo":
          return ok({
            url: scenario === "webhook" ? "https://example.invalid" : "",
          });
        case "/getUpdates":
          updates++;
          assert.deepEqual(body.allowed_updates, ["callback_query"]);
          if (scenario === "retry-poll" && updates === 1)
            return req.socket.destroy();
          if (scenario === "conflict")
            return res
              .writeHead(409)
              .end(JSON.stringify({ ok: false, error_code: 409 }));
          if (body.offset !== undefined) {
            assert.equal(body.offset, 8);
            stop();
            return;
          }
          waiting = res;
          flush();
          return;
        case "/sendMessage": {
          messages.push(body);
          if (body.text.includes("按钮回复已暂停")) conflict.resolve();
          const buttons = body.reply_markup?.inline_keyboard.flat();
          if (buttons) {
            assert.deepEqual(
              buttons.map((b) => b.text),
              ["继续", "停止"],
            );
            assert.match(body.text, /继续吗？[\s\S]*运行测试/);
            button = buttons[scenario === "edit-failed" ? 1 : 0];
            assert.ok(Buffer.byteLength(button.callback_data) <= 64);
          }
          ok({ message_id: 42 });
          if (noButtons && /等待回答|等待审批/.test(body.text)) stop();
          if (scenario === "denied" && body.text.includes("按钮回复已暂停"))
            stop();
          flush();
          return;
        }
        case "/answerCallbackQuery":
          acks.push(body);
          return ok(true);
        case "/editMessageReplyMarkup":
          if (scenario === "stale") assert.equal(body.message_id, 81);
          return ok(true);
        case "/editMessageText":
          edits.push(body);
          assert.equal(body.message_id, 42);
          assert.deepEqual(body.reply_markup.inline_keyboard, []);
          if (scenario === "external") stop();
          if (scenario === "edit-failed")
            return res
              .writeHead(400)
              .end(JSON.stringify({ ok: false, error_code: 400 }));
          return ok({ message_id: 42 });
        default:
          assert.fail(req.url);
      }
    });
    const configured = await run(["configure", "--stdin"], {
      ...replyConfig,
      origin,
    });
    assert.equal(configured.code, 0, configured.output);
    const guard = setTimeout(() => child?.kill("SIGKILL"), 6500);
    try {
      const result = await run(
        ["run"],
        undefined,
        { TEST_RECEIVER: receiver },
        replyPreload,
        (p) => {
          child = p;
        },
      );
      assert.equal(result.code, 0, result.output);
      assert.equal(
        posts,
        ["answer", "retry-poll", "lost", "denied", "edit-failed"].includes(
          scenario,
        )
          ? 1
          : 0,
      );
      if (scenario === "stale") {
        assert.equal(edits.length, 0);
        assert.equal(reads, 1);
        assert.match(acks[0].text, /过期/);
        return;
      }
      if (noButtons) {
        assert.equal(button, undefined);
        if (["webhook", "invalid-token"].includes(scenario))
          assert.equal(updates, 0);
        if (scenario === "approval") assert.equal(reads, 0);
      } else {
        assert.equal(edits.length, 1);
        assert.match(
          edits[0].text,
          scenario === "lost"
            ? /未确认/
            : scenario === "denied"
              ? /暂停/
              : ["changed", "external"].includes(scenario)
                ? /失效/
                : /已回答/,
        );
        if (scenario === "answer") {
          assert.equal(reads, 2);
          assert.equal(acks.length, 7);
        }
        if (scenario === "edit-failed")
          assert.ok(messages.some((m) => m.text.includes("已回答：停止")));
      }
    } finally {
      clearTimeout(guard);
    }
  });
}

test("reply status checks the webhook and MCP tool without consuming updates or submitting answers", async (t) => {
  const run = await fixture(t);
  let conflict = false;
  const receiver = await serverFor(t, (req, res) => {
    assert.equal(req.url, "/getWebhookInfo");
    res.end(
      JSON.stringify({
        ok: true,
        result: { url: conflict ? "https://example.invalid" : "" },
      }),
    );
  });
  const origin = await serverFor(t, async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/auth/session")
      return res.end(
        JSON.stringify({
          authenticated: true,
          permissions: ["orchestration:read"],
        }),
      );
    if (req.url.endsWith("/shell"))
      return res.end(JSON.stringify({ threads: [], archivedThreads: [] }));
    let raw = "";
    for await (const c of req) raw += c;
    const { method, id } = JSON.parse(raw);
    const result = {
      "tools/list": { tools: [{ name: "t3_pending_request" }] },
      "server/discover": {
        capabilities: { extensions: { "io.modelcontextprotocol/events": {} } },
      },
      "events/list": {
        events: [
          "thread.run_settled",
          "thread.needs_input",
          "thread.input_resolved",
        ].map((name) => ({ name, delivery: ["poll"] })),
      },
      "events/poll": {
        events: [],
        cursor: "x",
        hasMore: false,
        truncated: false,
        nextPollMs: 30000,
      },
    }[method];
    assert.ok(result);
    res.end(JSON.stringify({ id, jsonrpc: "2.0", result }));
  });
  assert.equal(
    (await run(["configure", "--stdin"], { ...replyConfig, origin })).code,
    0,
  );
  for (conflict of [false, true]) {
    const response = await run(
      ["status", "--json"],
      undefined,
      { TEST_RECEIVER: receiver },
      replyPreload,
    );
    const report = JSON.parse(response.output);
    assert.equal(report.replies.reason, conflict ? "conflict" : "ready");
    assert.equal(report.ok, !conflict);
    assert.equal(response.code, conflict ? 1 : 0);
  }
});
