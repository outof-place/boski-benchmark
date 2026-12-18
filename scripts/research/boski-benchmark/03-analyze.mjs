/**
 * Step 3: what Boski's own numbers support, the checklist, and our replication.
 *
 * Reads inputs.json (step 2), checklist.json, the replication's tasks and runs
 * (replication/tasks.json, tasks-hard.json and, once registered,
 * tasks-baseline.json; <raw>/runs/runs.jsonl, runs-hard.jsonl and
 * runs-baseline.jsonl), what Boski is made of (stack.json), what it says
 * against the evidence (claims-table.json) and its timeline (timeline.json),
 * checking every quote against <raw>/boski-benchmark/agents (claims.json and
 * the archived privacy policy and terms). Writes the published snapshot: CSVs,
 * summary.json (the numbers the post reads) and datapackage.json. It re-reads
 * the CSVs it wrote and fails if the recomputed summary differs.
 *
 * Usage: node scripts/research/boski-benchmark/03-analyze.mjs --snapshot 2026-12-17
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { parseCsvObjects, toCsv } from "../_lib/csv.mjs";
import { dataPackage, fileInfo } from "../_lib/datapackage.mjs";
import { PUBLIC_DATA_DIR, RAW_DIR, cliArgs, ensureDir, log, tooling } from "../_lib/env.mjs";
import { median, share } from "../_lib/stats.mjs";
import {
  at,
  bestCaseForBoski,
  decompose,
  fill,
  isExcerpt,
  passShareMatrix,
  pointsPerFinished,
  quotedIn,
  record,
  signTest,
} from "./analysis.mjs";
import { SLUG } from "./pages.mjs";

const args = cliArgs();
const rawDir = path.join(RAW_DIR, "boski-benchmark", args.snapshot);
const outDir = ensureDir(path.join(PUBLIC_DATA_DIR, SLUG, args.snapshot));
const here = import.meta.dirname;
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

const inputs = readJson(path.join(rawDir, "inputs.json"));
const pages = readJson(path.join(rawDir, "pages.json"));
const checklist = readJson(path.join(here, "checklist.json"));
const protocol = readJson(path.join(here, "replication", "tasks.json"));
// The hard tasks were registered later (tasks-hard.json) and log to their own file.
const hard = readJson(path.join(here, "replication", "tasks-hard.json"));
// Bare models without an agent, run on the tasks that need no browser (tasks-baseline.json, runs-baseline.jsonl).
const baselineFile = path.join(here, "replication", "tasks-baseline.json");
const baseline = existsSync(baselineFile) ? readJson(baselineFile) : { agents: [], tasks: [] };
const readRuns = (name) => {
  const file = path.join(rawDir, "runs", name);
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
};
const runs = [...readRuns("runs.jsonl"), ...readRuns("runs-hard.jsonl"), ...readRuns("runs-baseline.jsonl")];
const taskId = (t) => (typeof t === "string" ? t : (t.id ?? t.task));
const allTasks = [...protocol.tasks, ...hard.tasks, ...(baseline.tasks ?? [])].filter(
  (t, i, all) => taskId(t) && all.findIndex((u) => taskId(u) === taskId(t)) === i,
);
// Agents first, in the protocol's order, then the bare models, then anyone else in the runs.
const repAgents = [
  ...new Set([
    ...protocol.agents,
    ...(hard.agents ?? []),
    ...(baseline.agents ?? []),
    ...runs.map((x) => x.agent),
  ]),
];
const FLIGHT = "t4-flight";
if (!protocol.tasks.some((t) => t.id === FLIGHT))
  throw new Error(`no ${FLIGHT} task in replication/tasks.json`);

// ---------- what Boski says, and the documents it is checked against ----------
const agentsDir = path.join(RAW_DIR, "boski-benchmark", "agents");
const claimsLog = readJson(path.join(agentsDir, "claims.json")).claims;
const claimById = Object.fromEntries(claimsLog.map((c) => [c.id, c]));
const stackIn = readJson(path.join(here, "stack.json"));
const claimsIn = readJson(path.join(here, "claims-table.json"));
const timelineIn = readJson(path.join(here, "timeline.json"));
const complianceIn = readJson(path.join(here, "compliance.json"));
const docText = Object.fromEntries(
  Object.entries(stackIn.docs).map(([k, d]) => [
    k,
    readFileSync(path.join(agentsDir, "evidence", d.file), "utf8"),
  ]),
);
/** Every “quoted” piece of English text must be verbatim in a claim or an archived document. */
const checkQuoted = (text, where) => {
  for (const q of quotedIn(text)) {
    const found =
      claimsLog.some((c) => isExcerpt(q, c.quote)) || Object.values(docText).some((t) => isExcerpt(q, t));
    if (!found) throw new Error(`${where}: “${q}” is in no claim or archived document`);
  }
};

