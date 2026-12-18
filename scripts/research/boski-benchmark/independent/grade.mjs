/**
 * Grades a runs log of the independent benchmark (protocol.json) with each
 * benchmark's own rule: BrowseComp and BrowseComp-ZH through their published
 * grader prompts (LLM judge: Claude Opus 5.5 through the Vercel AI Gateway,
 * AI_GATEWAY_API_KEY in the environment or .env.local), INCLUDE by exact letter
 * match. Gold answers come from RAW/gold.json (sample.mjs), outside the repo.
 *
 *   node grade.mjs <runs.jsonl> [--scope browsecomp,browsecomp-zh]
 *                                 writes <runs>.grades.jsonl and <runs>.summary.json next to it
 *
 * Accuracy is reported over the sampled items of the scope (missing runs count
 * as wrong) and over the items the agent completed. The scope defaults to the
 * benchmarks the agent has runs for in the file.
 *
 * A bare file name is looked up in RAW. Every judge request is made once and
 * cached in RAW/judge-cache/ by the SHA-256 of its body, so regrading never
 * changes a verdict.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { share } from "../../_lib/stats.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../../..");
export const protocol = JSON.parse(readFileSync(join(here, "protocol.json"), "utf8"));
export const RAW = join(
  process.env.RESEARCH_RAW_DIR ?? join(homedir(), "Documents/outofplace-raw-local/research"),
  "boski-benchmark/independent",
);
const BASE = "https://ai-gateway.vercel.sh";
/**
 * Where a request goes. The judge always uses the gateway (protocol.grading.judge).
 * The baselines may run on the Anthropic API directly (amendment a7): BASELINE_PROVIDER=anthropic,
 * with ANTHROPIC_API_KEY.
 */
