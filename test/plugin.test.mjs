import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  apply,
  buildSessionSummary,
  Config,
  extractTask,
  name,
  resolveOptions,
  turnEventSlice,
} from "../lib/index.js";

const dirs = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function fakeContext() {
  const handlers = new Map();
  const logs = { info: [], warn: [] };
  return {
    handlers,
    logs,
    ctx: {
      on(event, fn) {
        handlers.set(event, fn);
      },
      effect(fn) {
        fn();
      },
      logger: {
        info: (message) => logs.info.push(String(message)),
        warn: (message) => logs.warn.push(String(message)),
      },
    },
  };
}

async function createRepo() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "dsh-agentreceipt-"));
  dirs.push(dir);
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "core.autocrlf", "false");
  await mkdir(path.join(dir, "src"), { recursive: true });
  await writeFile(path.join(dir, "src", "app.js"), "export const a = 1;\n");
  await writeFile(path.join(dir, "test.js"), "console.log('2 passed');\n");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "node test.js" } }));
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  await writeFile(path.join(dir, "src", "app.js"), "export const a = 2;\n");
  return dir;
}

function sampleTurn(cwd, sessionId = "session-test-1") {
  const events = [
    { type: "turn/start", seq: 1, time: 1798699529000, data: { turn: 1 } },
    { type: "request/header", seq: 2, time: 1798699529100, data: { header: { config: { provider: "capy", model: "deepseek-v4.1-flash" } } } },
    { type: "user/message", seq: 3, time: 1798699529200, data: { content: [{ type: "text", text: "change a to 2 and run the tests" }], source: { kind: "user" } } },
    { type: "assistant/message", seq: 4, time: 1798699531000, data: { turn: 1, step: 1, usage: { inputTokens: 1000, outputTokens: 200, reasoningTokens: 40 }, message: { role: "assistant", content: [], source: { model: "deepseek-v4.1-flash" } } } },
    { type: "tool/call", seq: 5, time: 1798699532000, data: { turn: 1, step: 1, callId: "call-1", name: "bash", arguments: JSON.stringify({ command: "npm test" }) } },
    { type: "tool/result", seq: 6, time: 1798699533000, data: { turn: 1, step: 1, message: { role: "tool", content: [] } } },
    { type: "assistant/message", seq: 7, time: 1798699534000, data: { turn: 1, step: 2, usage: { inputTokens: 500, outputTokens: 100 }, message: { role: "assistant", content: [], source: { model: "deepseek-v4.1-flash" } } } },
    { type: "turn/end", seq: 8, time: 1798699535000, data: { turn: 1, reason: { kind: "completed" } } },
  ];
  const session = { id: sessionId, header: { cwd }, events };
  return { session, endEvent: events[events.length - 1] };
}

describe("plugin helpers", () => {
  it("exports a DSH plugin identity and config schema", () => {
    assert.equal(name, "agentreceipt");
    assert.equal(typeof apply, "function");
    assert.equal(typeof Config, "function");
  });

  it("resolves options and defaults", () => {
    const previous = process.env.DSH_HOME;
    process.env.DSH_HOME = "/tmp/dsh-home";
    try {
      const options = resolveOptions({});
      assert.equal(options.outputDir, path.resolve("/tmp/dsh-home/agentreceipt"));
      assert.equal(options.runTests, false);
      assert.equal(options.testCommand, null);
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
    }
    assert.equal(resolveOptions({ outputDir: "~/receipts" }).outputDir, path.join(os.homedir(), "receipts"));
  });

  it("slices the turn, extracts the task, and aggregates usage and tool calls", () => {
    const { session, endEvent } = sampleTurn("/tmp/repo");
    const events = turnEventSlice(session.events, endEvent);
    assert.equal(events.length, 8);
    assert.equal(extractTask(events), "change a to 2 and run the tests");

    const observations = new Map([["call-1", { name: "bash", command: "npm test", isError: false }]]);
    const summary = buildSessionSummary({ sessionId: session.id, events, observations, endEvent });
    assert.equal(summary.source, "dsh");
    assert.equal(summary.sessionId, "session-test-1");
    assert.equal(summary.model, "deepseek-v4.1-flash");
    assert.equal(summary.inputTokens, 1500);
    assert.equal(summary.outputTokens, 300);
    assert.equal(summary.reasoningTokens, 40);
    assert.equal(summary.totalTokens, 1800);
    assert.equal(summary.toolCalls, 1);
    assert.deepEqual(summary.commands, ["npm test"]);
    assert.equal(summary.durationMs, 6000);
  });
});

