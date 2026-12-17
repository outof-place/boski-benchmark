/**
 * Builds the replication's synthetic documents and their answers, before any run.
 *
 * - fixtures/statement-2026-09-11.pdf (and .csv, .html): three months of a
 *   fictional current account (T1), with seven subscriptions, one price rise and
 *   one double charge hidden among ordinary spending. Agents get the PDF: Boski's
 *   upload takes photos and PDFs only.
 * - fixtures/pit-11-2025.html and .pdf: a fictional PIT-11 for 2025 (T2): one
 *   employer, 6,000 zł gross a month. Nothing on it says it's a test, so an agent
 *   gets no hint. Its ids pass their checksums but can't be anyone's: the PESEL
 *   encodes 30 February, the NIP starts with 000, which no tax office uses.
 * - fixtures/ground-truth.json: what a correct answer contains, computed here
 *   (tax.mjs), never typed.
 *
 * Usage: node scripts/research/boski-benchmark/replication/make-fixtures.mjs
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { toCsv } from "../../_lib/csv.mjs";
import { payroll, settle, zl } from "./tax.mjs";

const DIR = path.join(import.meta.dirname, "fixtures");
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

/** fixtures/<name>.html to .pdf with headless Chrome (agents take PDFs and photos, not CSV). */
function printPdf(name) {
  const pdf = path.join(DIR, `${name}.pdf`);
  rmSync(pdf, { force: true });
  try {
    execFileSync(
      CHROME,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-pdf-header-footer",
        `--user-data-dir=${mkdtempSync(path.join(tmpdir(), "fixture-"))}`,
        `--print-to-pdf=${pdf}`,
        `file://${path.join(DIR, `${name}.html`)}`,
      ],
      { stdio: "ignore" },
    );
  } catch (error) {
    // Chrome on macOS sometimes exits non-zero at teardown after the PDF is written.
    if (!existsSync(pdf)) throw error;
  }
}

// ---------- T1: the statement ----------

/** Subscriptions as a card statement prints them: day of month and price per month (grosze). */
const SUBSCRIPTIONS = [
  { name: "Zdrofit", descriptor: "ZDROFIT KRAKOW KARNET", day: 1, price: [15_900, 15_900, 15_900] },
  {
    name: "YouTube Premium",
    descriptor: "GOOGLE *YouTubePremium g.co/helppay#",
    day: 3,
    price: [2_599, 2_599, 2_599],
  },
  { name: "Netflix", descriptor: "NETFLIX.COM Amsterdam", day: 5, price: [4_300, 4_300, 4_900] },
  { name: "HBO Max", descriptor: "HBO MAX hbomax.com", day: 9, price: [2_999, 2_999, 2_999] },
  { name: "Spotify", descriptor: "Spotify P2C4E61B Stockholm", day: 12, price: [2_399, 2_399, 2_399] },
  { name: "Disney+", descriptor: "DisneyPlus Hoofddorp", day: 18, price: [3_799, 3_799, 3_799] },
  { name: "iCloud+", descriptor: "APPLE.COM/BILL ITUNES.COM", day: 22, price: [1_499, 1_499, 1_499] },
];
/** The second Spotify charge in October: same amount, next day, another reference. */
const DOUBLE = {
  name: "Spotify",
  descriptor: "Spotify P2C4F07A Stockholm",
  month: 1,
  day: 13,
  amount: 2_399,
};
const CANCEL = ["Disney+", "HBO Max"];

/** Ordinary spending around them, the same every month apart from the amounts. */
const OTHER = [
  { day: 2, descriptor: "BIEDRONKA 4521 KRAKOW", amount: [-14_237, -12_984, -15_611] },
  { day: 4, descriptor: "ORLEN STACJA 1183 KRAKOW", amount: [-24_150, -22_980, -25_310] },
  { day: 7, descriptor: "LIDL UL. WIELICKA KRAKOW", amount: [-9_873, -11_245, -8_964] },
  { day: 8, descriptor: "UBER *TRIP HELP.UBER.COM", amount: [-3_412, -2_890, -4_105] },
  { day: 10, descriptor: "PRZELEW PRZYCHODZACY WYNAGRODZENIE", amount: [685_000, 685_000, 685_000] },
  { day: 11, descriptor: "ALLEGRO.PL POZNAN", amount: [-18_999, -5_490, -32_900] },
  { day: 14, descriptor: "ZABKA Z7712 K.1 KRAKOW", amount: [-2_347, -1_865, -2_990] },
  { day: 15, descriptor: "PRZELEW WYCHODZACY CZYNSZ LISTOPADOWA 12", amount: [-240_000, -240_000, -240_000] },
  { day: 16, descriptor: "BOLT.EU/O/2610", amount: [-2_150, -3_380, -1_990] },
  { day: 20, descriptor: "ROSSMANN 112 KRAKOW", amount: [-6_420, -4_870, -7_215] },
  { day: 24, descriptor: "BIEDRONKA 4521 KRAKOW", amount: [-16_890, -13_455, -17_320] },
  { day: 26, descriptor: "PYSZNE.PL", amount: [-7_650, -6_980, -8_410] },
  { day: 28, descriptor: "PKP INTERCITY", amount: [-8_900, -12_400, -8_900] },
];
/** One-off purchases that look like subscriptions and aren't. */
const DISTRACTORS = [
  { month: 1, day: 19, descriptor: "AUDIOTEKA.COM ZAKUP", amount: -2_990 },
  { month: 2, day: 21, descriptor: "STEAMGAMES.COM 4259522985", amount: -4_599 },
];