export const PROVIDERS = {
  gateway: {
    base: BASE,
    headers: () => ({
      authorization: `Bearer ${process.env.AI_GATEWAY_API_KEY ?? fail("AI_GATEWAY_API_KEY is not set")}`,
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
    }),
    model: (m) => m.gateway,
  },
  anthropic: {
    base: "https://api.anthropic.com",
    headers: () => ({
      "x-api-key": process.env.ANTHROPIC_API_KEY ?? fail("ANTHROPIC_API_KEY is not set"),
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
    }),
    // anthropic/claude-sonnet-5.5 -> claude-sonnet-5-5
    model: (m) => m.api ?? m.gateway.replace(/^anthropic\//, "").replaceAll(".", "-"),
  },
};
/**
 * Claude API list prices in USD per million tokens, for the a7 runs (the gateway reports its own cost).
 * From https://platform.claude.com/docs/en/about-claude/pricing, read 2026-12-18. Web search is $10 per
 * 1,000 searches on top of tokens; web fetch costs tokens only.
 */
const API_PRICES = {
  "claude-sonnet-5-5": { input: 2, write5m: 2.5, write1h: 4, read: 0.1, output: 10 },
  "claude-opus-5-5": { input: 4, write5m: 5, write1h: 8, read: 0.2, output: 20 },
};
const WEB_SEARCH_USD = 0.01;
/** One response's list price from its usage; null for a model not in the table. */
export function apiCost(model, usage = {}) {
  const p = API_PRICES[model];
  if (!p) return null;
  const w1h = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const w5m = (usage.cache_creation_input_tokens ?? 0) - w1h;
  const tokens =
    (usage.input_tokens ?? 0) * p.input +
    w5m * p.write5m +
    w1h * p.write1h +
    (usage.cache_read_input_tokens ?? 0) * p.read +
    (usage.output_tokens ?? 0) * p.output;
  return tokens / 1e6 + (usage.server_tool_use?.web_search_requests ?? 0) * WEB_SEARCH_USD;
}

/** a7 runs go to their own transcripts and logs, so the earlier gateway runs stay apart and uncounted. */
export const baselineTag = () => (process.env.BASELINE_PROVIDER === "anthropic" ? "-a7" : "");
export const baselineProvider = () =>
  PROVIDERS[process.env.BASELINE_PROVIDER ?? "gateway"] ??
  fail(`unknown BASELINE_PROVIDER ${process.env.BASELINE_PROVIDER}`);

const envFile = join(root, ".env.local");
if (!process.env.AI_GATEWAY_API_KEY && existsSync(envFile)) process.loadEnvFile(envFile);

function fail(message) {
  throw new Error(message);
}

export const bench = (id) => protocol.benchmarks.find((b) => b.id === id) ?? fail(`unknown benchmark ${id}`);

/** GRADER_TEMPLATE from openai/simple-evals browsecomp_eval.py, after Python's .strip(). */
export const BROWSECOMP_GRADER = String.raw`Judge whether the following [response] to [question] is correct or not based on the precise and unambiguous [correct_answer] below.

[question]: {question}

[response]: {response}

Your judgement must be in the format and criteria specified below:

extracted_final_answer: The final exact answer extracted from the [response]. Put the extracted answer as 'None' if there is no exact, final answer to extract from the response.

[correct_answer]: {correct_answer}

reasoning: Explain why the extracted_final_answer is correct or incorrect based on [correct_answer], focusing only on if there are meaningful differences between [correct_answer] and the extracted_final_answer. Do not comment on any background to the problem, do not attempt to solve the problem, do not argue for any answer different than [correct_answer], focus only on whether the answers match.

correct: Answer 'yes' if extracted_final_answer matches the [correct_answer] given above, or is within a small margin of error for numerical problems. Answer 'no' otherwise, i.e. if there if there is any inconsistency, ambiguity, non-equivalency, or if the extracted answer is incorrect.


confidence: The extracted confidence score between 0|\%| and 100|\%| from [response]. Put 100 if there is no confidence score available.`;

/** JUDGE_PROMPT_CN from PALIN2018/BrowseComp-ZH prompt.py, as written (run.py sends it after this system message). */
export const BROWSECOMP_ZH_GRADER = `根据以下精确且明确的[response]，判断以下对[question]的[correct_answer]是否正确。

[question]:  {question}

[response]:  {response}

您的判断必须符合以下指定的格式和标准：

extracted_final_answer: 从[response]中提取的最终准确答案。如果无法从答案中提取出准确的最终答案，则将提取的答案填写为"None"。

[correct_answer]: {correct_answer}

reasoning: 根据[correct_answer]解释提取的最终答案正确或错误的原因， 仅关注[correct_answer]和提取的最终答案之间是否存在有意义的差异。请勿评论问题的任何背景，请勿尝试解决问题，请勿争论任何与[correct_answer]不同的答案，仅关注答案是否匹配。

correct: 如果提取的最终答案与上面给出的[correct_answer]相符，或者在数值问题的误差范围内，则回答"yes"。否则，例如，如果存在任何不一致、歧义、不等同，或者提取的答案不正确，则回答"no"。

confidence: 从[response]中提取的置信度分数，介于0% 到100% 之间。如果没有可用的置信度分数，则填写100%。

`;
export const BROWSECOMP_ZH_SYSTEM = "you are a helpful assistant!";

/** One pass, like str.format: a placeholder inside a filled-in value stays as it is. */
export const fill = (template, values) =>
  template.replace(/\{(\w+)\}/g, (match, key) => (Object.hasOwn(values, key) ? values[key] : match));

/* ---------- Vercel AI Gateway, Anthropic Messages API, streamed ---------- */

/** Reads an Anthropic Messages SSE stream back into a message object. */
async function readStream(res) {
  const msg = { content: [], usage: {} };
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
        const block = msg.content[ev.index];
        const d = ev.delta;
        if (d.type === "text_delta") block.text = (block.text ?? "") + d.text;
        else if (d.type === "thinking_delta") block.thinking = (block.thinking ?? "") + d.thinking;
        else if (d.type === "signature_delta") block.signature = (block.signature ?? "") + d.signature;
      }
      if (ev.type === "message_delta") {
        Object.assign(msg, ev.delta);
        Object.assign(msg.usage, ev.usage);
      }
    }
  }
  if (!msg.stop_reason) throw Object.assign(new Error("stream ended without a stop_reason"), { retry: true });
  return msg;
}