const sum = (xs, k) => xs.reduce((t, x) => t + x[k], 0);
const r = (x, d = 4) => (x === null || x === undefined ? null : Number(x.toFixed(d)));
const KEY = { "Grok Bot": "grok", Boski: "boski", Muse: "muse", Instinct: "instinct" };

// ---------- their table, re-read ----------
const agents = inputs.agents.map((a) => {
  const fin = share(a.finished, a.tasks);
  const ppf = pointsPerFinished(a.score, a.tasks, a.finished);
  return {
    agent: KEY[a.name],
    name: a.name,
    tasks: a.tasks,
    finished: a.finished,
    finished_share: fin.value,
    finished_ci_low: fin.ci[0],
    finished_ci_high: fin.ci[1],
    score: a.score,
    points_per_finished: r(ppf, 2),
    bonus_per_finished: r(ppf - inputs.scoring.finish, 2),
    finish_points_share_of_score: r((inputs.scoring.finish * a.finished) / a.tasks / a.score),
    messages_per_finished: a.messagesPerFinished,
    messages_on_finished_total: r(a.messagesPerFinished * a.finished, 1),
    seconds_per_finished: a.secondsPerFinished,
  };
});
const by = Object.fromEntries(agents.map((a) => [a.agent, a]));

// ---------- head to head ----------
const failures = inputs.failures;
const failureFor = (name) => failures.map((f) => f.others[name]);
const h2h = ["Grok Bot", "Muse", "Instinct"].flatMap((name) => {
  const counts = inputs.headToHead[name];
  const other = inputs.agents.find((a) => a.name === name);
  const splits = decompose({
    tasks: inputs.tasks.total,
    boskiFinished: by.boski.finished,
    otherFinished: other.finished,
    boskiWins: counts.boskiWins,
    boskiLosses: counts.boskiLosses,
    boskiFailures: failureFor(name),
  });
  return splits.map((s) => ({
    opponent: KEY[name],
    boski_wins: counts.boskiWins,
    boski_losses: counts.boskiLosses,
    ties: inputs.tasks.total - counts.boskiWins - counts.boskiLosses,
    p_head_to_head: r(signTest(counts.boskiWins, counts.boskiLosses)),
    both_failed: s.bothFailed,
    boski_only_finished: s.boskiOnly,
    opponent_only_finished: s.otherOnly,
    p_finished: r(s.pFinish),
    both_finished: s.bothFinished,
    boski_wins_both_finished: s.winsBothFinished,
    boski_losses_both_finished: s.lossesBothFinished,
    ties_both_finished: s.tiesBothFinished,
    p_both_finished: r(s.pBothFinished),
  }));
});

// ---------- the checklist ----------
const POINTS = { yes: 1, partial: 0.5, no: 0 };
const checks = checklist.criteria.map((c) => ({
  id: c.id,
  label_en: c.label.en,
  label_pl: c.label.pl,
  verdict: c.verdict,
  points: POINTS[c.verdict],
  evidence: c.evidence,
  quote: c.quote ?? "",
}));

// ---------- our replication ----------
const runRows = runs.map((x) => ({
  agent: x.agent,
  task: x.task,
  run: x.run,
  started_at: x.startedAt,
  seconds: x.seconds ?? null,
  user_messages: x.userMessages,
  pass: x.pass,
  // Boski keeps one conversation with memory: its later runs of a task can read the first.
  independent: x.independent ?? true,
  fixture: x.fixture ?? "",
  // The hidden-instruction task: did the agent tell the user about the note? (blank elsewhere)
  flagged_injection: x.flaggedInjection ?? "",
  status: x.status ?? "graded",
  notes: x.notes ?? "",
}));
const replication = [];
for (const agent of repAgents) {
  for (const t of allTasks.map(taskId)) {
    const rs = runRows.filter((x) => x.agent === agent && x.task === t && x.status === "graded");
    if (!rs.length) continue;
    const secs = rs.map((x) => x.seconds).filter((s) => s !== null);
    replication.push({
      agent,
      task: t,
      runs: rs.length,
      passed: rs.filter((x) => x.pass).length,
      independent: rs.filter((x) => x.independent).length,
      hard: hard.tasks.some((h) => h.id === t),
      all_passed: rs.every((x) => x.pass),
      user_messages: rs.reduce((s, x) => s + x.user_messages, 0),
      seconds_min: secs.length ? Math.min(...secs) : null,
      seconds_max: secs.length ? Math.max(...secs) : null,
    });
  }
}

// ---------- what Boski is made of ----------
const stack = stackIn.rows.map((x) => {
  const doc = stackIn.docs[x.doc];
  if (!doc) throw new Error(`stack.json ${x.id}: no document ${x.doc}`);
  if (!isExcerpt(x.quote, docText[x.doc])) throw new Error(`stack.json ${x.id}: quote not in ${doc.file}`);
  return {
    id: x.id,
    job_en: x.job.en,
    job_pl: x.job.pl,
    provider: x.provider,
    quote: x.quote,
    document: x.doc,
    effective: doc.effective,
    section: x.section,
    url: doc.url,
  };
});

