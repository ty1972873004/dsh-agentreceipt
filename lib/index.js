/**
 * dsh-agentreceipt — AgentReceipt plugin for DeepSeek Harness.
 *
 * Hooks DSH session events and tool results, builds a deterministic acceptance
 * receipt at the end of every turn (changes, scope, test evidence, tokens,
 * cost, tool calls), and writes it to the configured output directory.
 */
import { createHash } from "node:crypto";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import z from "@deepseek-ai/schemastery";
import { renderJson, renderMarkdown, runCheck } from "agentreceipt";

export const name = "agentreceipt";
export const inject = ["sessions", "tools"];

const MAX_COMMAND_CHARS = 200;
const MAX_COMMANDS = 20;
const MAX_TASK_CHARS = 500;
const SHELL_TOOL_NAMES = new Set([
  "bash",
  "shell",
  "sh",
  "exec",
  "terminal",
  "run_command",
  "run_shell",
  "bash_local",
  "bash-local",
]);

export const Config = z.object({
  outputDir: z
    .string()
    .description("Directory where receipt files are written. Defaults to $DSH_HOME/agentreceipt (~/.dsh/agentreceipt).")
    .default(""),
  runTests: z
    .boolean()
    .description("Run the repository test command while building each turn's receipt.")
    .default(false),
  testCommand: z
    .string()
    .description("Explicit test command used when runTests is true. Empty means auto-detect or repository config.")
    .default(""),
});

function expandHome(value) {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(homedir(), value.slice(2));
  return value;
}

function defaultOutputDir() {
  const configured = typeof process.env.DSH_HOME === "string" ? process.env.DSH_HOME.trim() : "";
  const dshHome = configured.length > 0 ? expandHome(configured) : path.join(homedir(), ".dsh");
  return path.join(path.resolve(dshHome), "agentreceipt");
}

export function resolveOptions(config = {}) {
  const rawDir = typeof config.outputDir === "string" ? config.outputDir.trim() : "";
  return {
    outputDir: rawDir.length > 0 ? path.resolve(expandHome(rawDir)) : defaultOutputDir(),
    runTests: config.runTests === true,
    testCommand: typeof config.testCommand === "string" && config.testCommand.trim().length > 0 ? config.testCommand.trim() : null,
  };
}

function safeError(error) {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : typeof error === "string" ? error : "unknown error";
  return raw.slice(0, 300);
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function extractCommand(args) {
  if (typeof args === "string") {
    try {
      return extractCommand(JSON.parse(args));
    } catch {
      return undefined;
    }
  }
  if (!isRecord(args)) return undefined;
  for (const key of ["command", "cmd", "script"]) {
    if (typeof args[key] === "string") return args[key];
  }
  return undefined;
}

function addCommand(commands, command) {
  if (typeof command !== "string") return;
  const trimmed = command.replace(/\s+/g, " ").trim().slice(0, MAX_COMMAND_CHARS);
  if (trimmed === "" || commands.includes(trimmed) || commands.length >= MAX_COMMANDS) return;
  commands.push(trimmed);
}

/** Slice the events belonging to the turn closed by `endEvent`. */
export function turnEventSlice(events, endEvent) {
  let endIndex = events.length - 1;
  while (endIndex >= 0 && (events[endIndex]?.seq ?? Number.POSITIVE_INFINITY) > endEvent.seq) endIndex -= 1;
  let startIndex = endIndex;
  while (startIndex >= 0) {
    const candidate = events[startIndex];
    if (candidate?.type === "turn/start" && candidate.data?.turn === endEvent.data?.turn) break;
    startIndex -= 1;
  }
  if (endIndex < 0 || startIndex < 0) return [endEvent];
  return events.slice(startIndex, endIndex + 1);
}

function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("\n");
}

/** Task text for the turn: the last user message in the turn, trimmed. */
export function extractTask(events) {
  let task = "";
  for (const event of events) {
    if (event?.type !== "user/message") continue;
    const data = event.data ?? {};
    if (isRecord(data.source) && typeof data.source.kind === "string" && data.source.kind !== "user") continue;
    const text = messageText(data.content).trim();
    if (text.length > 0) task = text;
  }
  if (task === "") return null;
  return task.length > MAX_TASK_CHARS ? `${task.slice(0, MAX_TASK_CHARS)}…` : task;
}