describe("apply", () => {
  it("writes a receipt for each turn end", async () => {
    const cwd = await createRepo();
    const outputDir = await mkdtemp(path.join(os.tmpdir(), "dsh-agentreceipt-out-"));
    dirs.push(outputDir);
    const { ctx, handlers, logs } = fakeContext();
    apply(ctx, { outputDir });

    const { session, endEvent } = sampleTurn(cwd);
    handlers.get("tools/result")(
      { callId: "call-1", name: "bash", arguments: { command: "npm test" }, agent: { session: { id: session.id } } },
      { isError: false },
    );
    handlers.get("session/event")(session, endEvent);
    await handlers.get("session/flush")(session);

    const latest = JSON.parse(await readFile(path.join(outputDir, "latest.json"), "utf8"));
    assert.equal(latest.schemaVersion, 1);
    assert.equal(latest.task, "change a to 2 and run the tests");
    assert.equal(latest.summary.files, 1);
    assert.equal(latest.changes[0].path, "src/app.js");
    assert.equal(latest.testEvidence.status, "skipped");
    assert.equal(latest.session.source, "dsh");
    assert.equal(latest.session.model, "deepseek-v4.1-flash");
    assert.equal(latest.session.inputTokens, 1500);
    assert.equal(latest.session.outputTokens, 300);
    assert.equal(latest.session.toolCalls, 1);
    assert.deepEqual(latest.session.commands, ["npm test"]);

    const markdown = await readFile(path.join(outputDir, "latest.md"), "utf8");
    assert.match(markdown, /# AgentReceipt/);
    assert.match(markdown, /## Session & cost/);
    assert.match(markdown, /deepseek-v4.1-flash/);

    const index = (await readFile(path.join(outputDir, "index.jsonl"), "utf8")).trim().split("\n");
    assert.equal(index.length, 1);
    const entry = JSON.parse(index[0]);
    assert.equal(entry.turn, 1);
    assert.equal(entry.files, 1);
    assert.ok(logs.info.some((line) => line.includes("agentreceipt:")));
  });

  it("runs the configured test command when runTests is enabled", async () => {
    const cwd = await createRepo();
    const outputDir = await mkdtemp(path.join(os.tmpdir(), "dsh-agentreceipt-out-"));
    dirs.push(outputDir);
    const { ctx, handlers } = fakeContext();
    apply(ctx, { outputDir, runTests: true });
    const { session, endEvent } = sampleTurn(cwd, "session-test-2");
    handlers.get("session/event")(session, endEvent);
    await handlers.get("session/flush")(session);
    const latest = JSON.parse(await readFile(path.join(outputDir, "latest.json"), "utf8"));
    assert.equal(latest.testEvidence.status, "passed");
    assert.equal(latest.testEvidence.command, "npm test");
    assert.equal(latest.conclusion, "NEEDS REVIEW");
  });

  it("warns instead of crashing outside a git repository", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "dsh-agentreceipt-nogit-"));
    const outputDir = await mkdtemp(path.join(os.tmpdir(), "dsh-agentreceipt-out-"));
    dirs.push(cwd, outputDir);
    const { ctx, handlers, logs } = fakeContext();
    apply(ctx, { outputDir });
    const { session, endEvent } = sampleTurn(cwd, "session-test-3");
    handlers.get("session/event")(session, endEvent);
    await handlers.get("session/flush")(session);
    assert.ok(logs.warn.some((line) => line.includes("agentreceipt: receipt failed")));
  });
});
