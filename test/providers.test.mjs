// The Anthropic and OpenRouter providers against a local mock server: request shape, reply parsing, token counts, errors.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { callModel, pickProvider, parseReply, splitCommand, SYSTEM } from "../src/agent.mjs";

const REPLY = JSON.stringify({ edits: [{ file: "Foo.lean", old: "a", new: "b", label: "rename", reason: "r" }] });
let server, base, seen = [], next = null;

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      seen.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
      const [status, payload] = next(req.url);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

function withEnv(env, fn) {
  const keys = ["ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "ANTHROPIC_BASE_URL", "OPENROUTER_BASE_URL", "LEANBUMP_AGENT_CMD", "LEANBUMP_MODEL"];
  const old = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, env);
  return Promise.resolve(fn()).finally(() => { for (const k of keys) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } });
}

test("anthropic: posts /v1/messages with system and prompt, reads text and usage", () =>
  withEnv({ ANTHROPIC_API_KEY: "test-anthropic", ANTHROPIC_BASE_URL: base }, async () => {
    seen = [];
    next = () => [200, { content: [{ type: "thinking", thinking: "x" }, { type: "text", text: REPLY }], usage: { input_tokens: 1234, output_tokens: 56 } }];
    const p = pickProvider({ agent: "auto" });
    assert.equal(p.name, "anthropic");
    const r = await callModel(p, "fix this");
    assert.equal(seen[0].url, "/v1/messages");
    assert.equal(seen[0].headers["x-api-key"], "test-anthropic");
    assert.equal(seen[0].headers["anthropic-version"], "2023-06-01");
    assert.equal(seen[0].body.model, "claude-sonnet-5-5");
    assert.equal(seen[0].body.system, SYSTEM);
    assert.deepEqual(seen[0].body.messages, [{ role: "user", content: "fix this" }]);
    assert.equal(r.text, REPLY);
    assert.deepEqual([r.input_tokens, r.output_tokens, r.tokens_measured], [1234, 56, true]);
    assert.equal(parseReply(r.text).edits[0].new, "b");
  }));

test("anthropic: an API error stops with its status", () =>
  withEnv({ ANTHROPIC_API_KEY: "test-anthropic", ANTHROPIC_BASE_URL: base }, async () => {
    next = () => [529, { type: "error", error: { type: "overloaded_error" } }];
    await assert.rejects(callModel(pickProvider({ agent: "auto" }), "p"), /Anthropic API 529: .*overloaded_error/);
  }));

test("openrouter: posts /v1/chat/completions with bearer key, --model wins", () =>
  withEnv({ OPENROUTER_API_KEY: "test-openrouter", OPENROUTER_BASE_URL: base }, async () => {
    seen = [];
    next = () => [200, { choices: [{ message: { content: REPLY } }], usage: { prompt_tokens: 900, completion_tokens: 40 } }];
    const p = pickProvider({ agent: "auto", model: "some/model" });
    assert.equal(p.name, "openrouter");
    const r = await callModel(p, "fix that");
    assert.equal(seen[0].url, "/v1/chat/completions");
    assert.equal(seen[0].headers.authorization, "Bearer test-openrouter");
    assert.equal(seen[0].body.model, "some/model");
    assert.deepEqual(seen[0].body.messages, [{ role: "system", content: SYSTEM }, { role: "user", content: "fix that" }]);
    assert.deepEqual([r.text, r.input_tokens, r.output_tokens, r.tokens_measured], [REPLY, 900, 40, true]);
  }));

test("openrouter: no usage in the reply falls back to an estimate and says so", () =>
  withEnv({ OPENROUTER_API_KEY: "test-openrouter", OPENROUTER_BASE_URL: base }, async () => {
    next = () => [200, { choices: [{ message: { content: REPLY } }] }];
    const r = await callModel(pickProvider({ agent: "auto" }), "p");
    assert.equal(r.tokens_measured, false);
    assert.equal(r.output_tokens, Math.ceil(REPLY.length / 4));
  }));

test("openrouter: an API error stops with its status", () =>
  withEnv({ OPENROUTER_API_KEY: "test-openrouter", OPENROUTER_BASE_URL: base }, async () => {
    next = () => [401, { error: { message: "No auth credentials found" } }];
    await assert.rejects(callModel(pickProvider({ agent: "auto" }), "p"), /OpenRouter 401/);
  }));

test("provider choice: --no-agent beats any key, anthropic beats openrouter, no key means none", () =>
  withEnv({ ANTHROPIC_API_KEY: "a", OPENROUTER_API_KEY: "o" }, () => {
    assert.equal(pickProvider({ agent: "none" }), null);
    assert.equal(pickProvider({ agent: "auto" }).name, "anthropic");
    delete process.env.ANTHROPIC_API_KEY; delete process.env.OPENROUTER_API_KEY;
    assert.equal(pickProvider({ agent: "auto" }), null);
  }));

test("LEANBUMP_AGENT_CMD: split into a program and arguments, quotes group words, nothing is shell-interpreted", () => {
  assert.deepEqual(splitCommand("my-model --temp 0"), ["my-model", "--temp", "0"]);
  assert.deepEqual(splitCommand(`run "a b" 'c d' ""`), ["run", "a b", "c d", ""]);
  assert.deepEqual(splitCommand("cat | tee $HOME/x"), ["cat", "|", "tee", "$HOME/x"]);
  assert.throws(() => splitCommand("x 'open"), /unclosed quote/);
  assert.throws(() => splitCommand("   "), /empty/);
});

test("LEANBUMP_AGENT_CMD: the program gets the request on stdin with no shell in between", () =>
  withEnv({ LEANBUMP_AGENT_CMD: `${JSON.stringify(process.execPath)} -e "process.stdin.pipe(process.stdout)" ; echo injected` }, async () => {
    const p = pickProvider({ agent: "auto" });
    assert.equal(p.name, "cmd");
    const r = await callModel(p, "hello");
    // The program echoes its stdin; "; echo injected" reached it as arguments, never as a second shell command.
    assert.deepEqual(JSON.parse(r.text), { system: SYSTEM, prompt: "hello" });
  }));
