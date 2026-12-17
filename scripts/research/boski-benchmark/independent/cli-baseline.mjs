/**
 * Baselines through the Claude Code CLI in headless mode (protocol.json,
 * amendment a5-claude-cli): Claude Sonnet with
 * Claude Code's WebSearch and WebFetch tools, and with no tools at all, on
 * every BrowseComp and BrowseComp-ZH item, with the prompt the agents got.
 *
 *   node cli-baseline.mjs run [--items N]   runs not yet on disk, at most 3 at a time; --items N: the first N items only
 *   node cli-baseline.mjs log               RAW/runs-cli.jsonl from the transcripts
 *   then: node grade.mjs runs-cli.jsonl --scope browsecomp,browsecomp-zh
 *
 * Each run starts `claude -p` in a new empty temp directory with a clean
 * environment (HOME, PATH, USER, LANG, TMPDIR only), so nothing of the calling
 * session or the repository reaches it. The stream-json transcript of each run
 * goes to RAW/cli/<arm>--<bench>--<id>.jsonl. A usage limit is waited out and
 * the item started again; the wait is logged in RAW/cli/limits.jsonl.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { RAW, claude, jsonLines, protocol, retryable } from "./grade.mjs";

const spec = protocol.amendments.find((a) => a.id === "a5-claude-cli");
const OUT = join(RAW, "cli");
const LIMITS = join(OUT, "limits.jsonl");
const PARALLEL = 3;

const items = readFileSync(join(RAW, "items.jsonl"), "utf8")
  .split("\n")
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l))
  .filter((x) => spec.benchmarks.includes(x.bench));
const fileOf = (arm, x) => join(OUT, `${arm.id}--${x.bench}--${x.id.replace("/", "-")}.jsonl`);

/* oxlint-disable no-await-in-loop -- a limited item waits, then starts again */
async function runOne(arm, x) {
  for (let wait = 0; ; wait++) {
    const startedAt = new Date();
    const { stdout, stderr, code } = await claude(arm.args, x.prompt);
    const endedAt = new Date();
    const result = jsonLines(stdout).findLast((e) => e.type === "result");
    if (retryable(result, stderr, code)) {
      const minutes = Math.min(60, 10 * 2 ** wait);
      appendFileSync(
        LIMITS,
        `${JSON.stringify({ at: endedAt.toISOString(), arm: arm.id, item: `${x.bench}:${x.id}`, code, result: result?.result?.slice(0, 300) ?? null, stderr: stderr.slice(0, 300), waitMinutes: minutes })}\n`,
      );
      console.log(`${arm.id} ${x.bench}:${x.id}: limit, waiting ${minutes} min`);
      await new Promise((r) => setTimeout(r, minutes * 60_000));
      continue;
    }
    writeFileSync(fileOf(arm, x), stdout);
    writeFileSync(
      fileOf(arm, x).replace(/\.jsonl$/, ".meta.json"),
      `${JSON.stringify({ arm: arm.id, bench: x.bench, id: x.id, lang: x.lang, startedAt: startedAt.toISOString(), endedAt: endedAt.toISOString(), exitCode: code, stderr: stderr.slice(0, 2000) }, null, 2)}\n`,
    );
    return summarize(arm, x);
  }
}
/* oxlint-enable no-await-in-loop */

async function run(limit) {
  mkdirSync(OUT, { recursive: true });
  const chosen = limit ? items.slice(0, limit) : items;
  // Items in run order, the two arms alternating, so neither runs at a different time of day.
  const jobs = chosen
    .flatMap((x) => spec.arms.map((arm) => ({ arm, x })))
    .filter((j) => !existsSync(fileOf(j.arm, j.x)));
  console.log(`${jobs.length} runs to start`);
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const { arm, x } = jobs[next++];
      try {
        // oxlint-disable-next-line no-await-in-loop -- each worker runs one item at a time
        const s = await runOne(arm, x);
        console.log(
          `${arm.id} ${x.bench}:${x.id} ${s.overLimit ? "TIMED OUT" : `${s.seconds}s ${s.stopReason}`} ${s.searches}s/${s.fetches}f ${s.models.join("+")}`,
        );
      } catch (error) {
        console.error(`${arm.id} ${x.bench}:${x.id} failed: ${error.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
}

function summarize(arm, x) {
  const meta = JSON.parse(readFileSync(fileOf(arm, x).replace(/\.jsonl$/, ".meta.json"), "utf8"));
  const events = jsonLines(readFileSync(fileOf(arm, x), "utf8"));
  const result = events.findLast((e) => e.type === "result");
  const init = events.find((e) => e.type === "system" && e.subtype === "init");
  const calls = events
    .filter((e) => e.type === "assistant")
    .flatMap((e) => e.message?.content ?? [])
    .filter((b) => b.type === "tool_use" || b.type === "server_tool_use");
  const count = (name) => calls.filter((b) => b.name === name).length;
  const usage = result?.modelUsage ?? {};
  const overLimit = meta.exitCode === 124 || !result;
  return {
    seconds: Math.round((Date.parse(meta.endedAt) - Date.parse(meta.startedAt)) / 100) / 10,
    overLimit,
    stopReason: overLimit ? "time limit" : (result.stop_reason ?? result.subtype),
    answer: overLimit || result.is_error ? null : (result.result ?? null),
    isError: Boolean(result?.is_error),
    exitCode: meta.exitCode,
    tools: init?.tools ?? null,
    models: Object.keys(usage),
    turns: result?.num_turns ?? null,
    durationMs: result?.duration_ms ?? null,
    searches: count("WebSearch"),
    fetches: count("WebFetch"),
    webSearchRequests: Object.values(usage).reduce((s, u) => s + (u.webSearchRequests ?? 0), 0),
    costUsd: result?.total_cost_usd ?? null,
    modelUsage: usage,
  };
}

function log() {
  const lines = [];
  for (const x of items)
    for (const arm of spec.arms) {
      if (!existsSync(fileOf(arm, x))) continue;
      const meta = JSON.parse(readFileSync(fileOf(arm, x).replace(/\.jsonl$/, ".meta.json"), "utf8"));
      const { answer, overLimit, ...rest } = summarize(arm, x);
      lines.push({
        agent: arm.id,
        bench: x.bench,
        id: x.id,
        lang: x.lang,
        startedAt: meta.startedAt,
        answer,
        userMessages: 0,
        ...(overLimit ? { overLimit: true } : {}),
        ...rest,
      });
    }
  writeFileSync(join(RAW, "runs-cli.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  console.log(`${lines.length} runs written to runs-cli.jsonl`);
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { items: { type: "string" } },
  });
  if (positionals[0] === "run") await run(values.items ? Number(values.items) : undefined);
  else if (positionals[0] === "log") log();
  else console.log("usage: node cli-baseline.mjs run [--items N] | log");
}
