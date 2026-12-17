import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import {
  at,
  bestCaseForBoski,
  binomCdfHalf,
  decompose,
  fill,
  formatEn,
  isExcerpt,
  passShareMatrix,
  pointsPerFinished,
  quotedIn,
  record,
  signTest,
} from "./analysis.mjs";

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test("binomial tails, hand-computed", () => {
  close(binomCdfHalf(1, 3), 0.5); // (1 + 3) / 8
  close(binomCdfHalf(3, 17), 834 / 131072); // 1 + 17 + 136 + 680
  close(binomCdfHalf(2, 15), 121 / 32768); // 1 + 15 + 105
});

test("sign test: symmetric, capped at 1", () => {
  assert.equal(signTest(1, 2), 1);
  assert.equal(signTest(19, 19), 1);
  close(signTest(14, 3), (2 * 834) / 131072);
  close(signTest(3, 14), signTest(14, 3));
});

test("Boski vs Grok Bot: one split fits", () => {
  // Boski failed grocery and the store (Grok finished both), flight search and bag (Grok failed both).
  const rows = decompose({
    tasks: 40,
    boskiFinished: 36,
    otherFinished: 37,
    boskiWins: 23,
    boskiLosses: 13,
    boskiFailures: [true, true, false, false],
  });
  assert.equal(rows.length, 1);
  assert.deepEqual(
    { ...rows[0], pFinish: undefined, pBothFinished: undefined },
    {
      bothFailed: 2,
      boskiOnly: 1,
      otherOnly: 2,
      bothFinished: 35,
      winsBothFinished: 22,
      lossesBothFinished: 11,
      tiesBothFinished: 2,
      pFinish: undefined,
      pBothFinished: undefined,
    },
  );
});

test("Boski vs Instinct: on tasks both finished, Instinct wins 16-5 or 17-6", () => {
  // Grocery: Instinct finished. Bag: Instinct failed. Store and flight search: not stated.
  const rows = decompose({
    tasks: 40,
    boskiFinished: 36,
    otherFinished: 25,
    boskiWins: 19,
    boskiLosses: 19,
    boskiFailures: [true, undefined, undefined, false],
  });
  assert.deepEqual(
    rows.map((r) => [r.bothFailed, r.winsBothFinished, r.lossesBothFinished, r.tiesBothFinished]),
    [
      [1, 5, 16, 1],
      [2, 6, 17, 0],
    ],
  );
});

test("points per finished task", () => {
  close(pointsPerFinished(82.1, 40, 36), 91.2222222);
  close(pointsPerFinished(58.6, 40, 25), 93.76);
});

test("head to head: ties are what wins and losses leave", () => {
  assert.deepEqual(record({ n: 40, wins: 23, losses: 13 }), { wins: 23, ties: 4, losses: 13, n: 40 });
  assert.deepEqual(record({ n: 40, wins: 19, losses: 19 }), { wins: 19, ties: 2, losses: 19, n: 40 });
  assert.deepEqual(record({ n: 23, wins: 6, losses: 17 }), { wins: 6, ties: 0, losses: 17, n: 23 });
  assert.throws(() => record({ n: 40, wins: 30, losses: 13 }), /no record fits/);
  assert.throws(() => record({ n: 40, wins: -1, losses: 13 }), /no record fits/);
  assert.throws(() => record({ n: 40, wins: 2.5, losses: 13 }), /no record fits/);
});

test("Boski vs Instinct on tasks both finished: the best case for Boski is 6-17", () => {
  const splits = decompose({
    tasks: 40,
    boskiFinished: 36,
    otherFinished: 25,
    boskiWins: 19,
    boskiLosses: 19,
    boskiFailures: [true, undefined, undefined, false],
  });
  const best = bestCaseForBoski(splits);
  assert.equal(best.bothFailed, 2);
  assert.deepEqual(
    record({ n: best.bothFinished, wins: best.winsBothFinished, losses: best.lossesBothFinished }),
    {
      wins: 6,
      ties: 0,
      losses: 17,
      n: 23,
    },
  );
  // A higher share of decided tasks won beats more wins.
  const a = { winsBothFinished: 3, lossesBothFinished: 1, bothFinished: 4 };
  const b = { winsBothFinished: 5, lossesBothFinished: 5, bothFinished: 10 };
  assert.equal(bestCaseForBoski([b, a]), a);
  assert.throws(() => bestCaseForBoski([]));
});

test("heatmap: pass share per agent and task, null where not run", () => {
  const rows = [
    { agent: "boski", task: "t1", runs: 3, passed: 3 },
    { agent: "muse", task: "t1", runs: 3, passed: 2 },
    { agent: "muse", task: "t4", runs: 3, passed: 0 },
  ];
  assert.deepEqual(passShareMatrix(rows, ["boski", "muse", "model"], ["t1", "t4"]), {
    boski: { t1: 1, t4: null },
    muse: { t1: 0.6667, t4: 0 },
    model: { t1: null, t4: null },
  });
});

test("quotes: verbatim pieces, ellipses, quote marks", () => {
  const source = 'Solves "are you human" puzzles. The puzzle and the website\'s address.';
  assert.ok(isExcerpt("Solves ‘are you human’ puzzles", source));
  assert.ok(isExcerpt("Solves “are you human” … the website’s address.", source));
  assert.ok(!isExcerpt("Solves every puzzle", source));
  assert.ok(!isExcerpt("the website’s address … Solves", source)); // pieces out of order
  assert.deepEqual(quotedIn("It says “one” and “two”, not 'three'."), ["one", "two"]);
});

test("templates: numbers come from the values, formatted as the site does", () => {
  const values = {
    a: { value: 0.2558, format: "pct" },
    b: { value: 3.2, format: "decimal" },
    c: { value: 1234, format: "int" },
  };
  assert.equal(fill("{a} fewer, {b} per task, {c} runs", values), "26% fewer, 3.2 per task, 1,234 runs");
  assert.equal(formatEn(0.0323, "pct"), "3.2%");
  assert.throws(() => fill("{missing}", values), /no value/);
  assert.equal(at({ grok: { finished: 37 } }, "grok.finished"), 37);
  assert.throws(() => at({}, "grok.finished"), /no value/);
});

const here = import.meta.dirname;
const json = (name) => JSON.parse(readFileSync(path.join(here, name), "utf8"));
const slots = (t) => [...new Set([...t.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].toSorted();

test("claims table: every slot has a value and every value a slot", () => {
  for (const row of json("claims-table.json").rows) {
    const keys = Object.keys(row.values).toSorted();
    assert.deepEqual(slots(row.evidence.en), keys, `${row.claim} en`);
    assert.deepEqual(slots(row.evidence.pl), keys, `${row.claim} pl`);
  }
});

test("Polish copy: a non-breaking space after single-letter words", () => {
  const pl = [];
  const walk = (x) => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === "object")
      for (const [k, v] of Object.entries(x)) {
        if (k === "pl") pl.push(v);
        else walk(v);
      }
  };
  for (const name of ["stack.json", "claims-table.json", "timeline.json"]) walk(json(name));
  assert.ok(pl.length > 20);
  for (const text of pl) assert.doesNotMatch(text, /(^|[\s(„])[aiouwzAIOUWZ] /u, text);
});
