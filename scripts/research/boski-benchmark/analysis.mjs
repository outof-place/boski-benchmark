/**
 * Pure functions behind the reanalysis of Boski's benchmark: exact tests on
 * small counts and the task-by-task decomposition that Boski's head-to-head
 * counts, its table and the failures it describes pin down.
 */

/** log C(n, k) */
function logChoose(n, k) {
  let s = 0;
  for (let i = 1; i <= k; i++) s += Math.log(n - k + i) - Math.log(i);
  return s;
}

/** P(X ≤ k) for X ~ Binomial(n, 1/2). */
export function binomCdfHalf(k, n) {
  let p = 0;
  for (let i = 0; i <= k; i++) p += Math.exp(logChoose(n, i) - n * Math.LN2);
  return Math.min(1, p);
}

/**
 * Exact two-sided sign test (and McNemar's exact test on discordant pairs):
 * a wins against b losses, ties dropped.
 */
export function signTest(a, b) {
  const n = a + b;
  if (n === 0) return 1;
  return Math.min(1, 2 * binomCdfHalf(Math.min(a, b), n));
}

/**
 * Every task split four ways between Boski and one opponent, consistent with
 * what the post states:
 * - tasks, Boski's and the opponent's finished counts (the table);
 * - Boski's wins and losses against the opponent (the head-to-head sentence),
 *   counting a finished task against an unfinished one as a win, because an
 *   unfinished task "earns nothing", and the rest as ties;
 * - the tasks Boski failed, with the opponent's result where the post gives it.
 *
 * Returns one row per value of `bothFailed` (tasks neither finished) that keeps
 * every count whole and non-negative.
 *
 * @param {{ tasks: number, boskiFinished: number, otherFinished: number,
 *   boskiWins: number, boskiLosses: number,
 *   boskiFailures: (boolean | undefined)[] }} input
 *   boskiFailures: for each task Boski failed, whether the opponent finished it
 *   (true / false), or undefined where the post doesn't say.
 */
export function decompose({ tasks, boskiFinished, otherFinished, boskiWins, boskiLosses, boskiFailures }) {
  const boskiFailed = tasks - boskiFinished;
  const otherFailed = tasks - otherFinished;
  if (boskiFailures.length !== boskiFailed) throw new Error("one entry per task Boski failed");
  const knownBoth = boskiFailures.filter((f) => f === false).length;
  const unknown = boskiFailures.filter((f) => f === undefined).length;
  const out = [];
  for (let both = knownBoth; both <= knownBoth + unknown; both++) {
    const otherOnly = boskiFailed - both; // Boski failed, opponent finished
    const boskiOnly = otherFailed - both; // opponent failed, Boski finished
    const bothFinished = tasks - both - otherOnly - boskiOnly;
    const winsBothFinished = boskiWins - boskiOnly;
    const lossesBothFinished = boskiLosses - otherOnly;
    const tiesBothFinished = bothFinished - winsBothFinished - lossesBothFinished;
    const counts = [
      otherOnly,
      boskiOnly,
      bothFinished,
      winsBothFinished,
      lossesBothFinished,
      tiesBothFinished,
    ];
    if (counts.some((c) => c < 0 || !Number.isInteger(c))) continue;
    out.push({
      bothFailed: both,
      boskiOnly,
      otherOnly,
      bothFinished,
      winsBothFinished,
      lossesBothFinished,
      tiesBothFinished,
      pFinish: signTest(boskiOnly, otherOnly),
      pBothFinished: signTest(winsBothFinished, lossesBothFinished),
    });
  }
  if (!out.length) throw new Error("no split fits the stated counts");
  return out;
}

/** Average points of a finished task, from the overall average (unfinished tasks score 0). */
export const pointsPerFinished = (score, tasks, finished) => (score * tasks) / finished;

/**
 * A head-to-head record over `n` tasks: the ties are what the wins and losses
 * leave. Throws when the counts can't all be whole and non-negative.
 *
 * @param {{ n: number, wins: number, losses: number }} counts
 */
