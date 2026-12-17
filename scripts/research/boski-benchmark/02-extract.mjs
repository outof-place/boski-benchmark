/**
 * Step 2: Boski's published numbers, read from the saved page, never typed.
 *
 * Parses the results table and the counts its text states (head-to-head wins,
 * the task mix, the scoring rule, the time limits, the failures it describes)
 * out of the snapshot from step 1. Every pattern must match exactly once, so a
 * changed page fails loudly instead of feeding the analysis a wrong number.
 *
 * Output: .raw/research/boski-benchmark/<snapshot>/inputs.json
 *
 * Usage: node scripts/research/boski-benchmark/02-extract.mjs --snapshot 2026-12-17
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { RAW_DIR, cliArgs, log } from "../_lib/env.mjs";
import { decodeEntities } from "../_lib/html-head.mjs";

const args = cliArgs();
const dir = path.join(RAW_DIR, "boski-benchmark", args.snapshot);
const pages = JSON.parse(readFileSync(path.join(dir, "pages.json"), "utf8"));
const page = pages.pages.find((p) => p.name === "benchmark");
const html = gunzipSync(readFileSync(path.join(dir, "pages", "benchmark.html.gz"))).toString("utf8");

const text = (fragment) =>
  decodeEntities(fragment.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();

/** The page's readable text, scripts and styles dropped. */
const body = text(html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, " "));

/** Exactly one match, or stop. */
function one(re, label) {
  const all = [...body.matchAll(new RegExp(re.source, `${re.flags.replace("g", "")}g`))];
  if (all.length !== 1) throw new Error(`${label}: expected one match, found ${all.length}`);
  return all[0];
}

// ---------- the results table ----------
const tables = [...html.matchAll(/<table[\s\S]*?<\/table>/g)].map((m) => m[0]);
if (tables.length !== 1) throw new Error(`expected one table, found ${tables.length}`);
const cells = (row, tag) =>
  [...row.matchAll(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "g"))].map((c) => text(c[1]));
