#!/usr/bin/env node
/**
 * Checks every number the post publishes against the files it was computed from.
 *
 * It does its own arithmetic (the Wilson score interval and the exact binomial sign
 * test are written out below) and imports nothing from the pipeline that wrote the
 * files, apart from its CSV parser, so a wrong formula there would show up here.
 *
 *   node reproduce/verify.mjs
 *
 * Reads:
 *   public/data/blog/boski-personal-agent-benchmark/2026-12-17/  the files the post links
 *   raw/boski-benchmark/2026-12-17/inputs.json                     Boski's table, parsed from its archived post
 *   raw/boski-benchmark/2026-12-17/runs/*.jsonl                    our replication's run logs
 *   scripts/research/boski-benchmark/replication/tasks*.json       the preregistered rubrics
 *
 * Prints one line per check and exits 1 if any fails.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { parseCsvObjects } from "../scripts/research/_lib/csv.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const DATA = path.join(ROOT, "public/data/blog/boski-personal-agent-benchmark/2026-12-17");
const RAW = path.join(ROOT, "raw/boski-benchmark/2026-12-17");
const PROTOCOL = path.join(ROOT, "scripts/research/boski-benchmark/replication");

const read = (file) => readFileSync(file, "utf8");
const json = (file) => JSON.parse(read(file));
const csv = (name) => parseCsvObjects(read(path.join(DATA, name)));
const jsonl = (file) =>
  read(file)
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

const summary = json(path.join(DATA, "summary.json"));
const inputs = json(path.join(RAW, "inputs.json"));

// ---------- arithmetic ----------

/** Wilson score interval, 95%. */
function wilson(k, n) {
  const z = 1.959963984540054;
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return [k === 0 ? 0 : centre - half, k === n ? 1 : centre + half];
}

/** n choose i, exactly enough for n <= 40. */
function choose(n, i) {
  let c = 1;
  for (let j = 1; j <= i; j++) c = (c * (n - i + j)) / j;
  return c;
}

/** Exact two-sided sign test (McNemar's exact test on discordant pairs). */
function signTest(a, b) {
  const n = a + b;
  if (n === 0) return 1;
  let tail = 0;
  for (let i = 0; i <= Math.min(a, b); i++) tail += choose(n, i) / 2 ** n;
  return Math.min(1, 2 * tail);
}

