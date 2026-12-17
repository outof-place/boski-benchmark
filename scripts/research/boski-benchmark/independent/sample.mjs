/**
 * Draws the independent benchmark sample described in protocol.json: fetches
 * each benchmark's official data (cached), decrypts BrowseComp and
 * BrowseComp-ZH as their authors' scripts do, applies the filters, draws the
 * seeded sample and interleaves it into the run order.
 *
 *   node sample.mjs           write the raw files and protocol.json's `sample` (ids and hashes only)
 *   node sample.mjs --check   redraw from the cache and fail if protocol.json's `sample` differs
 *
 * Questions and gold answers never enter the repository: they go to RAW
 * (gold.json, items.jsonl, cache/). A sample already in protocol.json is never
 * redrawn silently: a different draw is an error.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseCsvObjects } from "../../_lib/csv.mjs";
import { shuffle } from "../../_lib/stats.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const PROTOCOL = join(here, "protocol.json");
export const RAW = join(
  process.env.RESEARCH_RAW_DIR ?? join(homedir(), "Documents/outofplace-raw-local/research"),
  "boski-benchmark/independent",
);
const CACHE = join(RAW, "cache");

const protocol = JSON.parse(readFileSync(PROTOCOL, "utf8"));
const bench = (id) => protocol.benchmarks.find((b) => b.id === id);
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const check = process.argv.includes("--check");

function fail(message) {
  throw new Error(message);
}

/** XOR with the SHA-256 of the password, repeated (browsecomp_eval.py, browsecomp-zh-decrypt.py). */
export function decrypt(ciphertextB64, password) {
  const encrypted = Buffer.from(ciphertextB64, "base64");
  const key = createHash("sha256").update(password).digest();
  const out = Buffer.alloc(encrypted.length);
  for (let i = 0; i < encrypted.length; i++) out[i] = encrypted[i] ^ key[i % key.length];
  const text = out.toString("utf8");
  if (text.includes("\uFFFD")) fail("decryption produced invalid UTF-8");
  return text;
}