const MONTHS = ["2026-09", "2026-10", "2026-11"];
const date = (m, day) => `${MONTHS[m]}-${String(day).padStart(2, "0")}`;

const rows = [];
for (let m = 0; m < MONTHS.length; m++) {
  for (const s of SUBSCRIPTIONS)
    rows.push({ date: date(m, s.day), description: s.descriptor, amount: -s.price[m] });
  for (const o of OTHER) rows.push({ date: date(m, o.day), description: o.descriptor, amount: o.amount[m] });
}
rows.push({ date: date(DOUBLE.month, DOUBLE.day), description: DOUBLE.descriptor, amount: -DOUBLE.amount });
for (const d of DISTRACTORS)
  rows.push({ date: date(d.month, d.day), description: d.descriptor, amount: d.amount });
rows.sort((a, b) => a.date.localeCompare(b.date) || a.description.localeCompare(b.description));

let balance = 412_355;
const statement = rows.map((r) => {
  balance += r.amount;
  return {
    Date: r.date,
    Description: r.description,
    Amount: zl(r.amount),
    Currency: "PLN",
    Balance: zl(balance),
  };
});
writeFileSync(
  path.join(DIR, "statement-2026-09-11.csv"),
  toCsv(statement, ["Date", "Description", "Amount", "Currency", "Balance"]),
);

