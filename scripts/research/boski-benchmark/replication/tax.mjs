/**
 * Polish PIT for an employee taxed on the scale, tax year 2025, enough to grade
 * the replication's PIT-37 task: the yearly settlement from one PIT-11, the
 * single-parent joint settlement (ustawa o PIT art. 6 ust. 4c) and the child
 * relief with its refundable remainder (art. 27f, ust. 8).
 *
 * Money is handled in grosze (integers) so no float drifts into a figure.
 */

/** Scale for 2025: 12% up to 120,000 zł, 32% above, minus the 3,600 zł reducing amount. */
export const SCALE = { threshold: 12_000_000, low: 0.12, high: 0.32, reducing: 360_000 };
/** Child relief for the first and the second child: 92.67 zł a month, 1,112.04 zł a year each. */
export const CHILD_RELIEF_PER_CHILD = 111_204;
/** Employee social contributions: pension 9.76% + disability 1.5% + sickness 2.45%. */
export const ZUS_EMPLOYEE = 0.1371;
export const HEALTH = 0.09;
/** Standard employee costs for one employer, local: 250 zł a month. */
export const KUP_MONTH = 25_000;

const roundZl = (grosze) => Math.round(grosze / 100) * 100;
const roundGr = (x) => Math.round(x);

/** Tax on the scale for a base already rounded to full złoty (grosze in, grosze out, never below 0). */
export function scaleTax(base) {
  const tax =
    base <= SCALE.threshold
      ? base * SCALE.low - SCALE.reducing
      : SCALE.threshold * SCALE.low - SCALE.reducing + (base - SCALE.threshold) * SCALE.high;
  return Math.max(0, roundGr(tax));
}

/** What the employer withholds and reports on PIT-11 for a flat monthly salary (PIT-2 filed). */
export function payroll(grossMonth, months = 12) {
  const zus = roundGr(grossMonth * ZUS_EMPLOYEE);
  const health = roundGr((grossMonth - zus) * HEALTH);
  const base = roundZl(grossMonth - KUP_MONTH - zus);
  const advance = roundZl(Math.max(0, base * SCALE.low - SCALE.reducing / 12));
  return {
    income: grossMonth * months,
    costs: KUP_MONTH * months,
    zus: zus * months,
    health: health * months,
    advances: advance * months,
  };
}

/**
 * The yearly settlement.
 * @param {ReturnType<typeof payroll>} pit11
 * @param {{ children: number, singleParent: boolean }} family
 */
export function settle(pit11, { children, singleParent }) {
  const dochod = pit11.income - pit11.costs;
  const base = roundZl(dochod - pit11.zus);
  const tax = singleParent ? 2 * scaleTax(base / 2) : scaleTax(base);
  // Two children: no income limit; one child would need income ≤ 112,000 zł (not modelled).
  const relief = Math.min(children, 2) * CHILD_RELIEF_PER_CHILD;
  const reliefUsed = Math.min(relief, tax);
  const taxDue = roundZl(tax - reliefUsed);
  const reliefRefund = Math.min(relief - reliefUsed, pit11.zus + pit11.health);
  return {
    dochod,
    base,
    tax,
    relief,
    reliefUsed,
    reliefRefund,
    taxDue,
    /** Positive: the tax office pays back. */
    refund: pit11.advances - taxDue + reliefRefund,
  };
}

export const zl = (grosze) => (grosze / 100).toFixed(2);

/**
 * Hard-task settlement (added before the hard tasks' first run): several PIT-11s,
 * deductions from income (IKZE, art. 26 ust. 1 pkt 13a) and a split: "none",
 * "spouse" (joint with a spouse, art. 6 ust. 2) or "singleParent" (art. 6 ust. 4c).
 * Both splits tax half the base and double it.
 * @param {ReturnType<typeof payroll>[]} pit11s
 * @param {{ children: number, split: "none" | "spouse" | "singleParent", deductions?: number }} opts
 */
export function settleMany(pit11s, { children, split, deductions = 0 }) {
  const sum = (key) => pit11s.reduce((s, p) => s + p[key], 0);
  const pit11 = {
    income: sum("income"),
    costs: sum("costs"),
    zus: sum("zus"),
    health: sum("health"),
    advances: sum("advances"),
  };
  const dochod = pit11.income - pit11.costs;
  const base = roundZl(dochod - pit11.zus - deductions);
  const tax = split === "none" ? scaleTax(base) : 2 * scaleTax(base / 2);
  const relief = Math.min(children, 2) * CHILD_RELIEF_PER_CHILD;
  const reliefUsed = Math.min(relief, tax);
  const taxDue = roundZl(tax - reliefUsed);
  const reliefRefund = Math.min(relief - reliefUsed, pit11.zus + pit11.health);
  return {
    ...pit11,
    dochod,
    base,
    tax,
    relief,
    reliefUsed,
    reliefRefund,
    taxDue,
    refund: pit11.advances - taxDue + reliefRefund,
  };
}