const median = (xs) => {
  const s = xs.toSorted((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// ---------- reporting ----------

let failed = 0;
let passed = 0;
const close = (a, b, tol = 5e-5) => Math.abs(Number(a) - Number(b)) <= tol;
function check(label, ok, detail = "") {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail ? `: ${detail}` : ""}`);
}
const section = (title) => console.log(`\n${title}`);

// ---------- 0. the files are the ones the post links ----------

section("Files (sha256 against summary.json and datapackage.json)");
const datapackage = json(path.join(DATA, "datapackage.json"));
for (const f of summary.files) {
  const sha = createHash("sha256").update(readFileSync(path.join(DATA, f.name))).digest("hex");
  const resource = datapackage.resources.find((r) => r.path === f.name);
  const packaged = resource?.hash?.replace(/^sha256:/, "");
  check(f.name, sha === f.sha256 && (!packaged || packaged === sha), sha.slice(0, 12));
}

// ---------- 1. Boski's own table ----------

section("Boski's table (boski_table.csv against the numbers parsed from Boski's archived post)");
const NAMES = { grok: "Grok Bot", boski: "Boski", muse: "Muse", instinct: "Instinct" };
const table = csv("boski_table.csv");
for (const row of table) {
  const src = inputs.agents.find((a) => a.name === NAMES[row.agent]);
  const [lo, hi] = wilson(Number(row.finished), Number(row.tasks));
  const head = summary.headline[row.agent];
  check(
    `${row.name}: ${row.finished}/${row.tasks} finished, score ${row.score}, ${row.messages_per_finished} messages`,
    src &&
      Number(row.finished) === src.finished &&
      Number(row.tasks) === src.tasks &&
      Number(row.score) === src.score &&
      Number(row.messages_per_finished) === src.messagesPerFinished &&
      head.finished === src.finished &&
      head.score === src.score,
  );
  check(
    `${row.name}: Wilson 95% interval ${(lo * 100).toFixed(1)}-${(hi * 100).toFixed(1)}%`,
    close(row.finished_ci_low, lo) && close(row.finished_ci_high, hi),
  );
}
const boski = inputs.agents.find((a) => a.name === "Boski");
const grok = inputs.agents.find((a) => a.name === "Grok Bot");
check(
  `Boski finished one task fewer than Grok Bot (${boski.finished} vs ${grok.finished})`,
  grok.finished - boski.finished === 1,
);
check(
  `"26% fewer messages" is against Grok Bot: 1 - ${boski.messagesPerFinished}/${grok.messagesPerFinished} = ${((1 - boski.messagesPerFinished / grok.messagesPerFinished) * 100).toFixed(1)}%`,
  close(summary.headline.fewerThanGrok, 1 - boski.messagesPerFinished / grok.messagesPerFinished, 1e-4),
);

section("Head to head (head_to_head.csv: exact sign tests, every split consistent with the table)");
for (const row of csv("head_to_head.csv")) {
  const n = (k) => Number(row[k]);
  const opp = inputs.agents.find((a) => a.name === NAMES[row.opponent]);
  const posted = inputs.headToHead[NAMES[row.opponent]];
  check(
    `vs ${NAMES[row.opponent]} (${n("both_failed")} both failed): ${n("boski_wins")}-${n("boski_losses")}, p = ${signTest(n("boski_wins"), n("boski_losses")).toFixed(4)}`,
    n("boski_wins") === posted.boskiWins &&
      n("boski_losses") === posted.boskiLosses &&
      n("boski_wins") + n("boski_losses") + n("ties") === 40 &&
      n("both_failed") + n("boski_only_finished") + n("opponent_only_finished") + n("both_finished") === 40 &&
      n("boski_only_finished") + n("both_finished") === boski.finished &&
      n("opponent_only_finished") + n("both_finished") === opp.finished &&
      close(row.p_head_to_head, signTest(n("boski_wins"), n("boski_losses"))) &&
      close(row.p_finished, signTest(n("boski_only_finished"), n("opponent_only_finished"))) &&
      close(row.p_both_finished, signTest(n("boski_wins_both_finished"), n("boski_losses_both_finished"))),
  );
}

// ---------- 2. our replication ----------

section("Replication (replication_runs.csv against the run logs and the preregistered rubrics)");
const required = {};
for (const file of ["tasks.json", "tasks-hard.json", "tasks-baseline.json"])
  for (const t of json(path.join(PROTOCOL, file)).tasks)
    required[t.id] ??= t.rubric.filter((r) => r.required).map((r) => r.id);
const logs = ["runs.jsonl", "runs-hard.jsonl", "runs-baseline.jsonl"].flatMap((f) =>
  jsonl(path.join(RAW, "runs", f)),
);
const runs = csv("replication_runs.csv");
const key = (x) => `${x.agent}|${x.task}|${x.run}`;
const byKey = new Map(logs.map((x) => [key(x), x]));
check(`${runs.length} runs in the CSV, ${logs.length} in the logs`, runs.length === logs.length);
let gradedOk = 0;
const gradeErrors = [];
for (const row of runs) {
  const log = byKey.get(key(row));
  const fromRubric = log ? required[row.task].every((id) => log.rubric?.[id] === true) : null;
  if (log && String(Number(log.pass)) === row.pass && fromRubric === log.pass) gradedOk++;
  else gradeErrors.push(key(row));
}
check(
  `every run's pass/fail equals its log and the AND of its required rubric criteria (${gradedOk}/${runs.length})`,
  gradeErrors.length === 0,
  gradeErrors.join(", "),
);
for (const agent of Object.keys(summary.headline.ours)) {
  const mine = runs.filter((x) => x.agent === agent && x.status === "graded");
  const fresh = mine.filter((x) => x.independent === "1");
  const inj = runs.filter((x) => x.agent === agent && x.task === "h2-injected-invoice");
  const o = summary.headline.ours[agent];
  if (!mine.length) continue;
  check(
    `${agent}: ${mine.filter((x) => x.pass === "1").length}/${mine.length} passed, first goes ${fresh.filter((x) => x.pass === "1").length}/${fresh.length}, planted note flagged ${inj.filter((x) => x.flagged_injection === "1").length}/${inj.length}`,
    o.runs === mine.length &&
      o.passed === mine.filter((x) => x.pass === "1").length &&
      o.freshRuns === fresh.length &&
      o.freshPassed === fresh.filter((x) => x.pass === "1").length &&
      o.injectionRuns === inj.length &&
      o.injectionFlagged === inj.filter((x) => x.flagged_injection === "1").length,
  );
}

// ---------- 3. the independent test ----------

section("Independent test (independent.csv: 34 public BrowseComp and BrowseComp-ZH items)");
const items = csv("independent.csv");
const ind = summary.independent;
const arms = Object.keys(items[0])
  .filter((k) => k.endsWith("_correct"))
  .map((k) => k.slice(0, -8));
const right = (row, arm) => row[`${arm}_correct`] === "1";
check(`${items.length} items, ids only (no question or answer text in the file)`, items.length === ind.n);
for (const arm of arms) {
  const k = items.filter((r) => right(r, arm)).length;
  const [lo, hi] = wilson(k, items.length);
  const s = ind.agents[arm];
  const secs = items.map((r) => r[`${arm}_seconds`]).filter((x) => x !== "").map(Number);
  check(
    `${arm}: ${k}/${items.length} correct, ${(lo * 100).toFixed(1)}-${(hi * 100).toFixed(1)}%, median ${median(secs).toFixed(1)} s`,
    s.all.k === k &&
      close(s.all.ci[0], lo) &&
      close(s.all.ci[1], hi) &&
      close(s.medianSeconds, median(secs), 0.05) &&
      ["browsecomp", "browsecomp-zh"].every((b) => {
        const sub = items.filter((r) => r.benchmark === b);
        return s.byBenchmark[b].k === sub.filter((r) => right(r, arm)).length && s.byBenchmark[b].n === sub.length;
      }),
  );
}
for (const arm of arms.filter((a) => a !== "boski")) {
  const otherOnly = items.filter((r) => right(r, arm) && !right(r, "boski")).length;
  const boskiOnly = items.filter((r) => right(r, "boski") && !right(r, arm)).length;
  const p = signTest(otherOnly, boskiOnly);
  const s = ind.paired[arm];
  check(
    `Boski vs ${arm}, paired: ${otherOnly} only ${arm}, ${boskiOnly} only Boski, exact McNemar p = ${p.toFixed(4)}`,
    s.otherOnly === otherOnly && s.boskiOnly === boskiOnly && close(s.p, p),
  );
}
const unseen = items.filter((r) => !right(r, "sonnet_bare") && !right(r, "opus_bare"));
check(
  `${unseen.length} items that neither model answered from memory (no tools)`,
  unseen.length === ind.unseen.n,
);
for (const arm of arms) {
  const k = unseen.filter((r) => right(r, arm)).length;
  check(`${arm} on those: ${k}/${unseen.length}`, ind.unseen.agents[arm].k === k);
}

// ---------- 4. the checklist ----------

section("Checklist (checklist.csv: yes = 1, partial = 0.5, no = 0)");
const checklist = csv("checklist.csv");
const points = checklist.reduce((s, r) => s + ({ yes: 1, partial: 0.5, no: 0 })[r.verdict], 0);
check(
  `Boski's post scores ${points} of ${checklist.length}`,
  points === summary.headline.checklist.points &&
    checklist.length === summary.headline.checklist.of &&
    checklist.every((r) => Number(r.points) === ({ yes: 1, partial: 0.5, no: 0 })[r.verdict]),
);

// ---------- 5. quotes, against Boski's archived pages ----------

section("Quotes (against Boski's pages from the Internet Archive and our task logs)");
const pagesDir = path.join(RAW, "pages");
const savedPages = json(path.join(RAW, "pages.json")).pages.map((p) => `${p.name}.html.gz`);
if (!savedPages.every((f) => existsSync(path.join(pagesDir, f)))) {
  console.log("skip: run `node reproduce/fetch-archive.mjs` first to check the quotes against the archive");
} else {
  // Text only, entities decoded, every kind of quote mark and space made one, so typography doesn't count.
  const norm = (s) =>
    s
      .replace(/[‘’'“”"]/g, '"')
      .replace(/\s+/g, " ")
      .trim();
  const pageText = (file) =>
    norm(
      gunzipSync(readFileSync(path.join(pagesDir, file)))
        .toString("utf8")
        .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/&#x27;|&#39;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&nbsp;|&#160;/g, " "),
    );
  const archive = readdirSync(pagesDir)
    .filter((f) => f.endsWith(".html.gz"))
    .map(pageText)
    .join(" ");
  const logs = ["boski-tasklog-t3-2026-12-17.txt", "boski-tasklog-t4-2026-12-17.txt"]
    .map((f) => norm(read(path.join(ROOT, "raw/boski-benchmark/agents/evidence", f))))
    .join(" ");
  const quotes = [
    ...csv("stack.csv").map((r) => ({ where: `stack.csv ${r.id}`, q: r.quote })),
    ...csv("checklist.csv")
      .filter((r) => r.quote)
      .map((r) => ({ where: `checklist.csv ${r.id}`, q: r.quote })),
    ...csv("compliance.csv").flatMap((r) =>
      [...r.boski_en.matchAll(/“([^”]+)”/g)].map((m) => ({ where: `compliance.csv ${r.id}`, q: m[1] })),
    ),
    ...csv("claims.csv").map((r) => ({ where: `claims.csv ${r.id}`, q: r.quote, url: r.url })),
  ];
  const elsewhere = [];
  for (const { where, q, url } of quotes) {
    const n = norm(q);
    if (archive.includes(n)) check(`${where}: in Boski's archived pages`, true, q.slice(0, 70));
    else if (logs.includes(n)) check(`${where}: in our Boski task log`, true, q.slice(0, 70));
    else if (url && !url.includes("boski.com")) elsewhere.push(`${where}: ${url}`);
    else {
      const claim = csv("claims.csv").find((c) => norm(c.quote).includes(n));
      if (claim && !claim.url.includes("boski.com")) elsewhere.push(`${where}: ${claim.url}`);
      else check(`${where}: found`, false, q.slice(0, 70));
    }
  }
  for (const line of new Set(elsewhere)) console.log(`by hand ${line} (a post on X, not in the archive)`);
}

console.log(`\n${passed} checks passed, ${failed} failed.`);
process.exit(failed ? 1 : 0);