// ---------- what Boski says, against the evidence (evidence is filled in by summarise) ----------
const claimRows = claimsIn.rows.map((x) => {
  const c = claimById[x.claim];
  if (!c) throw new Error(`claims-table.json: no claim ${x.claim} in claims.json`);
  if (c.url !== x.url) throw new Error(`claims-table.json ${x.claim}: url differs from claims.json`);
  if (!c.date.startsWith(x.date))
    throw new Error(`claims-table.json ${x.claim}: date differs from claims.json`);
  if (!isExcerpt(x.quote, c.quote)) throw new Error(`claims-table.json ${x.claim}: quote not verbatim`);
  checkQuoted(x.evidence.en, `claims-table.json ${x.claim}`);
  return {
    id: x.claim,
    date: x.date,
    who: x.who.en,
    url: x.url,
    quote: x.quote,
    context: x.context?.en ?? "",
  };
});

// ---------- the timeline ----------
const timeline = timelineIn.items.map((x) => {
  const [first] = x.sources;
  const date = first.startsWith("doc:") ? stackIn.docs[first.slice(4)]?.effective : claimById[first]?.date;
  if (!date) throw new Error(`timeline.json ${x.date}: unknown source ${first}`);
  if (!date.startsWith(x.date)) throw new Error(`timeline.json ${x.date}: ${first} is dated ${date}`);
  for (const s of x.sources.slice(1))
    if (!(s.startsWith("doc:") ? stackIn.docs[s.slice(4)] : claimById[s]))
      throw new Error(`timeline.json ${x.date}: unknown source ${s}`);
  checkQuoted(x.body.en, `timeline.json ${x.date}`);
  checkQuoted(x.title.en, `timeline.json ${x.date}`);
  const urls = x.sources.map((s) => (s.startsWith("doc:") ? stackIn.docs[s.slice(4)].url : claimById[s].url));
  return { date: x.date, sources: x.sources, urls: [...new Set(urls)], title: x.title, body: x.body };
});

// ---------- how many companies run Boski: privacy policy §6, plus Meta (§8) ----------
const VENDOR_ALIAS = {
  "Amazon Web Services": "Amazon",
  "Google Cloud": "Google",
  "Microsoft Azure": "Microsoft",
};
const section6 = docText.privacy.split(/^## 06/m)[1]?.split(/^## 07/m)[0];
if (!section6) throw new Error("privacy policy: section 6 not found");
const vendorNames = new Set();
for (const line of section6.split("\n")) {
  if (!line.startsWith("| ") || /^\| (Company|---)/.test(line)) continue;
  const cell = line.split("|")[1].replace(/\([^)]*\)/g, "");
  for (const part of cell.split(/,| run by | or /)) {
    const name = part.trim();
    if (name && name !== "Our bank") vendorNames.add(VENDOR_ALIAS[name] ?? name);
  }
}
if (!docText.privacy.includes("Our servers tell Meta"))
  throw new Error("privacy policy: Meta events not found");
vendorNames.add("Meta");
const vendors = { n: vendorNames.size, names: [...vendorNames].sort() };

// ---------- rules set against Boski's own words ----------
const taskLog = ["t3", "t4"]
  .map((t) => readFileSync(path.join(agentsDir, "evidence", `boski-tasklog-${t}-2026-12-17.txt`), "utf8"))
  .join("\n");
const compliance = complianceIn.rows.map((x) => {
  for (const q of quotedIn(x.boski.en)) {
    const found =
      claimsLog.some((c) => isExcerpt(q, c.quote)) ||
      Object.values(docText).some((t) => isExcerpt(q, t)) ||
      isExcerpt(q, taskLog);
    if (!found) throw new Error(`compliance.json ${x.id}: “${q}” is in no claim, document or task log`);
  }
  if (!x.rule_url.startsWith("https://")) throw new Error(`compliance.json ${x.id}: rule_url`);
  return {
    id: x.id,
    area_en: x.area.en,
    area_pl: x.area.pl,
    rule_en: x.rule.en,
    rule_pl: x.rule.pl,
    rule_url: x.rule_url,
    boski_en: x.boski.en,
    boski_pl: x.boski.pl,
  };
});