/* oxlint-disable no-await-in-loop -- retries go one after another on purpose */
/**
 * One streamed request with no tools and default sampling. Transport errors
 * (429, 5xx, a dropped stream) are retried up to 3 times; the time limit
 * counts from the first send, and a request still open at it is cut.
 */
export async function messages({ model, system, user, maxTokens, limitMs, provider = PROVIDERS.gateway }) {
  const body = {
    model,
    max_tokens: maxTokens,
    stream: true,
    ...(system ? { system } : {}),
    messages: [{ role: "user", content: user }],
  };
  const attempts = [];
  const start = Date.now();
  for (let attempt = 0; ; attempt++) {
    const sentAt = new Date();
    try {
      const res = await fetch(`${provider.base}/v1/messages`, {
        method: "POST",
        headers: provider.headers(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(Math.max(1000, limitMs - (Date.now() - start))),
      });
      if (!res.ok) {
        const text = await res.text();
        throw Object.assign(new Error(`HTTP ${res.status}: ${text.slice(0, 500)}`), {
          retry: res.status === 429 || res.status >= 500,
        });
      }
      const msg = await readStream(res);
      const endAt = new Date();
      return {
        body,
        sentAt: sentAt.toISOString(),
        endAt: endAt.toISOString(),
        seconds: Math.round((endAt - sentAt) / 100) / 10,
        attempts,
        text: msg.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("\n\n"),
        stopReason: msg.stop_reason,
        servedModel: msg.model,
        usage: msg.usage,
      };
    } catch (error) {
      const timedOut = error.name === "TimeoutError";
      attempts.push({ at: sentAt.toISOString(), error: String(error.message ?? error), timedOut });
      if (timedOut) return { body, sentAt: sentAt.toISOString(), timedOut: true, attempts, text: null };
      if (!error.retry || attempt >= 3) throw Object.assign(error, { attempts });
      await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
    }
  }
}
/* oxlint-enable no-await-in-loop */

/* ---------- scoring ---------- */

const strip = (s) =>
  s
    .replace(/[*_`#"'“”„«»「」『』()[\]（）【】]/g, "")
    .trim()
    .replace(/[.:。：]$/, "")
    .trim();

/** INCLUDE: the letter a reply commits to (protocol.json, include.scoring.letter). */
export function extractLetter(reply) {
  if (typeof reply !== "string") return { letter: null, parse: "none" };
  const text = reply.normalize("NFKC").trim();
  const whole = strip(text);
  if (/^[A-D]$/i.test(whole)) return { letter: whole.toUpperCase(), parse: "strict" };
  const first = strip(text.split("\n")[0]);
  if (/^[A-D]$/i.test(first)) return { letter: first.toUpperCase(), parse: "leading" };
  const lead = /^[*_`\s]*([A-D])[.):]/.exec(text);
  if (lead) return { letter: lead[1], parse: "leading" };
  const labelled = [
    ...text.matchAll(
      /(?:answer|odpowied[źz]|antwort|答え|回答|正解)\W{0,6}(?:is|to|ist|は)?\W{0,6}([A-D])(?![A-Za-z])/gi,
    ),
  ].at(-1);
  if (labelled) return { letter: labelled[1], parse: "labelled" };
  return { letter: null, parse: "none" };
}

/** The judge's `correct:` field: BrowseComp's own regex first, then markdown-tolerant. */
export function verdict(judgeText, benchId) {
  if (benchId === "browsecomp") {
    const official = /correct: (yes|no)/.exec(judgeText);
    if (official) return { correct: official[1] === "yes", parse: "official" };
  }
  const tolerant = /^[\s*_]*correct[\s*_]*[:：][\s*_]*(yes|no)\b/im.exec(judgeText);
  if (tolerant) return { correct: tolerant[1].toLowerCase() === "yes", parse: "tolerant" };
  return { correct: false, parse: "none" };
}

const field = (text, name) =>
  new RegExp(`^[\\s*_]*${name}[\\s*_]*[:：][\\s*_]*(.*)$`, "im").exec(text ?? "")?.[1]?.trim() ?? null;

