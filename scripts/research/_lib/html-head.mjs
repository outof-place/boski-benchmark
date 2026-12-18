/**
 * Minimal HTML tag scanner for the signals both studies read: robots meta
 * (including the unofficial noai/noimageai), Open Graph, hreflang, <html lang>,
 * canonical, generator, script/stylesheet hosts, and JSON-LD @type values
 * (walking @graph and nested objects). A full DOM parser would be a dependency
 * and far slower over thousands of 1 MB pages; this reads tags and attributes
 * only, after stripping comments.
 */

const ATTR = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** @returns {Record<string, string>} lower-cased attribute names */
export function parseAttributes(source) {
  const attrs = {};
  for (const m of source.matchAll(ATTR)) {
    const name = m[1].toLowerCase();
    if (!(name in attrs)) attrs[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

export function decodeEntities(value) {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeChar(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => safeChar(Number(dec)))
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function safeChar(code) {
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
}

/** Every `<name …>` tag with its attributes. */
export function* tags(html, names) {
  const re = new RegExp(`<(${names.join("|")})\\b([^>]*)>`, "gi");
  for (const m of html.matchAll(re))
    yield { name: m[1].toLowerCase(), attrs: parseAttributes(m[2]), index: m.index };
}

/** Collect @type values from a JSON-LD value, walking @graph, arrays and nested objects. */
export function jsonLdTypes(value, out = new Set(), depth = 0) {
  if (depth > 20 || value === null || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const item of value) jsonLdTypes(item, out, depth + 1);
    return out;
  }
  const type = value["@type"];
  for (const t of Array.isArray(type) ? type : [type]) {
    if (typeof t === "string" && t) out.add(t.replace(/^https?:\/\/schema\.org\//, ""));
  }
  for (const [key, child] of Object.entries(value)) {
    if (key !== "@type" && key !== "@context") jsonLdTypes(child, out, depth + 1);
  }
  return out;
}

function hostOf(src, base) {
  try {
    return new URL(src, base).hostname;
  } catch {
    return null;
  }
}

/**
 * @param {string} html decoded document (already byte-capped)
 * @param {string} [baseUrl] final URL, to resolve script hosts
 */
export function scanHtml(html, baseUrl) {
  const doc = html.replace(/<!--[\s\S]*?-->/g, "");
  const out = {
    lang: null,
    title: null,
    metaRobots: [],
    metaBots: {},
    noai: false,
    noimageai: false,
    og: {},
    hreflang: [],
    canonical: null,
    generator: [],
    scriptHosts: [],
    scriptSrcs: [],
    stylesheetHrefs: [],
    jsonLdBlocks: 0,
    jsonLdErrors: 0,
    jsonLdTypes: [],
  };

  const htmlTag = /<html\b([^>]*)>/i.exec(doc);
  if (htmlTag) out.lang = parseAttributes(htmlTag[1]).lang?.trim() || null;
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(doc);
  if (title) out.title = decodeEntities(title[1]).replace(/\s+/g, " ").trim().slice(0, 200);

  for (const { name, attrs } of tags(doc, ["meta", "link"])) {
    if (name === "meta") {
      const key = (attrs.name ?? "").toLowerCase();
      const content = attrs.content ?? "";
      if (key === "robots") out.metaRobots.push(content);
      else if (key === "generator") out.generator.push(content.trim());
      else if (/^(googlebot|bingbot|gptbot|claudebot|ccbot|google-extended|[\w-]*bot)$/.test(key))
        out.metaBots[key] = content;
      if (key === "robots" || key in out.metaBots) {
        const directives = content.toLowerCase().split(/[\s,]+/);
        if (directives.includes("noai")) out.noai = true;
        if (directives.includes("noimageai")) out.noimageai = true;
      }
      const property = (attrs.property ?? "").toLowerCase();
      if (property.startsWith("og:") && !(property in out.og)) out.og[property] = content;
    } else {
      const rel = (attrs.rel ?? "").toLowerCase().split(/\s+/);
      if (rel.includes("alternate") && attrs.hreflang) out.hreflang.push(attrs.hreflang.toLowerCase());
      if (rel.includes("canonical") && !out.canonical) out.canonical = attrs.href ?? null;
      if (rel.includes("stylesheet") && attrs.href) out.stylesheetHrefs.push(attrs.href);
    }
  }

  const hosts = new Set();
  const types = new Set();
  for (const m of doc.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const attrs = parseAttributes(m[1]);
    if (attrs.src) {
      out.scriptSrcs.push(attrs.src);
      const host = hostOf(attrs.src, baseUrl);
      if (host) hosts.add(host);
    }
    if ((attrs.type ?? "").toLowerCase().trim() === "application/ld+json") {
      out.jsonLdBlocks++;
      try {
        jsonLdTypes(JSON.parse(m[2].trim()), types);
      } catch {
        out.jsonLdErrors++;
      }
    }
  }
  out.scriptHosts = [...hosts].toSorted();
  out.jsonLdTypes = [...types].toSorted();
  return out;
}