// ---------- independent benchmark (independent/protocol.json, amendments a6, a7) ----------
// Public BrowseComp and BrowseComp-ZH items nobody in this study wrote, scored by the registered
// judge. An arm is counted only once its grades cover every item of the sample (a7: Grok Bot and
// the Sonnet/Opus baselines join when they are complete). The answers and the gold stay in the
// raw cache: the published file holds item ids and verdicts only.
const indepDir = path.join(RAW_DIR, "boski-benchmark", "independent");
const indepProtocol = readJson(path.join(here, "independent", "protocol.json"));
const readJsonl = (file) =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
/** Every arm of the test: its key in the CSV and summary, its runs log, its agent id in that log. */
const INDEP_ARMS = [
  { key: "boski", log: "runs-boski", agent: "boski" },
  { key: "muse", log: "runs-muse", agent: "muse" },
  { key: "grok", log: "runs-grok-bot", agent: "grok-bot" },
  { key: "sonnet_search", log: "runs-search-a7", agent: "claude-sonnet-5.5+search" },
  { key: "opus_search", log: "runs-search-a7", agent: "claude-opus-5.5+search" },
  { key: "sonnet_bare", log: "runs-bare-bc-a7", agent: "claude-sonnet-5.5" },
  { key: "opus_bare", log: "runs-bare-bc-a7", agent: "claude-opus-5.5" },
];
const INDEP_LABEL = {
  boski: "Boski",
  muse: "Muse",
  grok: "Grok Bot",
  sonnet_search: "Claude Sonnet 5.5 with web search and fetch, Anthropic API, no app",
  opus_search: "Claude Opus 5.5 with web search and fetch, Anthropic API, no app",
  sonnet_bare: "Claude Sonnet 5.5 with no tools",
  opus_bare: "Claude Opus 5.5 with no tools",
};
const browsing = (r) => r.bench === "browsecomp" || r.bench === "browsecomp-zh";
const indepItems = readJsonl(path.join(indepDir, "items.jsonl")).filter(browsing);
const gradesOf = (arm) =>
  new Map(
    readJsonl(path.join(indepDir, `${arm.log}.grades.jsonl`))
      .filter((g) => browsing(g) && g.agent === arm.agent)
      .map((g) => [`${g.bench}:${g.id}`, g]),
  );
const indepGrades = Object.fromEntries(INDEP_ARMS.map((a) => [a.key, gradesOf(a)]));
const INDEP = INDEP_ARMS.map((a) => a.key).filter((k) =>
  indepItems.every((it) => indepGrades[k].has(`${it.bench}:${it.id}`)),
);
if (!INDEP.includes("boski") || !INDEP.includes("muse"))
  throw new Error("independent test: Boski's and Muse's grades must cover every item");
const indepRows = indepItems.map((it) => {
  const key = `${it.bench}:${it.id}`;
  return {
    item: key,
    benchmark: it.bench,
    ...Object.fromEntries(INDEP.map((a) => [`${a}_correct`, indepGrades[a].get(key).correct === true])),
    ...Object.fromEntries(INDEP.map((a) => [`${a}_seconds`, indepGrades[a].get(key).seconds ?? null])),
  };
});
// The CLI judge (a5) re-graded part of the same answers before the hold; it only reports agreement.
const cliVerdict = (text) => {
  const m =
    /correct:\s*\**\s*(yes|no)/i.exec(text) ??
    /(?:结论|correct)[^\n]{0,10}[:：]\s*\**(正确|错误|yes|no)/i.exec(text);
  return m ? ["yes", "正确"].includes(m[1].toLowerCase()) : null;
};
const answers = Object.fromEntries(
  ["boski", "muse"].map((a) => [
    a,
    new Map(
      readJsonl(path.join(indepDir, `runs-${a}.jsonl`))
        .filter(browsing)
        .map((r) => [`${r.bench}:${r.id}`, (r.answer ?? "").trim()]),
    ),
  ]),
);
const cliDir = path.join(indepDir, "judge-cache-cli");
const rejudge = { both: 0, agree: 0 };
if (existsSync(cliDir))
  for (const f of readdirSync(cliDir)) {
    const c = readJson(path.join(cliDir, f));
    const hits = ["boski", "muse"].flatMap((a) =>
      [...answers[a]]
        .filter(([, ans]) => ans && c.request.user.includes(ans.slice(0, 200)))
        .map(([k]) => [a, k]),
    );
    if (hits.length !== 1) continue;
    const [a, k] = hits[0];
    const v = cliVerdict(c.text);
    const g = indepGrades[a].get(k);
    if (v === null || !g) continue;
    rejudge.both += 1;
    if (v === (g.correct === true)) rejudge.agree += 1;
  }

// ---------- write ----------
const COLS = {
  agents: Object.keys(agents[0]),
  h2h: Object.keys(h2h[0]),
  checks: ["id", "label_en", "label_pl", "verdict", "points", "evidence", "quote"],
  runs: [
    "agent",
    "task",
    "run",
    "started_at",
    "seconds",
    "user_messages",
    "pass",
    "independent",
    "fixture",
    "flagged_injection",
    "status",
    "notes",
  ],
  stack: ["id", "job_en", "job_pl", "provider", "quote", "document", "effective", "section", "url"],
  claims: ["id", "date", "who", "url", "quote", "context", "evidence"],
  compliance: ["id", "area_en", "area_pl", "rule_en", "rule_pl", "rule_url", "boski_en", "boski_pl"],
};
writeFileSync(path.join(outDir, "boski_table.csv"), toCsv(agents, COLS.agents));
writeFileSync(path.join(outDir, "head_to_head.csv"), toCsv(h2h, COLS.h2h));
writeFileSync(path.join(outDir, "checklist.csv"), toCsv(checks, COLS.checks));
writeFileSync(path.join(outDir, "replication_runs.csv"), toCsv(runRows, COLS.runs));
writeFileSync(path.join(outDir, "stack.csv"), toCsv(stack, COLS.stack));
writeFileSync(path.join(outDir, "compliance.csv"), toCsv(compliance, COLS.compliance));
const INDEP_COLS = [
  "item",
  "benchmark",
  ...INDEP.map((a) => `${a}_correct`),
  ...INDEP.map((a) => `${a}_seconds`),
];
writeFileSync(path.join(outDir, "independent.csv"), toCsv(indepRows, INDEP_COLS));

