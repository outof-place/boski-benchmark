/**
 * The independent benchmark's final summary (amendments a1-a5): per agent and
 * baseline arm, BrowseComp + BrowseComp-ZH accuracy with Wilson 95% intervals
 * (a) on all 34 items, (b) on the items the no-tools Sonnet arm got wrong or
 * didn't answer (the "not memorised" subset), and on the items every arm
 * completed; median seconds; the item ids of every subset. Reads the grades
 * written by grade.mjs with the claude -p judge; writes summary-final.json
 * next to this file (ids and counts only, no questions or answers).
 *
 *   node summarize.mjs --agents <dir with runs-<agent>.grades.jsonl>
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { median, share } from "../../_lib/stats.mjs";
import { RAW, protocol } from "./grade.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({ options: { agents: { type: "string" } } });
if (!values.agents) throw new Error("usage: node summarize.mjs --agents <dir>");

const BENCHES = ["browsecomp", "browsecomp-zh"];
const NOTOOLS = "claude-sonnet-notools";
const sample = protocol.sample.items
  .filter((x) => BENCHES.includes(x.bench))
  .map((x) => `${x.bench}:${x.id}`);

const read = (file) =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
const sources = [
  ...["boski", "muse", "grok-bot"].map((a) => join(values.agents, `runs-${a}.grades.jsonl`)),
  join(RAW, "runs-cli.grades.jsonl"),
];
const arms = new Map();
for (const file of sources) {
  if (!existsSync(file)) throw new Error(`${file} is missing`);
  for (const g of read(file)) {
    if (!BENCHES.includes(g.bench)) continue;
    if (g.judge && !g.judge.model.startsWith("claude-cli:"))
      throw new Error(`${file}: graded by ${g.judge.model}, not the claude -p judge`);
    if (!arms.has(g.agent)) arms.set(g.agent, new Map());
    arms.get(g.agent).set(`${g.bench}:${g.id}`, g);
  }
}
const notools = arms.get(NOTOOLS) ?? new Map();
const notMemorised = sample.filter((k) => !notools.get(k)?.correct);
const completedByAll = sample.filter((k) => [...arms.values()].every((m) => m.has(k)));
const round = (x) => Number(x.toFixed(4));

/** k/n with the Wilson interval over `ids`; an item with no run counts as wrong. */
function tally(m, ids) {
  const right = ids.filter((k) => m.get(k)?.correct);
  const s = share(right.length, ids.length);
  return { k: s.k, n: s.n, value: s.value, lo: s.ci?.[0] ?? null, hi: s.ci?.[1] ?? null, correct: right };
}
const byBench = (m, ids) =>
  Object.fromEntries(
    BENCHES.map((b) => [
      b,
      tally(
        m,
        ids.filter((k) => k.startsWith(`${b}:`)),
      ),
    ]),
  );

const cliMeta = () => {
  const runs = read(join(RAW, "runs-cli.jsonl"));
  const models = [...new Set(runs.flatMap((r) => r.models ?? []))];
  return { models, tools: Object.fromEntries(runs.map((r) => [r.agent, r.tools])) };
};
const judgeModels = [
  ...new Set(
    [...arms.values()].flatMap((m) => [...m.values()].map((g) => g.judge?.servedModel)).filter(Boolean),
  ),
];
const cli = protocol.amendments.find((a) => a.id === "a5-claude-cli");

const summary = {
  generatedAt: new Date().toISOString(),
  benchmarks: BENCHES,
  items: sample.length,
  meta: {
    claudeCode: cli.cli,
    cliModels: cliMeta(),
    judge: { args: cli.judge.args, servedModels: judgeModels },
    agentLogs: values.agents.replace(RAW, "$RAW"),
    note: "claude-sonnet+search is Sonnet inside Anthropic's Claude Code harness with its WebSearch and WebFetch tools: harness against harness. INCLUDE is out for the agents (amendment a1).",
  },
  subsets: {
    all: sample,
    notMemorised: { rule: `items ${NOTOOLS} got wrong or didn't answer`, ids: notMemorised },
    completedByAll: completedByAll,
  },
  arms: Object.fromEntries(
    [...arms].map(([agent, m]) => {
      const secs = [...m.values()]
        .map((g) => g.seconds)
        .filter((x) => Number.isFinite(Number(x)))
        .map(Number);
      return [
        agent,
        {
          completed: [...m.keys()],
          medianSeconds: secs.length ? round(median(secs)) : null,
          all: { ...tally(m, sample), byBenchmark: byBench(m, sample) },
          notMemorised: { ...tally(m, notMemorised), byBenchmark: byBench(m, notMemorised) },
          completedByAll: { ...tally(m, completedByAll), byBenchmark: byBench(m, completedByAll) },
        },
      ];
    }),
  ),
};
const boski = arms.get("boski");
if (boski) {
  const both = sample.filter((k) => boski.has(k) && notools.has(k));
  summary.overlap = {
    items: both.length,
    boskiRight: both.filter((k) => boski.get(k).correct).length,
    notoolsRight: both.filter((k) => notools.get(k).correct).length,
    bothRight: both.filter((k) => boski.get(k).correct && notools.get(k).correct),
  };
}
writeFileSync(join(here, "summary-final.json"), `${JSON.stringify(summary, null, 2)}\n`);
const fmt = (t) => (t.n ? `${t.k}/${t.n} [${Math.round(t.lo * 100)}-${Math.round(t.hi * 100)}]` : "0/0");
for (const [agent, a] of Object.entries(summary.arms))
  console.log(
    `${agent}: all ${fmt(a.all)} | not memorised ${fmt(a.notMemorised)} | completed by all ${fmt(a.completedByAll)} | median ${a.medianSeconds} s`,
  );
console.log(`not memorised n=${notMemorised.length}, completed by all n=${completedByAll.length}`);
if (summary.overlap)
  console.log(
    `overlap: ${summary.overlap.items} items; Boski right ${summary.overlap.boskiRight}, no-tools right ${summary.overlap.notoolsRight}, both ${summary.overlap.bothRight.length}`,
  );