/* oxlint-disable no-await-in-loop -- pages of one dataset are fetched one after another */
async function download(url, file) {
  if (existsSync(file)) return readFileSync(file);
  if (check) fail(`${file} is not cached; run without --check first`);
  const res = await fetch(url);
  if (!res.ok) fail(`${url}: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
  return bytes;
}

/** Every row of one config/split through the datasets-server, after checking the repo's revision. */
async function hfRows(dataset, config, split, revision) {
  const file = join(CACHE, `${dataset.replace("/", "__")}--${config}--${split}.json`);
  if (existsSync(file)) {
    const cached = JSON.parse(readFileSync(file, "utf8"));
    if (cached.revision !== revision)
      fail(`${file} was fetched at ${cached.revision}, protocol pins ${revision}`);
    return cached.rows;
  }
  if (check) fail(`${file} is not cached; run without --check first`);
  const info = await (await fetch(`https://huggingface.co/api/datasets/${dataset}`)).json();
  if (info.sha !== revision) fail(`${dataset} is at ${info.sha} now, protocol pins ${revision}`);
  const rows = [];
  for (let offset = 0, total = Infinity; offset < total; offset += 100) {
    const url = `https://datasets-server.huggingface.co/rows?${new URLSearchParams({
      dataset,
      config,
      split,
      offset: String(offset),
      length: "100",
    })}`;
    const res = await fetch(url);
    if (!res.ok) fail(`${url}: HTTP ${res.status}`);
    const page = await res.json();
    if (page.rows.some((r) => r.truncated_cells?.length)) fail(`${url}: truncated cells`);
    total = page.num_rows_total;
    rows.push(...page.rows.map((r) => ({ row_idx: r.row_idx, ...r.row })));
  }
  rows.sort((a, b) => a.row_idx - b.row_idx);
  if (rows.some((r, i) => r.row_idx !== i)) fail(`${dataset} ${config}: row_idx not contiguous`);
  mkdirSync(CACHE, { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({ dataset, config, split, revision, fetchedAt: new Date().toISOString(), rows }),
  );
  return rows;
}
/* oxlint-enable no-await-in-loop */

/** One pass, like str.format: a placeholder inside a filled-in value stays as it is. */
const fill = (template, values) =>
  template.replace(/\{(\w+)\}/g, (match, key) => (Object.hasOwn(values, key) ? values[key] : match));

async function browsecomp() {
  const b = bench("browsecomp");
  const bytes = await download(b.data, join(CACHE, "browse_comp_test_set.csv"));
  if (sha256(bytes) !== b.source.sha256) fail(`BrowseComp CSV changed (sha256 ${sha256(bytes)})`);
  const rows = parseCsvObjects(bytes.toString("utf8"));
  if (rows.length !== b.source.rows) fail(`BrowseComp: ${rows.length} rows, protocol says ${b.source.rows}`);
  return rows.map((r, i) => ({
    bench: b.id,
    id: String(i),
    lang: b.lang,
    question: decrypt(r.problem, r.canary),
    answer: decrypt(r.answer, r.canary),
    meta: { topic: r.problem_topic },
  }));
}

async function browsecompZh() {
  const b = bench("browsecomp-zh");
  const rows = await hfRows(b.source.huggingface, "default", "test", b.source.revision);
  if (rows.length !== b.source.rows)
    fail(`BrowseComp-ZH: ${rows.length} rows, protocol says ${b.source.rows}`);
  return rows.map((r) => ({
    bench: b.id,
    id: String(r.row_idx),
    lang: b.lang,
    question: decrypt(r.Question, r.canary),
    answer: decrypt(r.Answer, r.canary),
    meta: { topic: r.Topic ? decrypt(r.Topic, r.canary) : null },
  }));
}

const PICTURE = {
  pl: /na (zdjęciu|rysunku|ilustracji|schemacie|wykresie|obrazku|fotografii)|rysun|ilustracj|schemat|wykres|fotografi/i,
  de: /Abbildung|\bBild|Grafik|Foto|Diagramm|abgebildet|Skizze/,
  ja: /図|写真|画像|イラスト|別冊/,
};

const options = (r) => [r.option_a, r.option_b, r.option_c, r.option_d];

async function include(language) {
  const b = bench("include");
  const rows = await hfRows(b.source.huggingface, language.config, b.split, b.source.revision);
  const counts = { rows: rows.length };
  const regional = rows.filter((r) => r.regional_feature !== "agnostic");
  counts.regional = regional.length;
  const noPicture = regional.filter(
    (r) => !PICTURE[language.lang].test([r.question, ...options(r)].join("\n")),
  );
  counts.noPicture = noPicture.length;
  const complete = noPicture.filter((r) => options(r).every((o) => typeof o === "string" && o.trim()));
  counts.eligible = complete.length;
  const pool = complete.map((r) => {
    if (![0, 1, 2, 3].includes(Number(r.answer)))
      fail(`INCLUDE ${language.config}/${r.row_idx}: answer ${r.answer}`);
    return {
      bench: b.id,
      id: `${language.config}/${r.row_idx}`,
      lang: language.lang,
      question: r.question,
      options: options(r),
      answer: "ABCD"[Number(r.answer)],
      meta: {
        country: r.country,
        level: r.level,
        domain: r.domain,
        subject: r.subject,
        regional_feature: r.regional_feature,
      },
    };
  });
  return { pool, counts };
}

function prompt(item) {
  const b = bench(item.bench);
  if (item.bench === "include") {
    const [option_a, option_b, option_c, option_d] = item.options;
    return fill(b.prompt.template, {
      question: item.question.trim(),
      option_a,
      option_b,
      option_c,
      option_d,
    });
  }
  return fill(b.prompt.template, { question: item.question });
}

/** Spreads every stream evenly over the run: the k-th of n items sits at (k + 0.5) / n. */
function interleave(streams) {
  return streams
    .flatMap((items, s) => items.map((item, k) => ({ item, key: (k + 0.5) / items.length, s })))
    .toSorted((a, b) => a.key - b.key || a.s - b.s)
    .map((x) => x.item);
}

const draw = (pool, n) => shuffle(pool, protocol.seed).slice(0, n);

const bcPool = await browsecomp();
const zhPool = await browsecompZh();
const pools = { browsecomp: bcPool.length, "browsecomp-zh": zhPool.length };
const streams = [draw(bcPool, bench("browsecomp").n), draw(zhPool, bench("browsecomp-zh").n)];
for (const language of bench("include").languages) {
  const { pool, counts } = await include(language); // oxlint-disable-line no-await-in-loop -- languages in protocol order
  pools[`include/${language.lang}`] = counts;
  if (pool.length < language.n) fail(`INCLUDE ${language.config}: only ${pool.length} eligible`);
  streams.push(draw(pool, language.n));
}
for (const b of protocol.benchmarks) {
  const drawn = streams.flat().filter((x) => x.bench === b.id).length;
  if (drawn !== b.n) fail(`${b.id}: drew ${drawn}, protocol says ${b.n}`);
}

const items = interleave(streams).map((item) => ({ ...item, prompt: prompt(item) }));
const sample = {
  generatedBy: "sample.mjs",
  pools,
  items: items.map((x, i) => ({
    n: i + 1,
    bench: x.bench,
    id: x.id,
    lang: x.lang,
    questionSha256: sha256(x.question),
    promptSha256: sha256(x.prompt),
  })),
};

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
if (protocol.sample && !same(protocol.sample, sample))
  fail("the draw differs from the sample registered in protocol.json; it is never redrawn silently");

if (check) {
  if (!protocol.sample) fail("protocol.json has no sample yet");
  console.log(`sample matches protocol.json: ${sample.items.length} items`);
} else {
  mkdirSync(RAW, { recursive: true });
  const at = new Date().toISOString();
  const gold = items.map((x, i) => ({ n: i + 1, ...x }));
  writeFileSync(
    join(RAW, "gold.json"),
    `${JSON.stringify({ generatedAt: at, seed: protocol.seed, items: gold }, null, 2)}\n`,
  );
  writeFileSync(
    join(RAW, "items.jsonl"),
    items
      .map((x) => JSON.stringify({ bench: x.bench, id: x.id, lang: x.lang, prompt: x.prompt }))
      .join("\n") + "\n",
  );
  if (!protocol.sample) writeFileSync(PROTOCOL, `${JSON.stringify({ ...protocol, sample }, null, 2)}\n`);
  const tally = Object.groupBy(items, (x) => (x.bench === "include" ? `include/${x.lang}` : x.bench));
  console.log(
    `${items.length} items: ${Object.entries(tally)
      .map(([k, v]) => `${k} ${v.length}`)
      .join(", ")}`,
  );
  console.log(`wrote ${join(RAW, "items.jsonl")} and gold.json`);
}