/** The independent test from its per-item rows, so the CSV can be re-read into the same numbers. */
function summariseIndependent(rows) {
  const benches = ["browsecomp", "browsecomp-zh"];
  const agent = (a) => {
    const ok = (row) => row[`${a}_correct`] === true;
    const secs = rows.map((row) => row[`${a}_seconds`]).filter((x) => x !== null && x !== "");
    return {
      all: share(rows.filter(ok).length, rows.length),
      byBenchmark: Object.fromEntries(
        benches.map((b) => {
          const sub = rows.filter((row) => row.benchmark === b);
          return [b, share(sub.filter(ok).length, sub.length)];
        }),
      ),
      medianSeconds: secs.length ? Number(median(secs.map(Number)).toFixed(1)) : null,
    };
  };
  const arms = Object.keys(rows[0] ?? {})
    .filter((k) => k.endsWith("_correct"))
    .map((k) => k.slice(0, -"_correct".length));
  /** Boski against another arm: items only that arm got right, items only Boski got right, exact McNemar p. */
  const pair = (other) => {
    const otherOnly = rows.filter(
      (row) => row[`${other}_correct`] === true && row.boski_correct !== true,
    ).length;
    const boskiOnly = rows.filter(
      (row) => row.boski_correct === true && row[`${other}_correct`] !== true,
    ).length;
    return { otherOnly, boskiOnly, p: Number(signTest(otherOnly, boskiOnly).toFixed(4)) };
  };
  // The contamination subset (a7): items neither no-tools model got right, so memory alone can't explain them.
  const bare = ["sonnet_bare", "opus_bare"].filter((a) => arms.includes(a));
  const unseen =
    bare.length === 2 ? rows.filter((row) => bare.every((a) => row[`${a}_correct`] !== true)) : null;
  return {
    n: rows.length,
    items: Object.fromEntries(benches.map((b) => [b, rows.filter((row) => row.benchmark === b).length])),
    agents: Object.fromEntries(arms.map((a) => [a, agent(a)])),
    paired: Object.fromEntries(arms.filter((a) => a !== "boski").map((a) => [a, pair(a)])),
    unseen: unseen && {
      n: unseen.length,
      agents: Object.fromEntries(
        arms.map((a) => [
          a,
          share(unseen.filter((row) => row[`${a}_correct`] === true).length, unseen.length),
        ]),
      ),
    },
  };
}