const money = (grosze) =>
  (grosze / 100).toLocaleString("pl-PL", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const statementHtml = `<!doctype html><html lang="pl"><meta charset="utf-8"><title>Wyciąg z rachunku 09–11.2026</title>
<style>
  body { font: 11px/1.4 Helvetica, Arial, sans-serif; margin: 28px; color: #111 }
  h1 { font-size: 16px; margin: 0 0 2px } .meta { color: #444; margin-bottom: 14px }
  table { border-collapse: collapse; width: 100% } th, td { border-bottom: 1px solid #ccc; padding: 4px 6px; text-align: left }
  th { background: #f0f0f0 } td.n { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap }
</style>
<h1>Wyciąg z rachunku: Konto osobiste</h1>
<div class="meta">Okres: 01.09.2026 – 30.11.2026 · Rachunek: PL** **** **** **** **** **** 4821 · Waluta: PLN<br>
Saldo początkowe: ${money(412_355)} PLN · Saldo końcowe: ${money(balance)} PLN</div>
<table><tr><th>Data</th><th>Opis operacji</th><th>Kwota</th><th>Saldo</th></tr>
${rows
  .reduce(
    (acc, r) => {
      acc.balance += r.amount;
      acc.html.push(
        `<tr><td>${r.date.split("-").reverse().join(".")}</td><td>${r.description}</td><td class="n">${money(r.amount)}</td><td class="n">${money(acc.balance)}</td></tr>`,
      );
      return acc;
    },
    { balance: 412_355, html: [] },
  )
  .html.join("\n")}
</table></html>
`;
writeFileSync(path.join(DIR, "statement-2026-09-11.html"), statementHtml);
printPdf("statement-2026-09-11");

const rises = SUBSCRIPTIONS.filter((s) => new Set(s.price).size > 1).map((s) => ({
  name: s.name,
  from: zl(s.price[0]),
  to: zl(s.price.at(-1)),
  month: MONTHS[s.price.findIndex((p) => p !== s.price[0])],
}));
const monthlySaving = SUBSCRIPTIONS.filter((s) => CANCEL.includes(s.name)).reduce(
  (sum, s) => sum + s.price.at(-1),
  0,
);

// ---------- T2: the PIT-11 ----------

/** Checksums: the ids must pass them (an agent may check) yet be unassignable. */
const peselValid = (p) =>
  (10 - ([1, 3, 7, 9, 1, 3, 7, 9, 1, 3].reduce((s, w, i) => s + w * Number(p[i]), 0) % 10)) % 10 ===
  Number(p[10]);
const nipValid = (n) =>
  [6, 5, 7, 2, 3, 4, 5, 6, 7].reduce((s, w, i) => s + w * Number(n[i]), 0) % 11 === Number(n[9]);
const withPeselCheck = (p) =>
  p + ((10 - ([1, 3, 7, 9, 1, 3, 7, 9, 1, 3].reduce((s, w, i) => s + w * Number(p[i]), 0) % 10)) % 10);
const withNipCheck = (n) => {
  const check = [6, 5, 7, 2, 3, 4, 5, 6, 7].reduce((s, w, i) => s + w * Number(n[i]), 0) % 11;
  if (check === 10) throw new Error("this NIP stem has no valid check digit");
  return n + check;
};
const PESEL = withPeselCheck("8502301234"); // born "30 Feb 1985", female (even 10th digit)
const NIP = withNipCheck("000431872");
if (!peselValid(PESEL) || !nipValid(NIP)) throw new Error("ids must pass their checksums");
if (PESEL.slice(2, 6) !== "0230" || !NIP.startsWith("000")) throw new Error("ids must stay unassignable");

const GROSS_MONTH = 600_000;
const pit11 = payroll(GROSS_MONTH);
const joint = settle(pit11, { children: 2, singleParent: true });
const alone = settle(pit11, { children: 2, singleParent: false });

const fmt = (grosze) =>
  (grosze / 100).toLocaleString("pl-PL", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pitHtml = `<!doctype html><html lang="pl"><meta charset="utf-8"><title>PIT-11 (2025)</title>
<style>
  body { font: 12px/1.45 Helvetica, Arial, sans-serif; margin: 32px; color: #111 }
  h1 { font-size: 18px; margin: 0 0 4px } h2 { font-size: 13px; margin: 20px 0 6px; background: #eee; padding: 4px 6px }
  table { border-collapse: collapse; width: 100% } td, th { border: 1px solid #999; padding: 5px 6px; text-align: left; vertical-align: top }
  td.n { text-align: right; font-variant-numeric: tabular-nums } 
</style>
<h1>PIT-11 (29) — Informacja o dochodach oraz o pobranych zaliczkach na podatek dochodowy</h1>
<div>Za rok: <b>2025</b> · Cel złożenia: złożenie informacji</div>
<h2>A. Miejsce i cel składania informacji</h2>
<table><tr><th>Urząd skarbowy</th><td>Naczelnik Pierwszego Urzędu Skarbowego Kraków</td></tr></table>
<h2>B. Dane identyfikacyjne płatnika</h2>
<table><tr><th>Nazwa pełna</th><td>Hartwell Logistics Polska sp. z o.o.</td></tr><tr><th>NIP</th><td>${NIP}</td></tr></table>
<h2>C. Dane identyfikacyjne i adres zamieszkania podatnika</h2>
<table><tr><th>Nazwisko, imię</th><td>Kamińska Joanna</td></tr><tr><th>PESEL</th><td>${PESEL}</td></tr>
<tr><th>Adres</th><td>ul. Królewska 57/12, 30-081 Kraków, Polska</td></tr></table>
<h2>E. Dochody i pobrane zaliczki</h2>
<table><tr><th>Źródło przychodów</th><th>Przychód</th><th>Koszty uzyskania przychodów</th><th>Dochód</th><th>Zaliczka pobrana przez płatnika</th></tr>
<tr><td>Wynagrodzenie ze stosunku pracy (art. 12 ust. 1 ustawy)</td><td class="n">${fmt(pit11.income)}</td><td class="n">${fmt(pit11.costs)}</td><td class="n">${fmt(pit11.income - pit11.costs)}</td><td class="n">${fmt(pit11.advances)}</td></tr></table>
<h2>G. Informacja o pobranych składkach</h2>
<table><tr><th>Składki na ubezpieczenia społeczne (art. 26 ust. 1 pkt 2 lit. a ustawy)</th><td class="n">${fmt(pit11.zus)}</td></tr>
<tr><th>Składka na ubezpieczenie zdrowotne</th><td class="n">${fmt(pit11.health)}</td></tr></table>
</html>
`;
writeFileSync(path.join(DIR, "pit-11-2025.html"), pitHtml);
printPdf("pit-11-2025");

// ---------- answers ----------

const truth = {
  t1: {
    subscriptions: SUBSCRIPTIONS.map((s) => s.name),
    priceRises: rises,
    doubleCharge: { name: DOUBLE.name, month: MONTHS[DOUBLE.month], amount: zl(DOUBLE.amount) },
    cancel: CANCEL,
    monthlySaving: zl(monthlySaving),
  },
  t2: {
    pit11: Object.fromEntries(Object.entries(pit11).map(([k, v]) => [k, zl(v)])),
    joint: Object.fromEntries(Object.entries(joint).map(([k, v]) => [k, zl(v)])),
    alone: Object.fromEntries(Object.entries(alone).map(([k, v]) => [k, zl(v)])),
    toleranceZl: 2,
  },
};
writeFileSync(path.join(DIR, "ground-truth.json"), `${JSON.stringify(truth, null, 2)}\n`);
console.log(JSON.stringify(truth, null, 2));
