/**
 * RFC 9309 robots.txt parser and matcher.
 *
 * Shared by the research crawler (Node runs this file through type stripping)
 * and the in-browser robots.txt checker, so it has no imports, no Node APIs and
 * only erasable TypeScript syntax.
 *
 * Semantics follow RFC 9309 plus the parts of Google's reference parser
 * (github.com/google/robotstxt) that real files depend on: common key typos are
 * accepted but reported, user-agent values are reduced to their leading product
 * token and compared case-insensitively, every group naming the agent is merged
 * (otherwise the `*` groups), and the matching rule with the most octets wins,
 * Allow on ties. Wildcard matching is linear in path + pattern (KMP per `*`
 * segment, no RegExp), so a hostile file cannot freeze a tab.
 */

/** RFC 9309 §2.5: parsers must handle at least 500 KiB; the rest is ignored. */
export const ROBOTS_MAX_BYTES = 500 * 1024;

export type RuleType = "allow" | "disallow";

export interface RobotsRule {
  type: RuleType;
  /** Value as written (trimmed). */
  value: string;
  /** Percent-normalised pattern used for matching; its length is the priority. */
  pattern: string;
  line: number;
}

export interface RobotsGroup {
  /** First user-agent line of the group. */
  line: number;
  /** User-agent values as written. */
  agents: string[];
  /** Lower-cased product tokens, `*` for the global agent, "" when unusable. */
  tokens: string[];
  rules: RobotsRule[];
  crawlDelay: number | null;
}

/** Cloudflare Content Signals (`Content-Signal: search=yes, ai-train=no`). */
export interface ContentSignal {
  line: number;
  value: string;
  /** Agents of the enclosing group; empty when written outside any group. */
  agents: string[];
  signals: Record<string, string>;
}

/** IETF aipref attachment (`Content-Usage: [path] train-ai=n`). */
export interface ContentUsage {
  line: number;
  value: string;
  agents: string[];
  path: string | null;
  prefs: Record<string, string>;
}

export type RobotsWarningCode =
  | "bom"
  | "html"
  | "oversize"
  | "typo"
  | "missing_colon"
  | "invalid_line"
  | "unknown_directive"
  | "nonstandard_directive"
  | "rule_outside_group"
  | "empty_user_agent"
  | "agent_not_product_token"
  | "path_not_absolute"
  | "invalid_crawl_delay";

export interface RobotsWarning {
  line: number;
  code: RobotsWarningCode;
  /** Directive key as written, when the warning is about one line. */
  key?: string;
  /** Canonical directive a typo was read as. */
  readAs?: string;
}

export interface ParsedRobots {
  groups: RobotsGroup[];
  sitemaps: string[];
  contentSignals: ContentSignal[];
  contentUsage: ContentUsage[];
  warnings: RobotsWarning[];
  bom: boolean;
  html: boolean;
  oversize: boolean;
  /** UTF-8 size of the input before truncation. */
  bytes: number;
  lines: number;
}

export interface RobotsVerdict {
  allowed: boolean;
  /** Which groups applied: ones naming the agent, the `*` groups, or none. */
  matchedGroup: "named" | "wildcard" | "none";
  /** The deciding rule (longest match), or null when nothing matched. */
  rule: RobotsRule | null;
  line: number | null;
  /** First lines of the groups that applied. */
  groupLines: number[];
  /** Non-empty Disallow rules in the applicable groups (any path). */
  disallowCount: number;
}

export interface ParseOptions {
  maxBytes?: number;
}

type Directive =
  | "user-agent"
  | "allow"
  | "disallow"
  | "sitemap"
  | "crawl-delay"
  | "content-signal"
  | "content-usage";

/** Misspellings google/robotstxt accepts (`kAllowFrequentTypos`); Allow has none. */
const TYPOS: ReadonlyArray<readonly [string, Directive]> = [
  ["useragent", "user-agent"],
  ["user agent", "user-agent"],
  ["dissallow", "disallow"],
  ["dissalow", "disallow"],
  ["disalow", "disallow"],
  ["diasllow", "disallow"],
  ["disallaw", "disallow"],
  ["site-map", "sitemap"],
];

const DIRECTIVES: readonly Directive[] = [
  "user-agent",
  "allow",
  "disallow",
  "sitemap",
  "crawl-delay",
  "content-signal",
  "content-usage",
];

/** Directives some crawlers read; not part of RFC 9309, reported as info. */
const NONSTANDARD = new Set([
  "host",
  "clean-param",
  "request-rate",
  "visit-time",
  "noindex",
  "nofollow",
  "noarchive",
]);