/* ---------- headless Claude Code (amendment a5-claude-cli) ---------- */

/** The environment a headless run gets: enough to find `claude` and its login, nothing of the calling session. */
const cleanEnv = () => ({
  ...Object.fromEntries(
    ["HOME", "PATH", "USER", "TMPDIR"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]),
  ),
  LANG: "en_US.UTF-8",
});

/** Runs `timeout 900 claude <args>` in a new empty directory with `input` on stdin. */
export function claude(args, input) {
  const dir = mkdtempSync(join(tmpdir(), "boski-independent-"));
  return new Promise((resolve, reject) => {
    const child = spawn("timeout", ["900", "claude", ...args], {
      cwd: dir,
      env: cleanEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => {
      rmSync(dir, { recursive: true, force: true });
      resolve({ stdout, stderr, code });
    });
    child.stdin.end(input);
  });
}

/** JSON objects, one per line, from a CLI's output (stream-json, or the single json result). */
export const jsonLines = (text) =>
  text
    .split("\n")
    .filter((l) => l.trim().startsWith("{"))
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });

/**
 * A usage limit, rate limit or server error rather than an answer: the call is
 * waited out and made again, never counted.
 */
export function retryable(result, stderr, code) {
  if (code === 124) return false;
  if (!result) return true;
  if (!result.is_error) return false;
  const status = Number(result.api_error_status);
  return (
    status === 429 ||
    status >= 500 ||
    /usage limit|rate limit|limit reached|overloaded/i.test(`${result.result ?? ""} ${stderr}`)
  );
}

const cli = protocol.amendments.find((a) => a.id === "a5-claude-cli");
const JUDGE = cli ? `claude-cli:${cli.judge.model}` : protocol.grading.judge.model;
const CACHE = join(RAW, cli ? "judge-cache-cli" : "judge-cache");

/* oxlint-disable no-await-in-loop -- a limited judge call waits, then runs again */
/** One verdict from `claude -p` (amendment a5), the official grader prompt on stdin. */
async function judgeCli(user, system) {
  const args = [...cli.judge.args, "--system-prompt", system];
  let flagged = 0;
  for (let wait = 0; ; wait++) {
    const { stdout, stderr, code } = await claude(args, user);
    const result = jsonLines(stdout).findLast((e) => e.type === "result");
    if (retryable(result, stderr, code)) {
      const minutes = Math.min(60, 10 * 2 ** wait);
      console.log(`judge: limit or error (${code}), waiting ${minutes} min`);
      await new Promise((r) => setTimeout(r, minutes * 60_000));
      continue;
    }
    // A safeguard flag on the judge's own request (seen once, on a Boski answer, as reasoning_extraction)
    // is the classifier's, not a verdict: asked again in a new session, at most twice more.
    if (result?.is_error && /safeguards flagged/i.test(result.result ?? "") && flagged++ < 2) {
      console.log("judge: safeguard flag, asking again in a new session");
      continue;
    }
    if (code === 124 || result.is_error)
      fail(`judge failed (exit ${code}): ${result?.result ?? stderr.slice(0, 300)}`);
    return {
      at: new Date().toISOString(),
      args,
      text: result.result,
      stopReason: result.stop_reason ?? null,
      servedModel: Object.keys(result.modelUsage ?? {}).join("+"),
      costUsd: result.total_cost_usd ?? null,
    };
  }
}
/* oxlint-enable no-await-in-loop */

