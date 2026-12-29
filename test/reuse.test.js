import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// The real SDK against a local stand-in for the API: nothing here costs anything.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reuse-"));
process.env.REUSE_DIR = dir;
process.env.ANTHROPIC_API_KEY = "test";
delete process.env.FRESH;

let server;
let requests = [];
let reply = () => ({});
let claude;
let reuse;

const sse = (res, { text = '{"ok":true}', stop = "end_turn", container = null, hang = false }) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send("message_start", {
    message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5", content: [], stop_reason: null, stop_sequence: null, container, usage: { input_tokens: 1_000_000, output_tokens: 0 } },
  });
  if (hang) return;
  send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  send("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: stop, stop_sequence: null, container }, usage: { output_tokens: 0 } });
  send("message_stop", {});
  res.end();
};

before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      requests.push(JSON.parse(body));
      sse(res, reply(requests.length));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  claude = await import("../src/claude.js");
  reuse = await import("../src/reuse.js");
});
after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  requests = [];
  reply = () => ({});
});

const quiet = { info() {}, warn() {}, error() {} };
const ask = (content, extra = {}) => claude.runClaude({ model: "claude-opus-5", system: "s", messages: [{ role: "user", content }], outputSchema: { type: "object" }, label: "t", log: quiet, ...extra });

test("the same question is paid for once; a changed one is asked again", async () => {
  const first = await ask("monday");
  const again = await ask("monday");
  assert.equal(requests.length, 1);
  assert.equal(first.reused, false);
  assert.equal(again.reused, true);
  assert.equal(again.text, first.text);
  assert.equal(again.usage.input, 0);
  await ask("tuesday");
  await ask("monday", { effort: "low" });
  assert.equal(requests.length, 3);
});

test("FRESH ignores saved answers", async () => {
  await ask("fresh");
  process.env.FRESH = "1";
  await ask("fresh");
  delete process.env.FRESH;
  assert.equal(requests.length, 2);
});

test("failed answers are never saved", async () => {
  reply = (n) => (n === 1 ? { stop: "max_tokens" } : n === 2 ? { text: '{"cut' } : {});
  await assert.rejects(ask("bad"), claude.MaxTokensError);
  await assert.rejects(ask("bad"), SyntaxError);
  assert.equal((await ask("bad")).reused, false);
  assert.equal(requests.length, 3);
});

test("a timed-out call still shows up in the bill", async () => {
  reply = () => ({ hang: true });
  await assert.rejects(ask("slow", { label: "slow", timeoutMs: 300 }), claude.TimeoutError);
  assert.equal(claude.spendReport().byStage.slow.costUsd, 5);
});

test("tool loops cache the opening message and keep their container across a pause", async () => {
  reply = (n) => (n === 1 ? { stop: "pause_turn", container: { id: "ctr_1", expires_at: "2030-01-01T00:00:00Z" } } : {});
  await ask("loop", { tools: claude.webTools({ searches: 1, fetches: 1 }) });
  assert.deepEqual(requests[0].messages[0].content[0].cache_control, { type: "ephemeral" });
  assert.equal(requests[0].container, undefined);
  assert.equal(requests[1].container, "ctr_1");
});

test("old saved work is pruned, recent work is kept", () => {
  reuse.save("old", "k", 1);
  reuse.save("new", "k", 2);
  const old = path.join(dir, "old-k.json");
  fs.utimesSync(old, new Date(0), new Date(0));
  reuse.pruneSaved();
  assert.equal(fs.existsSync(old), false);
  assert.equal(reuse.readSaved("new", "k"), 2);
});
