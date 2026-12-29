import Anthropic from "@anthropic-ai/sdk";
import { reuseKey, readSaved, save } from "./reuse.js";

/**
 * Thin wrapper around the Anthropic SDK that gives every stage the same behavior:
 *   - streaming so long research turns never hit an HTTP timeout
 *   - automatic pause_turn continuation for server-side web tools
 *   - server-side refusal fallbacks (beta) with a retry-without if the org lacks the beta
 *   - refusal and max_tokens surfaced as errors instead of silently empty output
 *   - usage accounting with a dollar estimate, failed attempts included
 *   - finished answers saved and reused, so a rerun never pays for them again (see reuse.js)
 */

const PRICE_PER_M = {
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
};
const SEARCH_PRICE_PER_1000 = 10;

export class TimeoutError extends Error {}

/** The model ran out of output tokens. The cap covers thinking as well as the visible answer. */
export class MaxTokensError extends Error {
  constructor(label, maxTokens) {
    super(`[${label}] hit max_tokens=${maxTokens}`);
    this.maxTokens = maxTokens;
  }
}

/** Output cap for this attempt: half again as much room if the last attempt ran out, else the base. */
export const capAfter = (base, lastErr) => (lastErr instanceof MaxTokensError ? Math.round(lastErr.maxTokens * 1.5) : base);

/**
 * Remove unpaired UTF-16 surrogates. A caption cut in the middle of an emoji leaves a lone
 * half, and the API rejects the whole request body as invalid JSON ("no low surrogate").
 */
export const stripLoneSurrogates = (s) =>
  String(s ?? "")
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, "")
    .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");

const cleanContent = (content) =>
  typeof content === "string"
    ? stripLoneSurrogates(content)
    : Array.isArray(content)
      ? content.map((b) => (b && b.type === "text" && typeof b.text === "string" ? { ...b, text: stripLoneSurrogates(b.text) } : b))
      : content;

let client;
export function getClient() {
  if (!client) client = new Anthropic({ timeout: 25 * 60 * 1000, maxRetries: 3 });
  return client;
}

export function emptyUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, searches: 0, fetches: 0, requests: 0 };
}

function addUsage(total, u, content = []) {
  if (!u) return;
  total.requests += 1;
  total.input += u.input_tokens ?? 0;
  total.output += u.output_tokens ?? 0;
  total.cacheRead += u.cache_read_input_tokens ?? 0;
  total.cacheWrite += u.cache_creation_input_tokens ?? 0;
  const fromUsage = u.server_tool_use ?? {};
  const fromBlocks = content.filter((b) => b.type === "server_tool_use");
  total.searches += Math.max(fromUsage.web_search_requests ?? 0, fromBlocks.filter((b) => b.name === "web_search").length);
  total.fetches += Math.max(fromUsage.web_fetch_requests ?? 0, fromBlocks.filter((b) => b.name === "web_fetch").length);
}

export function mergeUsage(...usages) {
  const out = emptyUsage();
  for (const u of usages) for (const k of Object.keys(out)) out[k] += u?.[k] ?? 0;
  return out;
}

export function estimateCost(usage, model = "claude-opus-5-6") {
  const p = PRICE_PER_M[model] ?? PRICE_PER_M["claude-opus-5"]; // unknown model: assume the dearer price
  const tokens =
    (usage.input * p.input + usage.output * p.output + usage.cacheRead * p.cacheRead + usage.cacheWrite * p.cacheWrite) / 1e6;
  return tokens + (usage.searches * SEARCH_PRICE_PER_1000) / 1000;
}

/**
 * Everything this process has been billed for, by stage. Kept here rather than returned by
 * each call because a call that fails (a lane that times out, a cap that is hit) still costs
 * money and has nothing to return.
 */
const spend = new Map();

function recordSpend(label, model, u, content) {
  const delta = emptyUsage();
  addUsage(delta, u, content);
  const e = spend.get(label) ?? { usage: emptyUsage(), costUsd: 0 };
  spend.set(label, { usage: mergeUsage(e.usage, delta), costUsd: e.costUsd + estimateCost(delta, model) });
  return delta;
}

export function spendReport() {
  const stages = [...spend.entries()];
  return {
    usage: mergeUsage(...stages.map(([, e]) => e.usage)),
    costUsd: Number(stages.reduce((sum, [, e]) => sum + e.costUsd, 0).toFixed(2)),
    byStage: Object.fromEntries(stages.map(([label, e]) => [label, { ...e.usage, costUsd: Number(e.costUsd.toFixed(2)) }])),
  };
}

/**
 * Tells the model its tool budget and how to spend it. Every round trip re-reads the whole
 * conversation, so ten lookups in two steps cost a fraction of ten lookups in ten. Lanes that
 * were not told their limit kept calling the tools long after they had been cut off.
 */
export const toolBudgetNote = ({ searches, fetches }) =>
  [
    "# TOOL BUDGET",
    `You have ${searches} searches and ${fetches} fetches in total, and failed calls count. Spend them on different things: never repeat a query or a URL.`,
    "Work in batches. Plan several independent lookups, run them together (up to six at a time, each with its own error handling so one failure does not lose the rest), then decide the next batch from what came back. Do not make one lookup per step.",
    "Print only what you need from each page or result: titles, dates, times, venues, prices, sold-out status and URLs. Do not print whole pages.",
    "When the budget is used up, or a tool says its limit is exceeded, the tools are finished for good: do not retry or wait. Write your answer from what you have.",
  ].join("\n");

