#!/usr/bin/env node
/**
 * Downloads Boski's seven pages from the Internet Archive, as they were captured on
 * 17 December 2026 seconds after we saved them, and checks each against the SHA-256
 * we recorded at the time (raw/boski-benchmark/2026-12-17/pages.json).
 *
 *   node reproduce/fetch-archive.mjs
 *
 * Writes raw/boski-benchmark/2026-12-17/pages/<name>.html.gz, the form
 * 02-extract.mjs reads, so the numbers can then be parsed again from the archive:
 *
 *   RESEARCH_RAW_DIR=raw node scripts/research/boski-benchmark/02-extract.mjs --snapshot 2026-12-17
 *
 * The pages are Boski's, so they are not in this repository (.gitignore).
 * The `id_` form of a Wayback URL returns the bytes as captured, without the archive's toolbar.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";

const ROOT = path.resolve(import.meta.dirname, "..");
const DIR = path.join(ROOT, "raw/boski-benchmark/2026-12-17");
const UA = "Mozilla/5.0 (compatible; boski-benchmark-reproduce/1.0)";

const { pages } = JSON.parse(readFileSync(path.join(DIR, "pages.json"), "utf8"));
mkdirSync(path.join(DIR, "pages"), { recursive: true });

let failed = 0;
for (const page of pages) {
  const url = page.wayback.url.replace(/\/(https?:\/\/)/, "id_/$1");
  let body;
  let sha;
  // The archive sometimes answers with a "Temporarily Offline" page: try again, slowly.
  // A 429 means it has flagged this address for a while; retrying only makes that longer.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { "user-agent": UA }, redirect: "follow" });
      if (res.status === 429) {
        console.log(
          "The Internet Archive answered 429 Too Many Requests: it rate-limits by address. Wait an hour or so and run this again.",
        );
        process.exit(2);
      }
      body = Buffer.from(await res.arrayBuffer());
      sha = createHash("sha256").update(body).digest("hex");
      if (res.ok && sha === page.sha256) break;
    } catch (error) {
      body = Buffer.alloc(0);
      sha = `error: ${error.cause?.code ?? error.message}`;
    }
    if (attempt < 3) await sleep(10_000 * attempt);
  }
  await sleep(5000);
  const ok = sha === page.sha256;
  if (ok) writeFileSync(path.join(DIR, "pages", `${page.name}.html.gz`), gzipSync(body));
  else failed++;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${page.name}: ${body.length} bytes, sha256 ${sha.slice(0, 12)}${ok ? " (same as saved)" : ` (saved ${page.sha256.slice(0, 12)})`} ${url}`,
  );
}
console.log(failed ? `\n${failed} page(s) differ from what we saved.` : "\nEvery page is byte for byte what we saved.");
process.exit(failed ? 1 : 0);