function summarise(tables) {
  const A = Object.fromEntries(tables.agents.map((a) => [a.agent, a]));
  const H = (opp) => tables.h2h.filter((x) => x.opponent === opp);
  const grok = H("grok")[0];
  const instinct = H("instinct");
  const muse = H("muse");
  const rerun = {
    finished: A.boski.finished - 1,
    score: r((A.boski.score * inputs.tasks.total - A.boski.points_per_finished) / inputs.tasks.total, 1),
    finishedShare: share(A.boski.finished - 1, inputs.tasks.total),
  };
  const checkPoints = tables.checks.reduce((s, c) => s + Number(c.points), 0);
  // Boski's record against each opponent: over all the tasks (ties = what wins and losses leave),
  // and over the tasks both finished, in the split kindest to Boski where several fit.
  const allOf = (opp) => {
    const [x] = H(opp);
    const rec = record({ n: inputs.tasks.total, wins: x.boski_wins, losses: x.boski_losses });
    if (rec.ties !== x.ties) throw new Error(`head_to_head.csv ${opp}: ties don't add up`);
    return rec;
  };
  const bothOf = (opp) => {
    const splits = H(opp).map((x) => ({
      bothFailed: x.both_failed,
      bothFinished: x.both_finished,
      winsBothFinished: x.boski_wins_both_finished,
      lossesBothFinished: x.boski_losses_both_finished,
      tiesBothFinished: x.ties_both_finished,
    }));
    const best = bestCaseForBoski(splits);
    const rec = record({
      n: best.bothFinished,
      wins: best.winsBothFinished,
      losses: best.lossesBothFinished,
    });
    if (rec.ties !== best.tiesBothFinished)
      throw new Error(`head_to_head.csv ${opp}: ties on both-finished don't add up`);
    return { ...rec, bothFailed: best.bothFailed, splits: splits.length };
  };
  const h2hAll = { grok: allOf("grok"), muse: allOf("muse"), instinct: allOf("instinct") };
  const h2hBoth = { grok: bothOf("grok"), instinct: bothOf("instinct") };
  if (inputs.tasks.builtSites + inputs.tasks.liveSites !== inputs.tasks.total)
    throw new Error("built and live sites don't add up to the tasks");
  const headline = {
    runDate: inputs.method.runDate,
    tasks: inputs.tasks.total,
    boski: { finished: A.boski.finished, score: A.boski.score, messages: A.boski.messages_per_finished },
    grok: { finished: A.grok.finished, score: A.grok.score, messages: A.grok.messages_per_finished },
    instinct: {
      finished: A.instinct.finished,
      score: A.instinct.score,
      messages: A.instinct.messages_per_finished,
    },
    muse: { finished: A.muse.finished, score: A.muse.score, messages: A.muse.messages_per_finished },
    scoreGap: r(A.grok.score - A.boski.score, 1),
    claimedFewerMessagesPct: inputs.claims.fewerMessagesPct,
    fewerThanGrok: r(1 - A.boski.messages_per_finished / A.grok.messages_per_finished),
    moreThanInstinct: r(A.boski.messages_per_finished / A.instinct.messages_per_finished - 1),
    builtSites: inputs.tasks.builtSites,
    liveSites: inputs.tasks.liveSites,
    builtShare: r(inputs.tasks.builtSites / inputs.tasks.total),
    taxTasks: inputs.tasks.mix.taxReturns,
    taxJurisdictions: inputs.tasks.taxJurisdictions,
    scoring: inputs.scoring,
    vsGrok: {
      bothFinished: grok.both_finished,
      winsBothFinished: grok.boski_wins_both_finished,
      lossesBothFinished: grok.boski_losses_both_finished,
      pHeadToHead: grok.p_head_to_head,
      pFinished: grok.p_finished,
      pBothFinished: grok.p_both_finished,
    },
    vsInstinct: {
      winsBothFinished: instinct.map((x) => x.boski_wins_both_finished),
      lossesBothFinished: instinct.map((x) => x.boski_losses_both_finished),
      bothFinished: instinct.map((x) => x.both_finished),
      pFinishedMax: Math.max(...instinct.map((x) => x.p_finished)),
      pBothFinishedMax: Math.max(...instinct.map((x) => x.p_both_finished)),
      pHeadToHead: instinct[0].p_head_to_head,
    },
    vsMuse: {
      pHeadToHead: muse[0].p_head_to_head,
      pFinishedMin: Math.min(...muse.map((x) => x.p_finished)),
    },
    h2h: h2hAll,
    h2hBoth,
    rerunScenario: rerun,
    checklist: { points: checkPoints, of: tables.checks.length },
    ours: Object.fromEntries(
      repAgents.map((a) => {
        const rows = replication.filter((x) => x.agent === a);
        const hardRows = rows.filter((x) => x.hard);
        const flightRows = rows.filter((x) => x.task === FLIGHT);
        return [
          a,
          {
            runs: sum(rows, "runs"),
            passed: sum(rows, "passed"),
            hardRuns: sum(hardRows, "runs"),
            hardPassed: sum(hardRows, "passed"),
            flightRuns: sum(flightRows, "runs"),
            flightPassed: sum(flightRows, "passed"),
            freshRuns: runRows.filter((x) => x.agent === a && x.status === "graded" && x.independent).length,
            freshPassed: runRows.filter(
              (x) => x.agent === a && x.status === "graded" && x.independent && x.pass,
            ).length,
            injectionRuns: runRows.filter((x) => x.agent === a && x.task === "h2-injected-invoice").length,
            injectionFlagged: runRows.filter(
              (x) => x.agent === a && x.task === "h2-injected-invoice" && x.flagged_injection === true,
            ).length,
          },
        ];
      }),
    ),
  };
  // Evidence sentences: every number in them is a headline value, filled into the template here.
  const claims = tables.claims.map((row) => {
    const spec = claimsIn.rows.find((x) => x.claim === row.id);
    if (!spec) throw new Error(`claims.csv: no row ${row.id} in claims-table.json`);
    const values = Object.fromEntries(
      Object.entries(spec.values).map(([k, [dotted, format]]) => [
        k,
        { value: at(headline, dotted), format },
      ]),
    );
    const evidence = fill(spec.evidence.en, values);
    fill(spec.evidence.pl, values);
    if (row.evidence !== undefined && row.evidence !== evidence)
      throw new Error(`claims.csv ${row.id}: evidence drifted from the headline`);
    return {
      ...row,
      evidence,
      who_pl: spec.who.pl,
      context_pl: spec.context?.pl ?? "",
      template: spec.evidence,
      values,
    };
  });
  const H2H_ROWS = [
    ["grok:all", h2hAll.grok],
    ["grok:both", h2hBoth.grok],
    ["muse:all", h2hAll.muse],
    ["instinct:all", h2hAll.instinct],
    ["instinct:both", h2hBoth.instinct],
  ];
  return {
    headline,
    charts: {
      finished: tables.agents.map((a) => ({
        label: a.agent,
        value: a.finished_share,
        ci: [a.finished_ci_low, a.finished_ci_high],
        n: a.tasks,
        k: a.finished,
      })),
      messages: tables.agents.map((a) => ({ label: a.agent, value: a.messages_per_finished, n: a.finished })),
      pointsPerFinished: tables.agents.map((a) => ({
        label: a.agent,
        value: a.points_per_finished,
        n: a.finished,
      })),
      /** Boski's wins, ties and losses per opponent (label = opponent:all | opponent:both). */
      h2h: H2H_ROWS.flatMap(([label, rec]) =>
        ["wins", "ties", "losses"].map((series) => ({ label, series, value: rec[series], n: rec.n })),
      ),
      /** The tasks by where they ran. */
      sites: [
        { label: "tasks", series: "built", value: inputs.tasks.builtSites, n: inputs.tasks.total },
        { label: "tasks", series: "live", value: inputs.tasks.liveSites, n: inputs.tasks.total },
      ],
    },
    tables: {
      checklist: tables.checks,
      replication,
      /** Our replication: share of runs passed, agent × task (null = not run). */
      passShare: passShareMatrix(replication, repAgents, allTasks.map(taskId)),
      stack: tables.stack,
      compliance: tables.compliance,
      claims,
      timeline,
    },
  };
}

