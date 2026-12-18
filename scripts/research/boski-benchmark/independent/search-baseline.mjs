/**
 * Search baseline for the independent benchmark (protocol.json, amendment
 * a2-search-baseline): Claude Sonnet 5.5 and Claude Opus 5.5 with Anthropic's
 * server-side web search and web fetch through the Vercel AI Gateway's
 * Anthropic Messages API, on every BrowseComp and BrowseComp-ZH item, with the
 * prompt the agents got. Needs AI_GATEWAY_API_KEY in the environment or .env.local.
 *
 *   node search-baseline.mjs run [--items N]   runs not yet on disk; --items N: only the first N items (the cost check)
 *   node search-baseline.mjs log               RAW/runs-search.jsonl from the transcripts, with the cost so far
 *                                             (BASELINE_PROVIDER=anthropic, a7: RAW/search-a7/ and runs-search-a7.jsonl)
 *   then: node grade.mjs runs-search.jsonl --scope browsecomp,browsecomp-zh
 *
 * A turn paused by the server (stop_reason pause_turn) is sent back unchanged,
 * with the last container id, and resumed, as Anthropic's docs prescribe.
 * Streamed responses are rebuilt block by block (text, thinking and its
 * signature, citations, tool inputs, tool results) so a resumed turn replays
 * exactly what the API sent. Transcripts go to RAW/search/<model>--<bench>--<id>.json.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { RAW, apiCost, baselineProvider, baselineTag, bench, protocol } from "./grade.mjs";

const spec = protocol.amendments.find((a) => a.id === "a2-search-baseline");
const TAG = baselineTag();
const OUT = join(RAW, `search${TAG}`);
const LOG = `runs-search${TAG}.jsonl`;
const MAX_TOKENS = 32000;
const MAX_RESUMES = 10;

const items = readFileSync(join(RAW, "items.jsonl"), "utf8")
  .split("\n")
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l))
  .filter((x) => spec.benchmarks.includes(x.bench));
const fileOf = (m, x) => join(OUT, `${m.id}--${x.bench}--${x.id.replace("/", "-")}.json`);

function fail(message) {
  throw new Error(message);
}

const provider = baselineProvider();

/** Rebuilds a streamed Messages response, block by block, so it can be sent back unchanged. */
async function readStream(res) {
  const msg = { content: [], usage: {} };
  const json = new Map();
  const unknown = [];
  let cost = null;
  let buffer = "";
  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let cut;
    while ((cut = buffer.indexOf("\n\n")) !== -1) {
      const raw = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const data = raw
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (!data) continue;
      const ev = JSON.parse(data);
      if (ev.type === "error")
        throw Object.assign(new Error(`stream error: ${JSON.stringify(ev.error)}`), { retry: true });
      if (ev.type === "message_start") {
        const { content: _content, usage, ...rest } = ev.message;
        Object.assign(msg, rest);
        Object.assign(msg.usage, usage);
      }
      if (ev.type === "content_block_start") msg.content[ev.index] = structuredClone(ev.content_block);
      if (ev.type === "content_block_delta") {
        const block = msg.content[ev.index];
        const d = ev.delta;
        if (d.type === "text_delta") block.text = (block.text ?? "") + d.text;
        else if (d.type === "thinking_delta") block.thinking = (block.thinking ?? "") + d.thinking;
        else if (d.type === "signature_delta") block.signature = (block.signature ?? "") + d.signature;
        else if (d.type === "citations_delta") (block.citations ??= []).push(d.citation);
        else if (d.type === "input_json_delta")
          json.set(ev.index, (json.get(ev.index) ?? "") + d.partial_json);
        else unknown.push(d.type);
      }
      if (ev.type === "content_block_stop" && json.has(ev.index)) {
        const text = json.get(ev.index);
        if (text) msg.content[ev.index].input = JSON.parse(text);
        json.delete(ev.index);
      }
      if (ev.type === "message_delta") {
        Object.assign(msg, ev.delta);
        Object.assign(msg.usage, ev.usage);
        cost = ev.provider_metadata?.gateway?.cost ?? cost;
      }
    }
  }
  if (!msg.stop_reason) throw Object.assign(new Error("stream ended without a stop_reason"), { retry: true });
  return { msg, cost: cost === null ? null : Number(cost), unknown };
}

