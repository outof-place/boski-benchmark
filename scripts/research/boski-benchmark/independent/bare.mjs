/**
 * Bare-model reference for the independent benchmark (protocol.json, `bare`):
 * Claude Sonnet 5.5 and Claude Opus 5.5 through the Vercel AI Gateway's
 * Anthropic Messages API, the item's prompt from items.jsonl as the only user
 * message, no system prompt, no tools, default sampling, one run per item.
 * Needs AI_GATEWAY_API_KEY in the environment or .env.local.
 *
 * Two arms: `include` (protocol.bare: INCLUDE, transcripts in RAW/bare/, log
 * runs-bare.jsonl) and `browsing` (amendment a3-no-tools-browsing: BrowseComp
 * and BrowseComp-ZH as a contamination control, RAW/bare-bc/, runs-bare-bc.jsonl).
 *
 *   node bare.mjs run [--arm include|browsing] [--items N]   every run of the arm not yet on disk; --items N: the first N items only
 *   node bare.mjs log [--arm include|browsing]   the arm's runs log from the transcripts; then grade.mjs on it
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { RAW, apiCost, baselineProvider, baselineTag, bench, messages, protocol } from "./grade.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { arm: { type: "string", default: "include" }, items: { type: "string" } },
});
const browsing = protocol.amendments.find((a) => a.id === "a3-no-tools-browsing");
const ARMS = {
  include: {
    dir: "bare",
    log: "runs-bare.jsonl",
    models: protocol.bare.models,
    benchmarks: protocol.bare.benchmarks,
  },
  browsing: {
    // a7 (BASELINE_PROVIDER=anthropic): RAW/bare-bc-a7/ and runs-bare-bc-a7.jsonl
    dir: `bare-bc${baselineTag()}`,
    log: `runs-bare-bc${baselineTag()}.jsonl`,
    models: browsing.agents,
    benchmarks: browsing.benchmarks,
  },
};
const arm = ARMS[values.arm] ?? fail(`unknown arm ${values.arm}`);
function fail(message) {
  throw new Error(message);
}

const OUT = join(RAW, arm.dir);
const items = readFileSync(join(RAW, "items.jsonl"), "utf8")
  .split("\n")
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l))
  .filter((x) => arm.benchmarks.includes(x.bench));
const fileOf = (m, x) => join(OUT, `${m.id}--${x.bench}--${x.id.replace("/", "-")}.json`);

async function run() {
  mkdirSync(OUT, { recursive: true });
  // Items in run order, the two models alternating, so neither runs at a different time of day.
  const jobs = (values.items ? items.slice(0, Number(values.items)) : items)
    .flatMap((x) => arm.models.map((m) => ({ m, x })))
    .filter((j) => !existsSync(fileOf(j.m, j.x)));
  console.log(`${jobs.length} runs to start`);
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const { m, x } = jobs[next++];
      const startedAt = new Date().toISOString();
      try {
        const provider = baselineProvider();
        // oxlint-disable-next-line no-await-in-loop -- each worker runs one request at a time
        const result = await messages({
          provider,
          model: provider.model(m),
          user: x.prompt,
          maxTokens: 32000,
          limitMs: bench(x.bench).timeLimitMin * 60_000,
        });
        const { body, ...rest } = result;
        writeFileSync(
          fileOf(m, x),
          `${JSON.stringify({ model: m.id, gatewayModel: m.gateway, provider: process.env.BASELINE_PROVIDER ?? "gateway", bench: x.bench, id: x.id, lang: x.lang, startedAt, request: { ...body, messages: "<the item's prompt from items.jsonl>" }, ...rest }, null, 2)}\n`,
        );
        console.log(
          `${m.id} ${x.bench}:${x.id} ${result.timedOut ? "TIMED OUT" : `${result.seconds}s ${result.stopReason}`}`,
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

function log() {
  const lines = [];
  for (const x of items)
    for (const m of arm.models) {
      const file = fileOf(m, x);
      if (!existsSync(file)) continue;
      const t = JSON.parse(readFileSync(file, "utf8"));
      lines.push({
        agent: m.id,
        bench: x.bench,
        id: x.id,
        lang: x.lang,
        startedAt: t.sentAt ?? t.startedAt,
        seconds: t.timedOut ? bench(x.bench).timeLimitMin * 60 : t.seconds,
        answer: t.text,
        userMessages: 0,
        ...(t.timedOut ? { overLimit: true } : {}),
        stopReason: t.stopReason ?? null,
        servedModel: t.servedModel ?? null,
        gatewayModel: m.gateway,
        inputTokens: t.usage?.input_tokens ?? null,
        outputTokens: t.usage?.output_tokens ?? null,
        // List price of the usage on the Anthropic API (a7); null for gateway runs, billed by the gateway.
        costUsd: t.provider === "anthropic" && t.usage ? apiCost(t.servedModel, t.usage) : null,
        retries: t.attempts?.length ?? 0,
      });
    }
  writeFileSync(join(RAW, arm.log), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  console.log(`${lines.length} runs written to ${arm.log}`);
}

const [cmd] = positionals;
if (cmd === "run") await run();
else if (cmd === "log") log();
else console.log("usage: node bare.mjs run|log [--arm include|browsing]");