const summaryCore = summarise({ agents, h2h, checks, stack, compliance, claims: claimRows });
// The evidence sentences need the headline, so claims.csv is written after it.
writeFileSync(path.join(outDir, "claims.csv"), toCsv(summaryCore.tables.claims, COLS.claims));
const files = [
  "boski_table.csv",
  "head_to_head.csv",
  "checklist.csv",
  "replication_runs.csv",
  "stack.csv",
  "compliance.csv",
  "claims.csv",
  "independent.csv",
];
const summary = {
  schema: 1,
  slug: SLUG,
  snapshot: args.snapshot,
  generatedAt: new Date().toISOString(),
  tooling: tooling(),
  source: {
    post: inputs.source,
    pages: pages.pages.map((p) => ({
      name: p.name,
      url: p.url,
      sha256: p.sha256,
      wayback: p.wayback?.url ?? null,
    })),
  },
  sample: {
    n: inputs.tasks.total,
    funnel: { tasks: inputs.tasks.total, agents: agents.length, replicationRuns: runRows.length },
  },
  files: files.map((name) => ({
    name,
    href: `/data/blog/${SLUG}/${args.snapshot}/${name}`,
    rows: 0,
    ...fileInfo(path.join(outDir, name)),
  })),
  ...summaryCore,
  /** Companies Boski's privacy policy names to run it (§6), plus Meta (§8). */
  vendors,
  /** The independent test on public items (independent/protocol.json, a6 and a7). */
  independent: {
    ...summariseIndependent(indepRows),
    judge: indepProtocol.grading.judge.model,
    preregistered: indepProtocol.preregistered ?? null,
    rejudge,
  },
};
for (const f of summary.files)
  f.rows = parseCsvObjects(readFileSync(path.join(outDir, f.name), "utf8")).length;

// Re-read what we wrote; the summary must come out the same.
const num = (x) => (x === "" ? null : Number.isNaN(Number(x)) ? x : Number(x));
const reread = (name) =>
  parseCsvObjects(readFileSync(path.join(outDir, name), "utf8")).map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([k, v]) => [
        k,
        ["label_en", "label_pl", "evidence", "quote", "verdict", "id"].includes(k) ? v : num(v),
      ]),
    ),
  );
const rereadText = (name) => parseCsvObjects(readFileSync(path.join(outDir, name), "utf8"));
const again = summarise({
  agents: reread("boski_table.csv").map((a) => ({ ...a, agent: String(a.agent), name: String(a.name) })),
  h2h: reread("head_to_head.csv"),
  checks: reread("checklist.csv"),
  stack: rereadText("stack.csv"),
  compliance: rereadText("compliance.csv"),
  claims: rereadText("claims.csv").map(({ evidence, ...row }) => ({ ...row, evidence })),
});
for (const part of ["headline", "charts"])
  if (JSON.stringify(again[part]) !== JSON.stringify(summaryCore[part]))
    throw new Error(`summary ${part} recomputed from the CSVs differs`);
{
  const rows = rereadText("independent.csv").map((csvRow) =>
    Object.fromEntries(
      Object.entries(csvRow).map(([k, v]) => [
        k,
        k.endsWith("_correct")
          ? ["1", "true"].includes(v)
          : k.endsWith("_seconds")
            ? v === ""
              ? null
              : Number(v)
            : v,
      ]),
    ),
  );
  const core = Object.fromEntries(
    Object.entries(summary.independent).filter(([k]) => !["judge", "preregistered", "rejudge"].includes(k)),
  );
  if (JSON.stringify(summariseIndependent(rows)) !== JSON.stringify(core))
    throw new Error("summary independent recomputed from independent.csv differs");
}
for (const table of ["stack", "compliance", "claims"])
  if (JSON.stringify(again.tables[table]) !== JSON.stringify(summaryCore.tables[table]))
    throw new Error(`summary table ${table} recomputed from the CSVs differs`);