/* oxlint-disable no-await-in-loop -- requests of one turn, and retries, go one after another */
/** One request, retried on transport errors within the time left. */
async function request(body, deadline) {
  const attempts = [];
  for (let attempt = 0; ; attempt++) {
    const sentAt = new Date();
    try {
      const res = await fetch(`${provider.base}/v1/messages`, {
        method: "POST",
        headers: provider.headers(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(Math.max(1000, deadline - Date.now())),
      });
      if (!res.ok) {
        const text = await res.text();
        throw Object.assign(new Error(`HTTP ${res.status}: ${text.slice(0, 500)}`), {
          retry: res.status === 429 || res.status >= 500,
        });
      }
      const { msg, cost, unknown } = await readStream(res);
      return { sentAt: sentAt.toISOString(), endAt: new Date().toISOString(), attempts, msg, cost, unknown };
    } catch (error) {
      const timedOut = error.name === "TimeoutError" || Date.now() >= deadline;
      attempts.push({ at: sentAt.toISOString(), error: String(error.message ?? error), timedOut });
      if (timedOut) return { sentAt: sentAt.toISOString(), timedOut: true, attempts };
      if (!error.retry || attempt >= 3) throw Object.assign(error, { attempts });
      await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
    }
  }
}

/** One run: the first request and every resume of a paused turn, within the item's limit. */
async function runTurn(m, x) {
  const start = Date.now();
  const deadline = start + bench(x.bench).timeLimitMin * 60_000;
  const messages = [{ role: "user", content: x.prompt }];
  const responses = [];
  let container;
  for (let resume = 0; resume <= MAX_RESUMES; resume++) {
    const body = {
      model: provider.model(m),
      max_tokens: MAX_TOKENS,
      stream: true,
      tools: spec.tools,
      messages,
      ...(container ? { container } : {}),
    };
    const r = await request(body, deadline);
    responses.push(r);
    if (r.timedOut) break;
    if (r.unknown.length) fail(`unknown stream deltas: ${[...new Set(r.unknown)].join(", ")}`);
    container = r.msg.container?.id ?? container;
    if (r.msg.stop_reason !== "pause_turn") break;
    messages.push({ role: "assistant", content: r.msg.content });
  }
  return { startedAt: new Date(start).toISOString(), endedAt: new Date().toISOString(), responses };
}
/* oxlint-enable no-await-in-loop */

async function run(limit) {
  mkdirSync(OUT, { recursive: true });
  const chosen = limit ? items.slice(0, limit) : items;
  const jobs = chosen
    .flatMap((x) => spec.agents.map((m) => ({ m, x })))
    .filter((j) => !existsSync(fileOf(j.m, j.x)));
  console.log(`${jobs.length} runs to start`);
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const { m, x } = jobs[next++];
      try {
        // oxlint-disable-next-line no-await-in-loop -- each worker runs one turn at a time
        const turn = await runTurn(m, x);
        const t = {
          agent: m.id,
          gatewayModel: m.gateway,
          bench: x.bench,
          id: x.id,
          lang: x.lang,
          tools: spec.tools,
          ...turn,
        };
        writeFileSync(fileOf(m, x), `${JSON.stringify(t)}\n`);
        const s = summarize(t);
        console.log(
          `${m.id} ${x.bench}:${x.id} ${s.overLimit ? "TIMED OUT" : `${s.seconds}s ${s.stopReason}`} ${s.searches}s/${s.fetches}f $${s.costUsd}`,
        );
      } catch (error) {
        console.error(`${m.id} ${x.bench}:${x.id} failed: ${error.message}`);
        writeFileSync(
          fileOf(m, x).replace(/\.json$/, ".error.json"),
          `${JSON.stringify({ error: error.message, attempts: error.attempts }, null, 2)}\n`,
        );
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
}

/** The turn's text: adjacent text blocks (split by citations) joined, separate passages a blank line apart. */
function answerOf(responses) {
  const parts = [];
  let open = false;
  for (const r of responses)
    for (const b of r.msg?.content ?? []) {
      if (b.type === "text") {
        if (open) parts[parts.length - 1] += b.text;
        else parts.push(b.text);
        open = true;
      } else open = false;
    }
  const text = parts.join("\n\n").trim();
  return text || null;
}

function summarize(t) {
  const done = t.responses.filter((r) => r.msg);
  const last = t.responses.at(-1);
  const sum = (f) => done.reduce((s, r) => s + (f(r.msg.usage ?? {}) ?? 0), 0);
  const blocks = done.flatMap((r) => r.msg.content);
  const uses = Object.groupBy(
    blocks.filter((b) => b.type === "server_tool_use"),
    (b) => b.name,
  );
  const overLimit = Boolean(last.timedOut);
  return {
    seconds: Math.round((Date.parse(t.endedAt) - Date.parse(t.startedAt)) / 100) / 10,
    overLimit,
    stopReason: overLimit ? "time limit" : last.msg.stop_reason,
    answer: overLimit ? null : answerOf(done),
    requests: t.responses.length,
    resumes: done.filter((r) => r.msg.stop_reason === "pause_turn").length,
    searches: sum((u) => u.server_tool_use?.web_search_requests),
    fetches: sum((u) => u.server_tool_use?.web_fetch_requests),
    toolCalls: Object.fromEntries(Object.entries(uses).map(([k, v]) => [k, v.length])),
    inputTokens: sum((u) => u.input_tokens),
    cacheReadTokens: sum((u) => u.cache_read_input_tokens),
    cacheWriteTokens: sum((u) => u.cache_creation_input_tokens),
    outputTokens: sum((u) => u.output_tokens),
    // The gateway reports a cost per response; on the Anthropic API (a7) it is the list price of the usage.
    costUsd:
      Math.round(done.reduce((s, r) => s + (r.cost ?? apiCost(r.msg.model, r.msg.usage) ?? 0), 0) * 1e6) /
      1e6,
    costMissing: done.some((r) => r.cost === null && apiCost(r.msg.model, r.msg.usage) === null),
    servedModel: done.at(-1)?.msg.model ?? null,
    retries: t.responses.reduce((s, r) => s + (r.attempts?.length ?? 0), 0),
  };
}

function log() {
  const lines = [];
  for (const x of items)
    for (const m of spec.agents) {
      const file = fileOf(m, x);
      if (!existsSync(file)) continue;
      const t = JSON.parse(readFileSync(file, "utf8"));
      const { answer, overLimit, ...rest } = summarize(t);
      lines.push({
        agent: m.id,
        bench: x.bench,
        id: x.id,
        lang: x.lang,
        startedAt: t.startedAt,
        answer,
        userMessages: 0,
        ...(overLimit ? { overLimit: true } : {}),
        gatewayModel: m.gateway,
        ...rest,
      });
    }
  writeFileSync(join(RAW, LOG), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const cost = lines.reduce((s, l) => s + l.costUsd, 0);
  const perRun = lines.length ? cost / lines.length : 0;
  const total = items.length * spec.agents.length;
  console.log(`${lines.length} runs written to ${LOG}; cost $${cost.toFixed(2)}`);
  console.log(`mean $${perRun.toFixed(3)} per run; all ${total} runs: about $${(perRun * total).toFixed(2)}`);
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: { items: { type: "string" } } });
if (positionals[0] === "run") await run(values.items ? Number(values.items) : undefined);
else if (positionals[0] === "log") log();
else console.log("usage: node search-baseline.mjs run [--items N] | log");
