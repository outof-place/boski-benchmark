/**
 * Our crawler's own robots.txt compliance.
 *
 * Every non-robots request goes through `gate.get`, which follows redirects by
 * hand and checks OutofplaceResearchBot's permission (lib/robots/rfc9309.ts) on
 * each hop's origin before requesting it; a disallowed hop is recorded as
 * skipped_by_robots and never fetched. Robots files are fetched once per origin
 * and handled with RFC 9309 §2.3.1 status semantics: 2xx parse, 4xx
 * "unavailable" (allow all), 5xx, 429 and network errors "unreachable"
 * (disallow all), more than five redirects "unavailable".
 */
import { createHash } from "node:crypto";

import { evaluate, parseRobots } from "../../../lib/robots/rfc9309.ts";
import { BOT_TOKEN } from "./env.mjs";
import { ACCEPT, LIMITS, decodeText, politeRequest } from "./http.mjs";

export const MAX_REDIRECTS = 5;

/** @param {{ status: number | null, error: unknown }} res */
export function robotsState(res) {
  if (res.error || res.status === null) return "unreachable";
  if (res.status >= 200 && res.status < 300) return "ok";
  if (res.status === 429 || res.status >= 500) return "unreachable";
  return "unavailable";
}

/** JSON-safe copy of a response for the raw cache; the body travels as base64. */
export function serialize(res) {
  const { body, ...rest } = res;
  return { ...rest, bodyB64: body?.length ? body.toString("base64") : "" };
}

export function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

const isRedirect = (res) =>
  res.status !== null && res.status >= 300 && res.status < 400 && !!res.headers.location;

function nextUrl(res, base) {
  try {
    const url = new URL(res.headers.location, base);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * @param {{ pool: { run: Function }, poolKey?: (url: string) => string, token?: string }} options
 */
export function createGate({ pool, poolKey = (url) => new URL(url).hostname, token = BOT_TOKEN }) {
  /** @type {Map<string, Promise<RobotsFetch>>} */
  const cache = new Map();

  /**
   * @typedef {{ origin: string, chain: ReturnType<typeof serialize>[], state: string,
   *   tooManyRedirects: boolean, text: string | null, sha256: string | null,
   *   parsed: ReturnType<typeof parseRobots> | null }} RobotsFetch
   */

  /** @returns {Promise<RobotsFetch>} */
  async function fetchRobots(origin) {
    const chain = [];
    let url = `${origin}/robots.txt`;
    let res;
    let tooManyRedirects = false;
    // Each hop depends on the previous Location header, so the awaits are sequential by design.
    for (let hop = 0; ; hop++) {
      // oxlint-disable-next-line no-await-in-loop
      res = await politeRequest(url, {
        pool,
        poolKey: poolKey(url),
        accept: ACCEPT.text,
        maxBytes: LIMITS.robots,
      });
      chain.push(serialize(res));
      const next = isRedirect(res) ? nextUrl(res, url) : null;
      if (!next) break;
      if (hop >= MAX_REDIRECTS) {
        tooManyRedirects = true;
        break;
      }
      url = next;
    }
    const state = tooManyRedirects ? "unavailable" : robotsState(res);
    const text = state === "ok" ? decodeText(res.body) : null;
    return {
      origin,
      chain,
      state,
      tooManyRedirects,
      text,
      sha256: text === null ? null : sha256(res.body),
      parsed: text === null ? null : parseRobots(text),
    };
  }

  function robotsFor(origin) {
    let pending = cache.get(origin);
    if (!pending) {
      pending = fetchRobots(origin);
      cache.set(origin, pending);
    }
    return pending;
  }

  /** Reuse a robots fetch from the raw cache instead of requesting it again. */
  function prime(record) {
    cache.set(record.origin, Promise.resolve(hydrateRobots(record)));
  }

  async function allowed(url) {
    const u = new URL(url);
    const robots = await robotsFor(u.origin);
    if (robots.state === "ok" && robots.parsed)
      return evaluate(robots.parsed, token, u.pathname + u.search).allowed;
    return robots.state === "unavailable";
  }

  /**
   * GET (or HEAD) with redirects followed by hand, each hop gated.
   * @param {string} url
   * @param {{ method?: string, accept?: string, maxBytes?: number, acceptEncoding?: string }} [options]
   */
  async function get(url, options = {}) {
    const chain = [];
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      // oxlint-disable-next-line no-await-in-loop
      if (!(await allowed(current))) return { chain, final: null, finalUrl: current, skipped: "robots" };
      // oxlint-disable-next-line no-await-in-loop
      const res = await politeRequest(current, { pool, poolKey: poolKey(current), ...options });
      chain.push(res);
      const next = isRedirect(res) ? nextUrl(res, current) : null;
      if (!next) return { chain, final: res, finalUrl: current, skipped: null };
      current = next;
    }
    return { chain, final: chain.at(-1) ?? null, finalUrl: current, skipped: "too_many_redirects" };
  }

  return { robotsFor, prime, allowed, get, origins: () => [...cache.keys()] };
}

/** Rebuild text and parse from a cached robots record (chain bodies are base64). */
export function hydrateRobots(record) {
  const last = record.chain.at(-1);
  const body = last?.bodyB64 ? Buffer.from(last.bodyB64, "base64") : Buffer.alloc(0);
  const text = record.state === "ok" ? decodeText(body) : null;
  return { ...record, text, parsed: text === null ? null : parseRobots(text) };
}