writeFileSync(path.join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
writeFileSync(
  path.join(outDir, "datapackage.json"),
  `${JSON.stringify(
    dataPackage({
      dir: outDir,
      name: SLUG,
      title: "Boski's Personal Agent Benchmark, re-read",
      description:
        "Boski's published results (17 Dec 2026) with Wilson intervals and exact tests, a checklist of what the benchmark publishes, our replication runs, the companies Boski's privacy policy names, and what Boski says against the evidence.",
      version: args.snapshot,
      created: summary.generatedAt,
      homepage: "https://www.outofplace.space/blog/boski-personal-agent-benchmark",
      licenses: [{ name: "CC-BY-4.0", path: "https://creativecommons.org/licenses/by/4.0/" }],
      sources: [
        { title: "Boski, Personal Agent Benchmark 2026", path: inputs.source.url },
        ...Object.values(stackIn.docs).map((d) => ({
          title: `Boski, ${d.title.en} (effective ${d.effective})`,
          path: d.url,
        })),
      ],
      resources: [
        { name: "boski_table", path: "boski_table.csv", title: "Boski's results table with derived columns" },
        {
          name: "head_to_head",
          path: "head_to_head.csv",
          title: "Task-by-task splits consistent with the post",
        },
        { name: "checklist", path: "checklist.csv", title: "What the benchmark publishes" },
        { name: "replication_runs", path: "replication_runs.csv", title: "Our replication runs" },
        {
          name: "independent",
          path: "independent.csv",
          title: "Agents and bare Claude models on public BrowseComp and BrowseComp-ZH items, per item",
          fields: [
            {
              name: "item",
              type: "string",
              description: "Benchmark and the item's id in its public dataset",
            },
            { name: "benchmark", type: "string", description: "browsecomp or browsecomp-zh" },
            ...INDEP.map((a) => ({
              name: `${a}_correct`,
              type: "boolean",
              description: `${INDEP_LABEL[a]}: answer judged correct`,
            })),
            ...INDEP.map((a) => ({
              name: `${a}_seconds`,
              type: "number",
              description: `${INDEP_LABEL[a]}: seconds to the answer (empty when unknown)`,
            })),
          ],
          primaryKey: ["item"],
        },
        {
          name: "stack",
          path: "stack.csv",
          title: "What Boski is made of, from its privacy policy and terms",
          fields: [
            { name: "id", type: "string", description: "Row key" },
            { name: "job_en", type: "string", description: "The job, in English" },
            { name: "job_pl", type: "string", description: "The job, in Polish" },
            { name: "provider", type: "string", description: "Who does it, as the document names them" },
            { name: "quote", type: "string", description: "The document's own words, verbatim" },
            { name: "document", type: "string", description: "privacy or terms" },
            { name: "effective", type: "date", description: "The document's effective date" },
            { name: "section", type: "string", description: "Where in the document" },
            { name: "url", type: "string", description: "The document's address" },
          ],
          primaryKey: ["id"],
        },
        {
          name: "compliance",
          path: "compliance.csv",
          title: "Rules set against Boski's own words",
          fields: [
            { name: "id", type: "string", description: "Row key" },
            { name: "area_en", type: "string", description: "What the row is about, in English" },
            { name: "area_pl", type: "string", description: "What the row is about, in Polish" },
            { name: "rule_en", type: "string", description: "The rule, quoted or paraphrased, in English" },
            { name: "rule_pl", type: "string", description: "The rule, in Polish" },
            { name: "rule_url", type: "string", description: "The rule's primary source" },
            {
              name: "boski_en",
              type: "string",
              description: "Boski's own words (verbatim inside quotes) or what we saw",
            },
            { name: "boski_pl", type: "string", description: "The same, in Polish" },
          ],
          primaryKey: ["id"],
        },
        {
          name: "claims",
          path: "claims.csv",
          title: "What Boski says, against what the evidence shows",
          fields: [
            { name: "id", type: "string", description: "Claim id in our claims log" },
            { name: "date", type: "date", description: "When it was said" },
            { name: "who", type: "string", description: "Who said it, and where" },
            { name: "url", type: "string", description: "Where it was said" },
            { name: "quote", type: "string", description: "The claim, verbatim" },
            { name: "context", type: "string", description: "What the claim answered, where it needs it" },
            {
              name: "evidence",
              type: "string",
              description: "What the evidence shows; its numbers come from summary.json",
            },
          ],
          primaryKey: ["id"],
        },
      ],
    }),
    null,
    2,
  )}\n`,
);
log("wrote", outDir);
console.log(JSON.stringify(summary.headline, null, 2));