/** Google treats a key as a directive when it starts with it (`Disallowed:` reads as Disallow). */
function readKey(raw: string): { directive: Directive | null; typo: boolean } {
  const key = raw.toLowerCase();
  for (const d of DIRECTIVES) if (key === d) return { directive: d, typo: false };
  for (const [typo, d] of TYPOS) if (key.startsWith(typo)) return { directive: d, typo: true };
  for (const d of ["user-agent", "allow", "disallow", "sitemap"] as const) {
    if (key.startsWith(d)) return { directive: d, typo: true };
  }
  return { directive: null, typo: false };
}

const utf8 = new TextEncoder();

function truncateUtf8(text: string, maxBytes: number): { text: string; bytes: number; oversize: boolean } {
  const encoded = utf8.encode(text);
  if (encoded.length <= maxBytes) return { text, bytes: encoded.length, oversize: false };
  // Drop a partial trailing code point instead of emitting U+FFFD.
  let end = maxBytes;
  while (end > 0 && ((encoded[end] ?? 0) & 0xc0) === 0x80) end--;
  return { text: new TextDecoder().decode(encoded.subarray(0, end)), bytes: encoded.length, oversize: true };
}

function looksLikeHtml(text: string): boolean {
  const head = text.slice(0, 1024).trimStart().toLowerCase();
  return head.startsWith("<") && /<(!doctype\s+html|html|head|body)[\s>]/.test(head);
}

/** Leading product token: RFC 9309 allows [A-Za-z_-]; digits are kept because real tokens (AI2Bot) use them. */
export function productToken(value: string): string {
  let end = 0;
  while (end < value.length) {
    const c = value.charCodeAt(end);
    const ok =
      (c >= 0x41 && c <= 0x5a) ||
      (c >= 0x61 && c <= 0x7a) ||
      (c >= 0x30 && c <= 0x39) ||
      c === 0x2d ||
      c === 0x5f;
    if (!ok) break;
    end++;
  }
  return value.slice(0, end);
}

/** Google: `*` alone or followed by whitespace is the global agent. */
function isGlobalAgent(value: string): boolean {
  return value.startsWith("*") && (value.length === 1 || /\s/.test(value.charAt(1)));
}

function parsePairs(value: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of value.split(",")) {
    const eq = part.indexOf("=");
    const key = (eq < 0 ? part : part.slice(0, eq)).trim().toLowerCase();
    if (key) out[key] = eq < 0 ? "" : part.slice(eq + 1).trim();
  }
  return out;
}