export function webTools({ searches, fetches }) {
  return [
    {
      type: "web_search_20260209",
      name: "web_search",
      max_uses: searches,
      user_location: { type: "approximate", city: "New York", region: "New York", country: "US", timezone: "America/New_York" },
    },
    { type: "web_fetch_20260209", name: "web_fetch", max_uses: fetches, max_content_tokens: 20000 },
  ];
}

/**
 * Run one Claude task to completion. Returns { text, usage, servedBy, continuations, reused }.
 * With an outputSchema the text is guaranteed to parse, and a finished answer is saved: asking
 * exactly the same thing again returns it for free (reused: true, zero usage).
 */
export async function runClaude({
  model,
  system,
  messages,
  tools = [],
  outputSchema = null,
  maxTokens = 32000,
  effort = "high",
  label = "claude",
  maxContinuations = 8,
  timeoutMs = 30 * 60 * 1000,
  log = console,
}) {
  const key = reuseKey({ model, system, messages, tools, outputSchema, effort });
  const saved = outputSchema ? readSaved(label, key) : null;
  if (saved) {
    log.info(`[${label}] already done earlier today; reusing that answer at no cost`);
    return { ...saved, usage: emptyUsage(), reused: true };
  }

  const c = getClient();
  const convo = messages.map((m) => (m.role === "user" ? { ...m, content: cleanContent(m.content) } : m));
  // A tool loop re-reads its opening message on every step, so cache that too, not just the system prompt.
  if (tools.length && typeof convo[0]?.content === "string") {
    convo[0] = { ...convo[0], content: [{ type: "text", text: convo[0].content, cache_control: { type: "ephemeral" } }] };
  }
  let container = null;
  let usage = emptyUsage();
  const deadline = Date.now() + timeoutMs;
  let useFallbacks = true;
  let servedBy = model;
  let continuations = 0;

  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new TimeoutError(`[${label}] exceeded its ${Math.round(timeoutMs / 60000)} minute budget`);
    const params = {
      model,
      max_tokens: maxTokens,
      system: [{ type: "text", text: stripLoneSurrogates(system), cache_control: { type: "ephemeral" } }],
      messages: convo,
      output_config: {
        effort,
        ...(outputSchema ? { format: { type: "json_schema", schema: outputSchema } } : {}),
      },
    };
    if (tools.length) params.tools = tools;
    if (container) params.container = container;
    if (useFallbacks) {
      params.betas = ["server-side-fallback-2026-07-01"];
      params.fallbacks = "default";
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);
    let msg;
    let stream;
    try {
      stream = c.beta.messages.stream(params, { signal: controller.signal });
      msg = await stream.finalMessage();
    } catch (err) {
      // An interrupted stream is still billed; count what it had reported so far.
      const partial = stream?.currentMessage;
      if (partial?.usage) recordSpend(label, partial.model || model, partial.usage, partial.content);
      if (controller.signal.aborted) throw new TimeoutError(`[${label}] exceeded its ${Math.round(timeoutMs / 60000)} minute budget mid-request`);
      if (useFallbacks && err instanceof Anthropic.BadRequestError && /fallback|beta/i.test(err.message ?? "")) {
        log.warn(`[${label}] API rejected server-side fallbacks; retrying without them`);
        useFallbacks = false;
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }

    usage = mergeUsage(usage, recordSpend(label, msg.model || model, msg.usage, msg.content));
    servedBy = msg.model || servedBy;
    for (const b of msg.content) {
      if (b.type === "fallback") log.warn(`[${label}] ${b.from?.model} declined; ${b.to?.model} continued`);
    }

    if (msg.stop_reason === "pause_turn") {
      continuations += 1;
      if (continuations > maxContinuations) throw new Error(`[${label}] exceeded ${maxContinuations} pause_turn continuations`);
      log.info(`[${label}] pause_turn, resuming (${continuations}/${maxContinuations})`);
      convo.push({ role: "assistant", content: msg.content });
      container = msg.container?.id ?? container;
      continue;
    }
    if (msg.stop_reason === "refusal") {
      throw new Error(`[${label}] request refused (${msg.stop_details?.category ?? "no category"})`);
    }
    if (msg.stop_reason === "max_tokens") {
      throw new MaxTokensError(label, maxTokens);
    }

    const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    if (outputSchema) {
      if (msg.stop_reason === "schema_enforcement_failed") throw new Error(`[${label}] output did not match the schema`);
      JSON.parse(text); // a broken answer must fail here, before it is saved
      save(label, key, { text, servedBy, continuations }, { log });
    }
    return { text, usage, servedBy, continuations, reused: false };
  }
}

export function parseJSON(text, label = "json") {
  const attempts = [text, text.match(/```(?:json)?\s*([\s\S]*?)```/)?.[1], text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)];
  for (const t of attempts) {
    if (!t) continue;
    try {
      return JSON.parse(t);
    } catch {
      /* try the next shape */
    }
  }
  throw new Error(`[${label}] could not parse JSON from model output (${text.length} chars)`);
}

/**
 * Retry transient failures (network, 429, 5xx). Never retries 400/401/403.
 * fn receives the attempt number and the previous error, so a retry can adapt (see capAfter).
 */
export async function withRetry(fn, { attempts = 2, label = "task", log = console, delayMs = 8000 } = {}) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn(i, lastErr);
    } catch (err) {
      lastErr = err;
      const permanent =
        err instanceof TimeoutError ||
        err instanceof Anthropic.BadRequestError ||
        err instanceof Anthropic.AuthenticationError ||
        err instanceof Anthropic.PermissionDeniedError;
      if (permanent || i === attempts) break;
      log.warn(`[${label}] attempt ${i} failed: ${err.message}; retrying in ${delayMs / 1000}s`);
      await new Promise((r) => setTimeout(r, delayMs * i));
    }
  }
  throw lastErr;
}
