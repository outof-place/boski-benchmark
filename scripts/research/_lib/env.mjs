/**
 * Shared constants for the research crawlers: identity, snapshot date, paths.
 *
 * Import this module first: it raises the libuv threadpool so DNS lookups
 * (getaddrinfo runs on the pool) don't queue behind each other at 8-16
 * concurrent requests. That only works before the pool is first used.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

process.env.UV_THREADPOOL_SIZE ??= "32";

export const ROOT = path.resolve(import.meta.dirname, "../../..");

/** Product token our own robots.txt gate evaluates. */
export const BOT_TOKEN = "OutofplaceResearchBot";
export const UA =
  "Mozilla/5.0 (compatible; OutofplaceResearchBot/1.0; +https://www.outofplace.space/bot; contact@outofplace.space)";

/** Tranco list pinned for the September 2026 snapshot; override with --tranco. */
export const DEFAULT_TRANCO_ID = "Y8YYG";

/** Raw caches; RESEARCH_RAW_DIR points elsewhere when the .raw volume isn't mounted. */
export const RAW_DIR = process.env.RESEARCH_RAW_DIR ?? path.join(ROOT, ".raw/research");
export const PUBLIC_DATA_DIR = path.join(ROOT, "public/data/blog");

/** UTC date of the crawl; resuming on another day needs --snapshot to keep one cache. */
export function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

let sha;
export function gitSha() {
  if (sha !== undefined) return sha;
  try {
    sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    sha = null;
  }
  return sha;
}

export function tooling() {
  return { node: process.version, gitSha: gitSha(), ua: UA };
}

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * CLI flags shared by every step, plus per-script extras.
 * @param {Record<string, import("node:util").ParseArgsOptionDescriptor>} extra
 */
export function cliArgs(extra = {}) {
  const { values } = parseArgs({
    options: {
      snapshot: { type: "string" },
      tranco: { type: "string" },
      ...extra,
    },
    allowPositionals: false,
  });
  return {
    ...values,
    snapshot: values.snapshot ?? process.env.RESEARCH_SNAPSHOT ?? todayUtc(),
    tranco: values.tranco ?? process.env.RESEARCH_TRANCO_ID ?? DEFAULT_TRANCO_ID,
  };
}

/** Raw per-domain fetch cache shared by both studies (one gzip JSON per domain). */
export function crawlCacheDir(snapshot) {
  return path.join(RAW_DIR, "crawl", snapshot);
}

export function log(...args) {
  console.log(new Date().toISOString().slice(11, 19), ...args);
}
