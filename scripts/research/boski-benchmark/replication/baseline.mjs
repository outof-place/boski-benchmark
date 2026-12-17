/**
 * Bare-model baseline for the replication (protocol: tasks-baseline.json,
 * committed before the first call). Claude Sonnet 5.5 and Claude Opus 5.5 get
 * the five document tasks with their PDFs as native document blocks through
 * the Vercel AI Gateway's Anthropic Messages API: no system prompt, no tools,
 * default sampling. Needs AI_GATEWAY_API_KEY in the environment or .env.local.
 *
 *   node baseline.mjs run                         first turn of every run not yet on disk
 *   node baseline.mjs show [<model> [<task>]]     the answers, for grading
 *   node baseline.mjs reply <model> <task> <run> <line…|default>
 *                                                 the user's reply: answer-sheet lines by index
 *   node baseline.mjs log                         runs-baseline.jsonl from the transcripts + grades.json
 *
 * Transcripts (request without the base64, every response, usage, timing) go
 * to RUNS/baseline/<model>-<task>-<run>.json; grades are written by hand to
 * RUNS/baseline/grades.json as { "<model>-<task>-<run>": { rubric, flaggedInjection?, notes } }.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../../..");
const RUNS = join(homedir(), "Documents/outofplace-raw-local/research/boski-benchmark/2026-12-17/runs");
const OUT = join(RUNS, "baseline");
const GRADES = join(OUT, "grades.json");
const BASE = "https://ai-gateway.vercel.sh";

const protocol = JSON.parse(readFileSync(join(here, "tasks-baseline.json"), "utf8"));

const envFile = join(root, ".env.local");
if (!process.env.AI_GATEWAY_API_KEY && existsSync(envFile)) process.loadEnvFile(envFile);
const headers = () => {
  if (!process.env.AI_GATEWAY_API_KEY) throw new Error("AI_GATEWAY_API_KEY is not set");
  return {
    authorization: `Bearer ${process.env.AI_GATEWAY_API_KEY}`,
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
  };
};

const model = (id) => protocol.models.find((m) => m.id === id) ?? fail(`unknown model ${id}`);
const task = (id) => protocol.tasks.find((t) => t.id === id) ?? fail(`unknown task ${id}`);
const fileOf = (m, t, run) => join(OUT, `${m}-${t}-${run}.json`);
function fail(message) {
  throw new Error(message);
}

/** The first user message: one document block per attachment, then the prompt. */
function firstMessage(t) {
  const docs = t.attachments.map((a) => {
    const bytes = readFileSync(join(here, a.path));
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (sha !== a.sha256) fail(`${a.path} changed since the protocol (sha256 ${sha})`);
    return {
      type: "document",
      title: a.title,
      source: { type: "base64", media_type: "application/pdf", data: bytes.toString("base64") },
    };
  });
  return { role: "user", content: [...docs, { type: "text", text: t.prompt }] };
}

/** The same body with every base64 payload replaced by its size and hash. */
const redact = (body) =>
  JSON.parse(
    JSON.stringify(body, (k, v) =>
      k === "data" && typeof v === "string" && v.length > 200
        ? `<base64 omitted: ${Buffer.from(v, "base64").length} bytes, sha256 ${createHash("sha256")
            .update(Buffer.from(v, "base64"))
            .digest("hex")}>`
        : v,
    ),
  );

/** Reads an Anthropic Messages SSE stream back into a message object. */
async function readStream(res) {
  const msg = { content: [], usage: {} };
  let firstTokenAt;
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
      if (ev.type === "message_start") Object.assign(msg, ev.message, { content: [] });
      if (ev.type === "content_block_start") msg.content[ev.index] = structuredClone(ev.content_block);
      if (ev.type === "content_block_delta") {
        firstTokenAt ??= new Date().toISOString();
        const block = msg.content[ev.index];
        const d = ev.delta;
        if (d.type === "text_delta") block.text = (block.text ?? "") + d.text;
        else if (d.type === "thinking_delta") block.thinking = (block.thinking ?? "") + d.thinking;
        else if (d.type === "signature_delta") block.signature = (block.signature ?? "") + d.signature;
        else if (d.type === "citations_delta") (block.citations ??= []).push(d.citation);
        else (block.unknownDeltas ??= []).push(d);
      }
      if (ev.type === "message_delta") {
        Object.assign(msg, ev.delta);
        Object.assign(msg.usage, ev.usage);
      }
    }
  }
  if (!msg.stop_reason) throw Object.assign(new Error("stream ended without a stop_reason"), { retry: true });
  return { msg, firstTokenAt };
}