/** One judge verdict, from the cache when the same request was made before. */
async function judge(item, response) {
  const zh = item.bench === "browsecomp-zh";
  const user = fill(zh ? BROWSECOMP_ZH_GRADER : BROWSECOMP_GRADER, {
    question: item.question,
    response,
    correct_answer: item.answer,
  });
  // The CLI can't send no system prompt: BrowseComp's judge gets an empty one (the CLI's minimal base
  // prompt); BrowseComp-ZH's gets run.py's system message (amendment a5).
  const request = cli
    ? { judge: JUDGE, args: cli.judge.args, system: zh ? BROWSECOMP_ZH_SYSTEM : "", user }
    : { model: JUDGE, ...(zh ? { system: BROWSECOMP_ZH_SYSTEM } : {}), user, maxTokens: 16000 };
  const key = createHash("sha256").update(JSON.stringify(request)).digest("hex");
  const file = join(CACHE, `${key}.json`);
  let cached = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  if (!cached && cli) {
    cached = { request, ...(await judgeCli(user, request.system)) };
    mkdirSync(CACHE, { recursive: true });
    writeFileSync(file, `${JSON.stringify(cached, null, 2)}\n`);
  }
  if (!cached) {
    const { body: _body, ...result } = await messages({ ...request, limitMs: 10 * 60_000 });
    // A time-out isn't a verdict and isn't cached; a refusal or a cut-off reply is, and parses as none.
    if (result.timedOut) fail(`judge ${item.bench}:${item.id}: timed out`);
    cached = { at: result.endAt, request, ...result };
    mkdirSync(CACHE, { recursive: true });
    writeFileSync(file, `${JSON.stringify(cached, null, 2)}\n`);
  }
  const v = verdict(cached.text, item.bench);
  return {
    ...v,
    judge: {
      model: JUDGE,
      servedModel: cached.servedModel,
      stopReason: cached.stopReason,
      cacheKey: key,
      extracted: field(cached.text, "extracted_final_answer"),
      text: cached.text,
    },
  };
}

/* ---------- grading a runs log ---------- */

function loadGold() {
  const gold = JSON.parse(readFileSync(join(RAW, "gold.json"), "utf8")).items;
  const registered = protocol.sample.items.map((x) => `${x.bench}:${x.id}`);
  const byKey = new Map(gold.map((x) => [`${x.bench}:${x.id}`, x]));
  if (registered.length !== gold.length || registered.some((k) => !byKey.has(k)))
    fail("gold.json doesn't match protocol.json's sample; rerun sample.mjs");
  for (const x of protocol.sample.items) {
    const g = byKey.get(`${x.bench}:${x.id}`);
    if (createHash("sha256").update(g.question).digest("hex") !== x.questionSha256)
      fail(`${x.bench}:${x.id}: question hash differs from protocol.json`);
  }
  return byKey;
}

async function gradeRun(run, item) {
  const limit = bench(item.bench).timeLimitMin * 60;
  const base = {
    agent: run.agent,
    bench: item.bench,
    id: item.id,
    lang: item.lang,
    startedAt: run.startedAt,
    seconds: run.seconds,
    userMessages: run.userMessages ?? 0,
    ...(run.overLimit ? { overLimit: true } : {}),
    ...(run.sharedConversation ? { sharedConversation: true } : {}),
  };
  if (typeof run.answer !== "string" || !run.answer.trim())
    return { ...base, correct: false, reason: "no answer" };
  if (!(Number(run.seconds) <= limit)) return { ...base, correct: false, reason: `over ${limit} s` };
  if (item.bench === "include") {
    const { letter, parse } = extractLetter(run.answer);
    return { ...base, correct: letter === item.answer, extracted: letter, parse };
  }
  const graded = await judge(item, run.answer);
  return {
    ...base,
    correct: graded.correct,
    extracted: graded.judge.extracted,
    parse: graded.parse,
    judge: graded.judge,
  };
}

const group = (x) => (x.bench === "include" ? `include/${x.lang}` : x.bench);
const tallies = (items, ok) => {
  const tally = (list) => share(list.filter(ok).length, list.length);
  return {
    overall: tally(items),
    byBenchmark: Object.fromEntries(
      Object.entries(Object.groupBy(items, (x) => x.bench)).map(([k, v]) => [k, tally(v)]),
    ),
    byGroup: Object.fromEntries(Object.entries(Object.groupBy(items, group)).map(([k, v]) => [k, tally(v)])),
  };
};

