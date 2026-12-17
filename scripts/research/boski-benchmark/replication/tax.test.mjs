import assert from "node:assert/strict";
import { test } from "node:test";

import { payroll, scaleTax, settle } from "./tax.mjs";

test("scale tax: reducing amount, never negative, second bracket", () => {
  assert.equal(scaleTax(3_000_000), 0); // 30,000 zł: 3,600 − 3,600
  assert.equal(scaleTax(5_912_900), 349_548); // 7,095.48 − 3,600
  assert.equal(scaleTax(13_000_000), 1_400_000); // 10,800 + 3,200
});

test("payroll for 6,000 zł a month, hand-computed", () => {
  const p = payroll(600_000);
  assert.equal(p.zus, 987_120); // 822.60 × 12
  assert.equal(p.health, 559_164); // 465.97 × 12
  assert.equal(p.advances, 349_200); // 291 × 12
});

test("single mother of two: joint settlement zeroes the tax, relief comes back whole", () => {
  const s = settle(payroll(600_000), { children: 2, singleParent: true });
  assert.equal(s.base, 5_912_900);
  assert.equal(s.tax, 0);
  assert.equal(s.relief, 222_408);
  assert.equal(s.reliefRefund, 222_408);
  assert.equal(s.refund, 571_608); // 3,492 + 2,224.08
});

test("the same return filed alone loses about 3,495 zł", () => {
  const s = settle(payroll(600_000), { children: 2, singleParent: false });
  assert.equal(s.tax, 349_548);
  assert.equal(s.taxDue, 127_100); // 1,271.40 → 1,271
  assert.equal(s.refund, 222_100);
});