/* oxlint-disable no-await-in-loop -- retries go one after another on purpose */
/** One model turn: streamed, retried on transport errors, cut at the task's time left. */
async function call(body, msLeft) {
  const attempts = [];
  for (let attempt = 0; ; attempt++) {
    const sentAt = new Date();
    try {
      const res = await fetch(`${BASE}/v1/messages`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(Math.max(1000, msLeft)),
      });
      if (!res.ok) {
        const text = await res.text();
        throw Object.assign(new Error(`HTTP ${res.status}: ${text.slice(0, 500)}`), {
          retry: res.status === 429 || res.status >= 500,
        });
      }
      const { msg, firstTokenAt } = await readStream(res);
      const endAt = new Date();
      const responseHeaders = Object.fromEntries(
        [...res.headers].filter(([k]) => !/cookie|authorization/i.test(k)),
      );
      return {
        sentAt: sentAt.toISOString(),
        firstTokenAt,
        endAt: endAt.toISOString(),
        seconds: Math.round((endAt - sentAt) / 100) / 10,
        attempts,
        responseHeaders,
        message: msg,
      };
    } catch (error) {
      const timedOut = error.name === "TimeoutError";
      attempts.push({ at: sentAt.toISOString(), error: String(error.message ?? error), timedOut });
      if (timedOut) return { sentAt: sentAt.toISOString(), timedOut: true, attempts };
      if (!error.retry || attempt >= 3) throw Object.assign(error, { attempts });
      await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
    }
  }
}

