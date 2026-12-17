/**
 * Step 1: keep the pages the post cites, as they read on the snapshot date.
 *
 * Fetches Boski's benchmark post and the policy pages it is read against through
 * our robots.txt gate (OutofplaceResearchBot, one request a second), stores each
 * body gzipped with its sha256 in the raw cache, and with --archive asks the
 * Wayback Machine to save each URL so a reader can see the same version later.
 *
 * Outputs: .raw/research/boski-benchmark/<snapshot>/pages/<name>.html.gz and
 * pages.json (url, status, bytes, sha256, fetchedAt, wayback).
 *
 * Usage: node scripts/research/boski-benchmark/01-snapshot.mjs --snapshot 2026-12-17 [--archive]
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

import { RAW_DIR, cliArgs, ensureDir, log, tooling } from "../_lib/env.mjs";
import { ACCEPT, LIMITS } from "../_lib/http.mjs";
import { createPool } from "../_lib/pool.mjs";
import { createGate, sha256 } from "../_lib/robots-gate.mjs";
import { PAGES } from "./pages.mjs";

const args = cliArgs({ archive: { type: "boolean", default: false } });
const dir = ensureDir(path.join(RAW_DIR, "boski-benchmark", args.snapshot, "pages"));
const pool = createPool({ concurrency: 1, perHost: 1, gapMs: 1000 });
const gate = createGate({ pool });

/** Wayback Machine "Save Page Now"; the snapshot URL comes back in Content-Location or the redirect. */
async function wayback(url) {
  try {
    const res = await fetch(`https://web.archive.org/save/${url}`, {
      redirect: "manual",
      headers: { "user-agent": tooling().ua },
      signal: AbortSignal.timeout(120_000),
    });
    const where = res.headers.get("content-location") ?? res.headers.get("location");
    return {
      status: res.status,
      url: where ? new URL(where, "https://web.archive.org").href : null,
    };
  } catch (error) {
    return { status: null, url: null, error: String(error) };
  }
}

const out = [];
for (const page of PAGES) {
  // One page at a time, a second apart: the pool paces, the loop keeps the order.
  // oxlint-disable-next-line no-await-in-loop
  const got = await gate.get(page.url, { accept: ACCEPT.html, maxBytes: LIMITS.html * 4 });
  const res = got.final;
  if (got.skipped || !res || res.status !== 200) {
    log(page.name, "failed", got.skipped ?? res?.status ?? res?.error?.code);
    out.push({ ...page, status: res?.status ?? null, skipped: got.skipped ?? null });
    continue;
  }
  writeFileSync(path.join(dir, `${page.name}.html.gz`), gzipSync(res.body));
  // oxlint-disable-next-line no-await-in-loop
  const archived = args.archive ? await wayback(page.url) : null;
  out.push({
    ...page,
    finalUrl: got.finalUrl,
    status: res.status,
    bytes: res.bytes,
    sha256: sha256(res.body),
    fetchedAt: res.timings.startedAt,
    wayback: archived,
  });
  log(page.name, res.status, res.bytes, archived?.url ?? "");
}

writeFileSync(
  path.join(dir, "..", "pages.json"),
  `${JSON.stringify({ snapshot: args.snapshot, tooling: tooling(), pages: out }, null, 2)}\n`,
);
log("wrote", out.length, "pages");