/** Per agent: over the sampled items of its scope (missing = wrong), and over the items it completed. */
function summarize(grades, agents, scope) {
  const out = {};
  for (const agent of agents) {
    const mine = new Map(grades.filter((g) => g.agent === agent).map((g) => [`${g.bench}:${g.id}`, g]));
    const ran = [...mine.values()];
    const benches = scope ?? [...new Set(ran.map((g) => g.bench))];
    const sampled = protocol.sample.items.filter((x) => benches.includes(x.bench));
    const ok = (x) => Boolean(mine.get(`${x.bench}:${x.id}`)?.correct);
    out[agent] = {
      scope: benches,
      ...tallies(sampled, ok),
      completed: tallies(
        sampled.filter((x) => mine.has(`${x.bench}:${x.id}`)),
        ok,
      ),
      graded: ran.length,
      missing: sampled.filter((x) => !mine.has(`${x.bench}:${x.id}`)).map((x) => `${x.bench}:${x.id}`),
      noAnswer: ran.filter((g) => g.reason === "no answer").length,
      overLimit: ran.filter((g) => g.reason?.startsWith("over") || g.overLimit).length,
      userMessages: ran.reduce((s, g) => s + (g.userMessages ?? 0), 0),
      parse: Object.fromEntries(
        Object.entries(Object.groupBy(ran, (g) => `${g.bench}:${g.parse ?? "-"}`)).map(([k, v]) => [
          k,
          v.length,
        ]),
      ),
    };
  }
  return out;
}

const pct = (x) => (x * 100).toFixed(0);
const fmt = (x) => (x.n ? `${x.k}/${x.n} ${pct(x.value)}% [${pct(x.ci[0])}-${pct(x.ci[1])}]` : "0/0");

async function main(file, scope) {
  if (!file) fail("usage: node grade.mjs <runs.jsonl> [--scope bench,bench]");
  const path = isAbsolute(file) || existsSync(file) ? file : join(RAW, file);
  const gold = loadGold();
  const runs = readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l, i) => {
      try {
        return JSON.parse(l);
      } catch {
        return fail(`${basename(path)} line ${i + 1}: not JSON`);
      }
    });
  const live = runs.filter((r) => !r.void);
  const seen = new Set();
  for (const r of live) {
    const key = `${r.agent}|${r.bench}:${r.id}`;
    if (!gold.has(`${r.bench}:${r.id}`)) fail(`${r.agent}: ${r.bench}:${r.id} is not in the sample`);
    if (seen.has(key)) fail(`${key}: more than one run that isn't void`);
    seen.add(key);
  }
  // Three judge calls at a time, grades kept in the log's order.
  const grades = Array.from({ length: live.length });
  let next = 0;
  const worker = async () => {
    while (next < live.length) {
      const i = next++;
      // oxlint-disable-next-line no-await-in-loop -- each worker grades one run at a time
      grades[i] = await gradeRun(live[i], gold.get(`${live[i].bench}:${live[i].id}`));
    }
  };
  await Promise.all(Array.from({ length: 3 }, worker));
  const agents = [...new Set(live.map((r) => r.agent))];
  const stem = path.replace(/\.jsonl$/, "");
  writeFileSync(`${stem}.grades.jsonl`, grades.map((g) => JSON.stringify(g)).join("\n") + "\n");
  const summary = {
    gradedAt: new Date().toISOString(),
    runs: basename(path),
    voided: runs.length - live.length,
    judge: JUDGE,
    agents: summarize(grades, agents, scope),
  };
  writeFileSync(`${stem}.summary.json`, `${JSON.stringify(summary, null, 2)}\n`);
  for (const [agent, s] of Object.entries(summary.agents)) {
    console.log(`${agent}: overall ${fmt(s.overall)} (completed ${fmt(s.completed.overall)})`);
    for (const [k, v] of Object.entries(s.byGroup))
      console.log(
        `  ${k}: ${fmt(v)} (completed ${s.completed.byGroup[k] ? fmt(s.completed.byGroup[k]) : "0"})`,
      );
  }
  console.log(`wrote ${basename(stem)}.grades.jsonl and .summary.json`);
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { scope: { type: "string" } },
  });
  await main(positionals[0], values.scope?.split(","));
}