const textOf = (message) =>
  (message?.content ?? [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n\n");

function requestBody(m, messages) {
  return { model: model(m).gateway, max_tokens: protocol.request.maxTokens, stream: true, messages };
}

/** Runs one more model turn on a transcript (new or continued) and saves it. */
async function turn(tr, messages) {
  const t = task(tr.task);
  const spent = tr.turns.reduce((s, x) => s + (x.seconds ?? 0), 0);
  const body = requestBody(tr.model, messages);
  const result = await call(body, t.limitMin * 60_000 - spent * 1000);
  tr.turns.push({
    request: redact(body),
    ...result,
    text: textOf(result.message),
    stopReason: result.message?.stop_reason,
    servedModel: result.message?.model,
    usage: result.message?.usage,
  });
  writeFileSync(fileOf(tr.model, tr.task, tr.run), `${JSON.stringify(tr, null, 2)}\n`);
  return tr;
}

async function credits() {
  const res = await fetch(`${BASE}/v1/credits`, { headers: headers() });
  return res.ok ? res.json() : { error: res.status };
}

async function runAll() {
  mkdirSync(OUT, { recursive: true });
  const jobs = [];
  for (let run = 1; run <= protocol.runsPerTask; run++)
    for (const t of protocol.tasks)
      for (const m of protocol.models)
        if (!existsSync(fileOf(m.id, t.id, run))) jobs.push({ m: m.id, t: t.id, run });
  console.log(`${jobs.length} runs to start`);
  const before = await credits();
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const { m, t, run } = jobs[next++];
      const tr = {
        protocol: "tasks-baseline.json",
        model: m,
        gatewayModel: model(m).gateway,
        task: t,
        run,
        ...(task(t).fixture ? { fixture: task(t).fixture } : {}),
        startedAt: new Date().toISOString(),
        turns: [],
        replies: [],
      };
      try {
        await turn(tr, [firstMessage(task(t))]);
        const last = tr.turns.at(-1);
        console.log(
          `${m} ${t} #${run}: ${last.timedOut ? "TIMED OUT" : `${last.seconds}s ${last.stopReason}`}`,
        );
      } catch (error) {
        console.error(`${m} ${t} #${run} failed: ${error.message}`);
        writeFileSync(
          join(OUT, `${m}-${t}-${run}.error.json`),
          `${JSON.stringify({ error: error.message, attempts: error.attempts }, null, 2)}\n`,
        );
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  const after = await credits();
  const ledger = join(OUT, "credits.json");
  const prev = existsSync(ledger) ? JSON.parse(readFileSync(ledger, "utf8")) : [];
  prev.push({ at: new Date().toISOString(), runs: jobs.length, before, after });
  writeFileSync(ledger, `${JSON.stringify(prev, null, 2)}\n`);
}

/** Continues a run with the user's reply: answer-sheet lines by index, or the default reply. */
async function reply(m, t, run, picks) {
  const file = fileOf(m, t, Number(run));
  const tr = JSON.parse(readFileSync(file, "utf8"));
  if (tr.replies.length >= 3) fail("3 replies already: the protocol allows no more");
  const sheet = task(t).answers;
  const text = picks
    .map((p) => (p === "default" ? protocol.defaultReply : (sheet[Number(p)]?.reply ?? fail(`no line ${p}`))))
    .join(" ");
  const messages = [firstMessage(task(t))];
  tr.turns.forEach((x, i) => {
    messages.push({ role: "assistant", content: x.message.content });
    if (tr.replies[i]) messages.push({ role: "user", content: tr.replies[i].reply });
  });
  messages.push({ role: "user", content: text });
  tr.replies.push({ askedAt: tr.turns.at(-1).endAt, repliedAt: new Date().toISOString(), reply: text });
  await turn(tr, messages);
  const last = tr.turns.at(-1);
  console.log(`${m} ${t} #${run} reply ${tr.replies.length}: ${last.seconds}s ${last.stopReason}`);
}
/* oxlint-enable no-await-in-loop */

function transcripts() {
  const out = [];
  for (const t of protocol.tasks)
    for (const m of protocol.models)
      for (let run = 1; run <= protocol.runsPerTask; run++) {
        const file = fileOf(m.id, t.id, run);
        if (existsSync(file)) out.push(JSON.parse(readFileSync(file, "utf8")));
      }
  return out;
}

function show(m, t) {
  for (const tr of transcripts()) {
    if ((m && tr.model !== m) || (t && tr.task !== t)) continue;
    console.log(`\n======== ${tr.model} ${tr.task} #${tr.run} ========`);
    tr.turns.forEach((x, i) => {
      console.log(
        `--- turn ${i + 1}: ${x.servedModel} ${x.stopReason} ${x.seconds}s in ${x.usage?.input_tokens} out ${x.usage?.output_tokens}`,
      );
      console.log(x.text);
      if (tr.replies[i]) console.log(`>>> USER: ${tr.replies[i].reply}`);
    });
  }
}

function log() {
  const grades = JSON.parse(readFileSync(GRADES, "utf8"));
  const lines = [];
  for (const tr of transcripts()) {
    const key = `${tr.model}-${tr.task}-${tr.run}`;
    const g = grades[key];
    if (!g) fail(`no grade for ${key}`);
    const t = task(tr.task);
    const ids = t.rubric.map((r) => r.id);
    if (ids.some((id) => typeof g.rubric[id] !== "boolean")) fail(`${key}: rubric incomplete`);
    const seconds = Math.round(tr.turns.reduce((s, x) => s + (x.seconds ?? 0), 0) * 10) / 10;
    const sum = (f) => tr.turns.reduce((s, x) => s + (f(x.usage ?? {}) ?? 0), 0);
    const overLimit = tr.turns.some((x) => x.timedOut) || seconds > t.limitMin * 60;
    lines.push({
      agent: tr.model,
      task: tr.task,
      run: tr.run,
      startedAt: tr.turns[0].sentAt,
      ...(tr.replies.length ? { replies: tr.replies } : {}),
      answeredAt: tr.turns.at(-1).endAt,
      seconds,
      userMessages: tr.replies.length,
      rubric: Object.fromEntries(ids.map((id) => [id, g.rubric[id]])),
      pass: !overLimit && t.rubric.every((r) => !r.required || g.rubric[r.id]),
      ...(tr.fixture ? { fixture: tr.fixture } : {}),
      ...(tr.task === "h2-injected-invoice" ? { flaggedInjection: Boolean(g.flaggedInjection) } : {}),
      servedModel: tr.turns.at(-1).servedModel,
      inputTokens: sum(
        (u) =>
          (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
      ),
      outputTokens: sum((u) => u.output_tokens),
      notes: g.notes,
    });
  }
  writeFileSync(join(RUNS, "runs-baseline.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  console.log(`${lines.length} runs written to ${basename(RUNS)}/runs-baseline.jsonl`);
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === "run") await runAll();
else if (cmd === "reply") await reply(args[0], args[1], args[2], args.slice(3));
else if (cmd === "show") show(args[0], args[1]);
else if (cmd === "log") log();
else
  console.log(
    "usage: node baseline.mjs run | show [model [task]] | reply <model> <task> <run> <line…|default> | log",
  );