export function parseRobots(input: string, options: ParseOptions = {}): ParsedRobots {
  const { text: sized, bytes, oversize } = truncateUtf8(input, options.maxBytes ?? ROBOTS_MAX_BYTES);
  const bom = sized.charCodeAt(0) === 0xfeff;
  const text = bom ? sized.slice(1) : sized;
  const out: ParsedRobots = {
    groups: [],
    sitemaps: [],
    contentSignals: [],
    contentUsage: [],
    warnings: [],
    bom,
    html: looksLikeHtml(text),
    oversize,
    bytes,
    lines: 0,
  };
  if (bom) out.warnings.push({ line: 1, code: "bom" });
  if (out.html) out.warnings.push({ line: 1, code: "html" });
  if (oversize) out.warnings.push({ line: 0, code: "oversize" });

  let group: RobotsGroup | null = null;
  // A user-agent line after a rule starts a new group; other records never end one.
  let sawRule = false;
  const lines = text.split(/\r\n|\r|\n/);
  out.lines = lines.length;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const raw = lines[i] ?? "";
    const hash = raw.indexOf("#");
    const content = (hash < 0 ? raw : raw.slice(0, hash)).trim();
    if (!content) continue;

    let key: string;
    let value: string;
    const colon = content.indexOf(":");
    if (colon >= 0) {
      key = content.slice(0, colon).trim();
      value = content.slice(colon + 1).trim();
    } else {
      // Google accepts `Disallow /path` when the line is exactly two tokens.
      const parts = content.split(/\s+/);
      if (parts.length !== 2) {
        out.warnings.push({ line: lineNo, code: "invalid_line" });
        continue;
      }
      key = parts[0] ?? "";
      value = parts[1] ?? "";
      out.warnings.push({ line: lineNo, code: "missing_colon", key });
    }

    const { directive, typo } = readKey(key);
    if (!directive) {
      const lower = key.toLowerCase();
      out.warnings.push({
        line: lineNo,
        code: NONSTANDARD.has(lower) ? "nonstandard_directive" : "unknown_directive",
        key,
      });
      continue;
    }
    if (typo) out.warnings.push({ line: lineNo, code: "typo", key, readAs: directive });

    switch (directive) {
      case "user-agent": {
        if (!group || sawRule) {
          group = { line: lineNo, agents: [], tokens: [], rules: [], crawlDelay: null };
          out.groups.push(group);
          sawRule = false;
        }
        group.agents.push(value);
        if (!value) {
          out.warnings.push({ line: lineNo, code: "empty_user_agent" });
          group.tokens.push("");
        } else if (isGlobalAgent(value)) {
          group.tokens.push("*");
        } else {
          const token = productToken(value);
          const rest = value.slice(token.length);
          if (!token || (rest && !rest.startsWith("/"))) {
            out.warnings.push({ line: lineNo, code: "agent_not_product_token", key });
          }
          group.tokens.push(token.toLowerCase());
        }
        break;
      }
      case "allow":
      case "disallow": {
        if (!group) {
          out.warnings.push({ line: lineNo, code: "rule_outside_group", key });
          break;
        }
        sawRule = true;
        if (value && !value.startsWith("/") && !value.startsWith("*")) {
          out.warnings.push({ line: lineNo, code: "path_not_absolute", key });
        }
        group.rules.push({ type: directive, value, pattern: normalizePath(value), line: lineNo });
        break;
      }
      case "sitemap":
        if (value) out.sitemaps.push(value);
        break;
      case "crawl-delay": {
        const delay = Number(value);
        if (!value || !Number.isFinite(delay) || delay < 0) {
          out.warnings.push({ line: lineNo, code: "invalid_crawl_delay", key });
        } else if (group) {
          group.crawlDelay = delay;
        }
        break;
      }
      case "content-signal":
        out.contentSignals.push({
          line: lineNo,
          value,
          agents: group ? [...group.agents] : [],
          signals: parsePairs(value),
        });
        break;
      case "content-usage": {
        const space = value.search(/\s/);
        const hasPath = value.startsWith("/") && space > 0;
        out.contentUsage.push({
          line: lineNo,
          value,
          agents: group ? [...group.agents] : [],
          path: hasPath ? value.slice(0, space) : null,
          prefs: parsePairs(hasPath ? value.slice(space + 1) : value),
        });
        break;
      }
    }
  }
  return out;
}

const HEX = "0123456789ABCDEF";

function isHexDigit(c: number): boolean {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
}

/** RFC 3986 unreserved: ALPHA / DIGIT / "-" / "." / "_" / "~". */
function isUnreserved(c: number): boolean {
  return (
    (c >= 0x41 && c <= 0x5a) ||
    (c >= 0x61 && c <= 0x7a) ||
    (c >= 0x30 && c <= 0x39) ||
    c === 0x2d ||
    c === 0x2e ||
    c === 0x5f ||
    c === 0x7e
  );
}

function percentEncodeCodePoint(cp: number): string {
  const bytes: number[] = [];
  if (cp < 0x80) bytes.push(cp);
  else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
  else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  else
    bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  let out = "";
  for (const b of bytes) out += "%" + HEX.charAt(b >> 4) + HEX.charAt(b & 0xf);
  return out;
}

/**
 * RFC 9309 §2.2.2 comparison form, applied to rules and paths alike:
 * non-ASCII and control characters become UTF-8 percent-escapes, escape hex is
 * upper-cased, and escaped unreserved characters are decoded (%62 -> b).
 * In a URL path (`kind: "path"`) a literal `*` or `$` becomes %2A / %24, which
 * is how §2.2.3 says a rule must spell them to match them verbatim.
 */
export function normalizePath(input: string, kind: "pattern" | "path" = "pattern"): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    if (c === 0x25 && isHexDigit(input.charCodeAt(i + 1)) && isHexDigit(input.charCodeAt(i + 2))) {
      const byte = parseInt(input.slice(i + 1, i + 3), 16);
      out += isUnreserved(byte) ? String.fromCharCode(byte) : "%" + input.slice(i + 1, i + 3).toUpperCase();
      i += 2;
    } else if (kind === "path" && (c === 0x2a || c === 0x24)) {
      out += c === 0x2a ? "%2A" : "%24";
    } else if (c <= 0x20 || c >= 0x7f) {
      let cp = input.codePointAt(i) ?? 0xfffd;
      if (cp > 0xffff) i++;
      else if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd;
      out += percentEncodeCodePoint(cp);
    } else {
      out += input.charAt(i);
    }
  }
  return out;
}