export function record({ n, wins, losses }) {
  const ties = n - wins - losses;
  if (![n, wins, losses].every(Number.isInteger) || wins < 0 || losses < 0 || ties < 0)
    throw new Error(`no record fits ${wins} wins and ${losses} losses in ${n} tasks`);
  return { wins, ties, losses, n };
}

/**
 * Of the splits `decompose` leaves (rows with winsBothFinished,
 * lossesBothFinished, bothFinished), the one kindest to Boski: the highest
 * share of the decided tasks won, then the most tasks both finished.
 */
const wonShare = (s) => {
  const decided = s.winsBothFinished + s.lossesBothFinished;
  return decided ? s.winsBothFinished / decided : 0.5;
};

export function bestCaseForBoski(splits) {
  if (!splits.length) throw new Error("no split to choose from");
  return splits.reduce((best, s) =>
    wonShare(s) > wonShare(best) || (wonShare(s) === wonShare(best) && s.bothFinished > best.bothFinished)
      ? s
      : best,
  );
}

/**
 * Pass share per agent and task, from rows of { agent, task, runs, passed }:
 * `null` where the agent never ran the task.
 *
 * @param {{ agent: string, task: string, runs: number, passed: number }[]} rows
 * @param {string[]} agents
 * @param {string[]} tasks
 * @returns {Record<string, Record<string, number | null>>}
 */
export function passShareMatrix(rows, agents, tasks) {
  return Object.fromEntries(
    agents.map((a) => [
      a,
      Object.fromEntries(
        tasks.map((t) => {
          const row = rows.find((x) => x.agent === a && x.task === t);
          return [t, row && row.runs > 0 ? Number((row.passed / row.runs).toFixed(4)) : null];
        }),
      ),
    ]),
  );
}

/**
 * Quote marks and apostrophes, straight or curly, single or double, compare
 * equal (a quote nested in a quote turns single); runs of whitespace are one space.
 */
const normalize = (s) =>
  s
    .replaceAll(/[‘’‚'“”„"]/g, "'")
    .replaceAll(/\s+/g, " ")
    .trim();

/**
 * Whether `excerpt` is a verbatim piece of `source`: an ellipsis (… or ...)
 * stands for left-out text, and the pieces must appear in order.
 */
export function isExcerpt(excerpt, source) {
  const text = normalize(source);
  let from = 0;
  for (const part of normalize(excerpt).split(/\s*(?:…|\.\.\.)\s*/)) {
    if (!part) continue;
    const found = text.indexOf(part, from);
    if (found < 0) return false;
    from = found + part.length;
  }
  return true;
}

/** The text between curly double quotes (“…”) in `text`. */
export const quotedIn = (text) => [...text.matchAll(/“([^”]+)”/g)].map((m) => m[1]);

/**
 * English numbers as lib/format.ts writes them (en-GB), for the CSVs: `int`,
 * `decimal` (one digit) and `pct` (a fraction; one digit under 10%).
 */
export function formatEn(value, format = "decimal") {
  const nf = (options) => new Intl.NumberFormat("en-GB", options).format(value);
  if (format === "int") return nf({ maximumFractionDigits: 0 });
  if (format === "pct") return nf({ style: "percent", maximumFractionDigits: Math.abs(value) < 0.1 ? 1 : 0 });
  return nf({ maximumFractionDigits: 1 });
}

/**
 * Fill `{name}` slots in a template. `values` maps each name to { value, format };
 * a slot without a value throws, so a template can't print a stale number.
 */
export function fill(template, values, format = formatEn) {
  return template.replaceAll(/\{(\w+)\}/g, (_, name) => {
    const v = values[name];
    if (!v || typeof v.value !== "number") throw new Error(`no value for {${name}} in "${template}"`);
    return format(v.value, v.format);
  });
}

/** The value at a dotted path ("grok.finished") of an object; throws when absent. */
export function at(obj, dotted) {
  const v = dotted.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
  if (v === undefined) throw new Error(`no value at ${dotted}`);
  return v;
}