const rows = [...tables[0].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((r) => r[1]);
const header = cells(rows[0], "th");
const expected = [
  "Agent",
  "Tasks finished",
  "Score (0-100)",
  "Messages from the user per finished task",
  "Time per finished task",
];
if (JSON.stringify(header) !== JSON.stringify(expected))
  throw new Error(`table header changed: ${header.join(" | ")}`);

const seconds = (s) => {
  const m = /^(\d+) min (\d+) s$/.exec(s);
  if (!m) throw new Error(`time "${s}"`);
  return Number(m[1]) * 60 + Number(m[2]);
};
const agents = rows.slice(1).map((r) => {
  const [name, finished, score, messages, time] = cells(r, "td");
  const f = /^(\d+) of (\d+)$/.exec(finished);
  if (!f) throw new Error(`finished "${finished}"`);
  return {
    name,
    finished: Number(f[1]),
    tasks: Number(f[2]),
    score: Number(score),
    messagesPerFinished: Number(messages),
    secondsPerFinished: seconds(time),
  };
});
const byName = Object.fromEntries(agents.map((a) => [a.name, a]));
for (const name of ["Grok Bot", "Boski", "Muse", "Instinct"])
  if (!byName[name]) throw new Error(`no row for ${name}`);

// ---------- counts stated in the text ----------
const h2h = one(
  /Boski beat Grok Bot on (\d+) tasks and lost on (\d+)\. It beat Muse (\d+) to (\d+) and tied Instinct (\d+) to (\d+)\./,
  "head-to-head",
);
const headToHead = {
  "Grok Bot": { boskiWins: Number(h2h[1]), boskiLosses: Number(h2h[2]) },
  Muse: { boskiWins: Number(h2h[3]), boskiLosses: Number(h2h[4]) },
  Instinct: { boskiWins: Number(h2h[5]), boskiLosses: Number(h2h[6]) },
};

const mix = one(
  /marketplace shopping \((\d+)\), flights \((\d+)\), real shops and sites \((\d+)\), checkouts \((\d+)\), bills \((\d+)\), tax returns in Poland, the US and France \((\d+)\), and (\d+) more across/,
  "task mix",
);
const areas = one(/The (\d+) tasks cover (\d+) areas/, "areas");
const built = one(/Of the (\d+), (\d+) run on shops and sites we built/, "built sites");
const live = one(/The other (\d+) run on live sites/, "live sites");
const points = one(
  /A finished task earns (\d+) points, plus up to (\d+) for how little the user had to do and up to (\d+) for speed/,
  "points",
);
const limits = one(
  /each agent gets (\d+) minutes of its own time per task, or (\d+) for a tax return/,
  "limits",
);
const handoff = one(/handing them the browser to finish the job costs (three) times as much/, "handoff");
const gap = one(/scored (\d+\.\d+) points higher, a gap too small for one run to separate/, "gap");
const fewer = one(
  /Boski finished (\d+), one behind Grok Bot, with (\d+)% fewer messages/,
  "description claim",
);

/** The failures the post describes, with the sentence each fact comes from. */
const quote = (re, label) => one(re, label)[0];
const failures = [
  {
    task: "grocery order",
    boski: false,
    others: { "Grok Bot": true, Muse: true, Instinct: true },
    quote: quote(/The other three agents all finished that task\./, "grocery"),
  },
  {
    task: "real online store",
    boski: false,
    others: { "Grok Bot": true },
    quote: quote(/Grok Bot finished it in time\./, "store"),
  },
  {
    task: "real flight search",
    boski: false,
    others: { "Grok Bot": false },
    quote: quote(
      /Grok Bot failed both of these too, and none of the four agents finished the bag task\./,
      "flight + bag",
    ),
  },
  {
    task: "add a bag",
    boski: false,
    others: { "Grok Bot": false, Muse: false, Instinct: false },
    quote: null,
  },
];
failures[3].quote = failures[2].quote;

const method = {
  preRelease: quote(/Boski itself ran on a pre-release build\./, "pre-release"),
  rerun: quote(/We fixed that and ran the task again\. The results use the second run\./, "rerun"),
  dropped: quote(
    /When our test setup broke rather than the agent, we dropped that run and ran the task again\./,
    "dropped runs",
  ),
  singleRun: quote(
    /Each result is a single run, with one model playing the user and another judging\./,
    "single run",
  ),
  homeAdvantage: quote(
    /We wrote these tasks and build Boski against similar ones, which gives us a home advantage\./,
    "home advantage",
  ),
  costExcluded: quote(/Cost does not count, because credits mean different things in each product\./, "cost"),
  testCard: quote(
    /One live task ends at a real shop’s checkout, and it passes once the shop declines the test payment\./,
    "test card",
  ),
  runDate: one(/Runs of (\d+ December 2026)\./, "run date")[1],
};

const inputs = {
  source: {
    url: page.url,
    fetchedAt: page.fetchedAt,
    sha256: page.sha256,
    wayback: page.wayback?.url ?? null,
  },
  agents,
  headToHead,
  tasks: {
    total: Number(areas[1]),
    areas: Number(areas[2]),
    mix: {
      marketplace: Number(mix[1]),
      flights: Number(mix[2]),
      realShops: Number(mix[3]),
      checkouts: Number(mix[4]),
      bills: Number(mix[5]),
      taxReturns: Number(mix[6]),
      other: Number(mix[7]),
    },
    builtSites: Number(built[2]),
    liveSites: Number(live[1]),
    taxJurisdictions: 3,
  },
  scoring: {
    finish: Number(points[1]),
    ease: Number(points[2]),
    speed: Number(points[3]),
    limitMin: Number(limits[1]),
    taxLimitMin: Number(limits[2]),
    handoffMultiplier: handoff[1] === "three" ? 3 : null,
  },
  claims: { scoreGap: Number(gap[1]), fewerMessagesPct: Number(fewer[2]) },
  failures,
  method,
};
if (inputs.tasks.builtSites + inputs.tasks.liveSites !== inputs.tasks.total)
  throw new Error("built + live ≠ total");
if (Object.values(inputs.tasks.mix).reduce((a, b) => a + b, 0) !== inputs.tasks.total)
  throw new Error("mix ≠ total");

writeFileSync(path.join(dir, "inputs.json"), `${JSON.stringify(inputs, null, 2)}\n`);
log("wrote inputs.json:", agents.map((a) => `${a.name} ${a.finished}/${a.tasks}`).join(", "));