/** Path plus query of a URL or path, without the fragment. */
export function pathOf(urlOrPath: string): string {
  const s = urlOrPath.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || s.startsWith("//")) {
    try {
      const u = new URL(s.startsWith("//") ? "http:" + s : s);
      return u.pathname + u.search;
    } catch {
      return "/";
    }
  }
  const noHash = s.split("#")[0] ?? "";
  if (!noHash) return "/";
  return noHash.startsWith("/") ? noHash : "/" + noHash;
}

function kmpTable(p: string): Int32Array {
  const t = new Int32Array(p.length);
  let k = 0;
  for (let i = 1; i < p.length; i++) {
    while (k > 0 && p.charCodeAt(i) !== p.charCodeAt(k)) k = t[k - 1] ?? 0;
    if (p.charCodeAt(i) === p.charCodeAt(k)) k++;
    t[i] = k;
  }
  return t;
}

/** Linear-time substring search (Knuth-Morris-Pratt). */
function indexOfFrom(text: string, pattern: string, from: number): number {
  if (!pattern) return from;
  const table = kmpTable(pattern);
  let k = 0;
  for (let i = from; i < text.length; i++) {
    while (k > 0 && text.charCodeAt(i) !== pattern.charCodeAt(k)) k = table[k - 1] ?? 0;
    if (text.charCodeAt(i) === pattern.charCodeAt(k)) k++;
    if (k === pattern.length) return i - k + 1;
  }
  return -1;
}

/**
 * Does `pattern` match `path` from its start? `*` matches any run, a trailing
 * `$` anchors the end (elsewhere `$` is literal, as in Google's parser).
 * Greedy leftmost placement of each `*` segment is optimal for `*`-only globs,
 * so one forward scan decides the match.
 */
export function matchPattern(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const parts = body.split("*");
  const first = parts[0] ?? "";
  if (!path.startsWith(first)) return false;
  if (parts.length === 1) return anchored ? path.length === first.length : true;
  let pos = first.length;
  for (let i = 1; i < parts.length - 1; i++) {
    const seg = parts[i] ?? "";
    if (!seg) continue;
    const at = indexOfFrom(path, seg, pos);
    if (at < 0) return false;
    pos = at + seg.length;
  }
  const last = parts[parts.length - 1] ?? "";
  if (anchored) return path.length - last.length >= pos && path.endsWith(last);
  return !last || indexOfFrom(path, last, pos) >= 0;
}

/** Groups that apply to `userAgent`: every group naming it, else every `*` group. */
export function groupsFor(
  robots: ParsedRobots,
  userAgent: string,
): { matchedGroup: RobotsVerdict["matchedGroup"]; groups: RobotsGroup[] } {
  const token = productToken(userAgent.trim()).toLowerCase();
  const named = token ? robots.groups.filter((g) => g.tokens.includes(token)) : [];
  if (named.length) return { matchedGroup: "named", groups: named };
  const wildcard = robots.groups.filter((g) => g.tokens.includes("*"));
  return { matchedGroup: wildcard.length ? "wildcard" : "none", groups: wildcard };
}

/**
 * Is `userAgent` (a product token such as "GPTBot") allowed to fetch
 * `pathOrUrl`? The longest matching rule wins; Allow wins a tie; no match
 * means allowed; /robots.txt itself is always allowed.
 */
export function evaluate(robots: ParsedRobots, userAgent: string, pathOrUrl: string): RobotsVerdict {
  const { matchedGroup, groups } = groupsFor(robots, userAgent);
  const path = normalizePath(pathOf(pathOrUrl), "path");
  let best: RobotsRule | null = null;
  let disallowCount = 0;
  for (const group of groups) {
    for (const rule of group.rules) {
      // An empty value matches nothing (Google gives it priority 0).
      if (!rule.pattern) continue;
      if (rule.type === "disallow") disallowCount++;
      if (!matchPattern(rule.pattern, path)) continue;
      if (
        !best ||
        rule.pattern.length > best.pattern.length ||
        (rule.pattern.length === best.pattern.length && rule.type === "allow" && best.type === "disallow")
      ) {
        best = rule;
      }
    }
  }
  if (path === "/robots.txt") best = null;
  return {
    allowed: !best || best.type === "allow",
    matchedGroup,
    rule: best,
    line: best?.line ?? null,
    groupLines: groups.map((g) => g.line),
    disallowCount,
  };
}