/**
 * Build the SessionSummary consumed by agentreceipt from one DSH turn.
 * `observations` maps callId -> { name, command, isError } captured from tools/result.
 */
export function buildSessionSummary({ sessionId, events, observations = new Map(), endEvent }) {
  const models = new Map();
  const bumpModel = (model) => {
    if (typeof model !== "string" || model.trim() === "") return;
    const key = model.trim();
    models.set(key, (models.get(key) ?? 0) + 1);
  };

  const usageByStep = new Map();
  const callIds = new Set();
  const commands = [];
  let firstTime;
  let lastTime;

  const touch = (time) => {
    if (typeof time !== "number" || !Number.isFinite(time)) return;
    if (firstTime === undefined || time < firstTime) firstTime = time;
    if (lastTime === undefined || time > lastTime) lastTime = time;
  };

  for (const event of events) {
    touch(event?.time);
    const data = event?.data ?? {};
    if (event?.type === "request/header") {
      bumpModel(data.header?.config?.model);
    } else if (event?.type === "assistant/message") {
      const key = `${String(data.turn)}:${String(data.step)}`;
      if (isRecord(data.usage)) usageByStep.set(key, data.usage);
      bumpModel(data.message?.source?.model);
      const content = data.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!isRecord(block)) continue;
          if (block.type === "tool_use" || block.type === "tool-call" || block.type === "tool_call") {
            const name = typeof block.name === "string" ? block.name.toLowerCase() : "";
            if (SHELL_TOOL_NAMES.has(name)) addCommand(commands, extractCommand(block.input ?? block.arguments));
          }
        }
      }
    } else if (event?.type === "assistant/chunk") {
      if (data.chunk?.type === "usage") {
        const key = `${String(data.turn)}:${String(data.step)}`;
        usageByStep.set(key, data.chunk.usage);
      }
    } else if (event?.type === "tool/call") {
      const callId = String(data.callId ?? "");
      if (callId !== "") callIds.add(callId);
      const toolName = typeof data.name === "string" ? data.name.toLowerCase() : "";
      if (SHELL_TOOL_NAMES.has(toolName)) addCommand(commands, extractCommand(data.arguments ?? data.args));
    }
  }

  touch(endEvent?.time);

  let toolCalls = callIds.size;
  for (const [callId, observation] of observations) {
    if (!callIds.has(callId)) toolCalls += 1;
    if (observation?.command) addCommand(commands, observation.command);
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  for (const usage of usageByStep.values()) {
    inputTokens += num(usage.inputTokens ?? usage.input_tokens);
    outputTokens += num(usage.outputTokens ?? usage.output_tokens);
    cacheReadTokens += num(usage.cacheReadTokens ?? usage.cacheReadInputTokens ?? usage.cache_read_input_tokens);
    cacheWriteTokens += num(usage.cacheWriteTokens ?? usage.cacheCreationInputTokens ?? usage.cache_creation_input_tokens);
    reasoningTokens += num(usage.reasoningTokens ?? usage.reasoning_tokens);
  }

  const model = [...models.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;

  return {
    source: "dsh",
    sessionId: String(sessionId),
    ...(model ? { model } : {}),
    inputTokens,
    outputTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
    totalTokens,
    ...(toolCalls > 0 ? { toolCalls } : {}),
    ...(commands.length > 0 ? { commands } : {}),
    ...(firstTime !== undefined && lastTime !== undefined
      ? {
          durationMs: Math.max(0, lastTime - firstTime),
          startedAt: new Date(firstTime).toISOString(),
          endedAt: new Date(lastTime).toISOString(),
        }
      : {}),
  };
}

function sessionRef(sessionId) {
  return createHash("sha256").update(String(sessionId)).digest("hex").slice(0, 10);
}

export async function writeReceiptFiles(receipt, { outputDir, sessionId, turn }) {
  await mkdir(outputDir, { recursive: true });
  const stamp = receipt.generatedAt.replace(/[:.]/g, "-");
  const base = `${stamp}-${sessionRef(sessionId)}-turn-${turn}`;
  const json = `${renderJson(receipt)}\n`;
  const markdown = renderMarkdown(receipt);
  await writeFile(path.join(outputDir, `${base}.json`), json);
  await writeFile(path.join(outputDir, `${base}.md`), markdown);
  await writeFile(path.join(outputDir, "latest.json"), json);
  await writeFile(path.join(outputDir, "latest.md"), markdown);
  await appendFile(
    path.join(outputDir, "index.jsonl"),
    `${JSON.stringify({
      generatedAt: receipt.generatedAt,
      sessionRef: sessionRef(sessionId),
      turn,
      conclusion: receipt.conclusion,
      files: receipt.summary.files,
      testStatus: receipt.testEvidence.status,
      costUsd: receipt.session?.estimatedCostUsd ?? null,
      receipt: `${base}.json`,
    })}\n`,
  );
  return base;
}

export function apply(ctx, config = {}) {
  const options = resolveOptions(config);
  const observations = new Map();
  const tails = new Map();
  const pending = new Set();

  ctx.effect(() => async () => {
    await Promise.all([...pending]);
  }, "dsh-agentreceipt: drain pending writes");

  ctx.on("tools/result", (exec, result) => {
    try {
      const sessionId = exec?.agent?.session?.id;
      if (sessionId === undefined) return;
      const key = String(sessionId);
      const map = observations.get(key) ?? new Map();
      map.set(String(exec.callId), {
        name: String(exec.name ?? ""),
        command: extractCommand(exec.arguments),
        isError: Boolean(result?.isError),
      });
      observations.set(key, map);
    } catch (error) {
      ctx.logger?.warn?.(`agentreceipt: tools/result observation failed: ${safeError(error)}`);
    }
  });

  ctx.on("session/event", (session, event) => {
    try {
      if (event?.type !== "turn/end") return;
      const sessionId = String(session.id);
      const events = turnEventSlice(session.events ?? [], event);
      const observed = new Map(observations.get(sessionId) ?? []);
      observations.delete(sessionId);
      const summary = buildSessionSummary({ sessionId, events, observations: observed, endEvent: event });
      const task = extractTask(events);
      const cwd = session.header?.cwd ?? session.header?.workspace ?? process.cwd();
      const turn = event.data?.turn ?? 0;
      const previous = tails.get(sessionId) ?? Promise.resolve();
      const job = previous
        .then(async () => {
          const io = { stdout: () => {}, stderr: () => {} };
          const { receipt } = await runCheck(
            {
              cwd,
              task: task ?? undefined,
              noTests: !options.runTests,
              testCmd: options.testCommand ?? undefined,
              session: summary,
            },
            io,
          );
          const base = await writeReceiptFiles(receipt, { outputDir: options.outputDir, sessionId, turn });
          const cost = receipt.session?.estimatedCostUsd !== undefined ? ` · $${receipt.session.estimatedCostUsd.toFixed(4)}` : "";
          ctx.logger?.info?.(
            `agentreceipt: ${receipt.conclusion} · ${receipt.summary.files} files · turn ${turn}${cost} · ${path.join(options.outputDir, `${base}.md`)}`,
          );
        })
        .catch((error) => {
          ctx.logger?.warn?.(`agentreceipt: receipt failed for session ${sessionRef(sessionId)}: ${safeError(error)}`);
        });
      tails.set(sessionId, job);
      pending.add(job);
      void job.finally(() => {
        pending.delete(job);
        if (tails.get(sessionId) === job) tails.delete(sessionId);
      });
    } catch (error) {
      ctx.logger?.warn?.(`agentreceipt: session/event failed: ${safeError(error)}`);
    }
  });

  ctx.on("session/flush", (session) => tails.get(String(session.id)));
  ctx.on("session/disposed", (session) => {
    observations.delete(String(session.id));
  });
}
