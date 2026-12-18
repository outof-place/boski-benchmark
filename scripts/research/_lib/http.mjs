/**
 * Polite single-request HTTP client on node:http(s).
 *
 * Not fetch(): we need the wire view (content-encoding as sent, zstd included),
 * manual redirects so every hop passes the robots gate, byte caps that stop the
 * download, a connect timeout separate from the total one, and no cookie jar at
 * all (only Set-Cookie names are kept, for platform fingerprints). No
 * Accept-Language is sent, like Googlebot, so sites serve their default locale.
 */
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";

import { UA } from "./env.mjs";

export const LIMITS = {
  robots: 500 * 1024,
  html: 1024 * 1024,
  llmsFull: 2 * 1024 * 1024,
  text: 1024 * 1024,
  sitemap: 64 * 1024,
};

export const ACCEPT = {
  html: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  text: "text/plain,text/markdown;q=0.9,*/*;q=0.8",
  xml: "application/xml,text/xml;q=0.9,*/*;q=0.8",
};

const RETRYABLE = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNTIMEOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

function decoderFor(encoding) {
  const sync = { finishFlush: zlib.constants.Z_SYNC_FLUSH };
  switch (encoding) {
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip(sync);
    case "deflate":
      return zlib.createInflate(sync);
    case "br":
      return zlib.createBrotliDecompress({ finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH });
    case "zstd":
      return zlib.createZstdDecompress();
    default:
      return null;
  }
}

/**
 * One request, no redirects followed, never throws.
 * @returns {Promise<{
 *   url: string, method: string, status: number | null, httpVersion: string | null,
 *   headers: Record<string, string>, setCookieNames: string[], body: Buffer, bytes: number,
 *   wireBytes: number, truncated: boolean, encoding: string, decodeError: string | null,
 *   tls: { authorized: boolean, error: string | null, protocol: string | null } | null,
 *   remoteAddress: string | null, timings: { startedAt: string, connectMs: number | null, ttfbMs: number | null, totalMs: number },
 *   error: { code: string, message: string } | null
 * }>}
 */
export function request(
  url,
  {
    method = "GET",
    accept = ACCEPT.html,
    acceptEncoding = "zstd, br, gzip, deflate",
    headers = {},
    maxBytes = LIMITS.html,
    connectTimeoutMs = 10_000,
    totalTimeoutMs = 20_000,
  } = {},
) {
  return new Promise((resolve) => {
    const started = performance.now();
    const since = () => Math.round(performance.now() - started);
    const out = {
      url,
      method,
      status: null,
      httpVersion: null,
      headers: {},
      setCookieNames: [],
      body: Buffer.alloc(0),
      bytes: 0,
      wireBytes: 0,
      truncated: false,
      encoding: "identity",
      decodeError: null,
      tls: null,
      remoteAddress: null,
      timings: { startedAt: new Date().toISOString(), connectMs: null, ttfbMs: null, totalMs: 0 },
      error: null,
    };
    let settled = false;
    const chunks = [];
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(totalTimer);
      if (error && !out.error)
        out.error = { code: error.code ?? "ERR", message: String(error.message).slice(0, 200) };
      out.body = Buffer.concat(chunks);
      out.bytes = out.body.length;
      out.timings.totalMs = since();
      req.destroy();
      resolve(out);
    };

    let u;
    try {
      u = new URL(url);
    } catch (error) {
      out.error = { code: "ERR_INVALID_URL", message: String(error.message) };
      resolve(out);
      return;
    }
    const secure = u.protocol === "https:";
    const req = (secure ? https : http).request(u, {
      method,
      agent: false,
      rejectUnauthorized: false,
      maxHeaderSize: 64 * 1024,
      headers: { "user-agent": UA, accept, "accept-encoding": acceptEncoding, ...headers },
    });
    const fail = (code, message) => {
      const error = Object.assign(new Error(message), { code });
      req.destroy(error);
      finish(error);
    };
    const connectTimer = setTimeout(() => fail("ECONNTIMEOUT", "connect timeout"), connectTimeoutMs);
    const totalTimer = setTimeout(() => fail("ETIMEDOUT", "total timeout"), totalTimeoutMs);

    req.on("socket", (socket) => {
      socket.once(secure ? "secureConnect" : "connect", () => {
        clearTimeout(connectTimer);
        out.timings.connectMs = since();
        out.remoteAddress = socket.remoteAddress ?? null;
        if (secure) {
          out.tls = {
            authorized: socket.authorized,
            error: socket.authorizationError ? String(socket.authorizationError) : null,
            protocol: socket.getProtocol?.() ?? null,
          };
        }
      });
    });
    req.on("error", (error) => finish(error));
    req.on("response", (res) => {
      out.timings.ttfbMs = since();
      out.status = res.statusCode ?? null;
      out.httpVersion = res.httpVersion;
      for (const [key, value] of Object.entries(res.headers)) {
        if (key === "set-cookie") continue;
        out.headers[key] = Array.isArray(value) ? value.join(", ") : String(value);
      }
      // Never keep cookie values; the names alone identify platforms (PHPSESSID, _shopify_y…).
      out.setCookieNames = (res.headers["set-cookie"] ?? [])
        .map((c) => c.split("=")[0].trim())
        .filter(Boolean);
      const encoding = (res.headers["content-encoding"] ?? "identity").trim().toLowerCase() || "identity";
      out.encoding = encoding;
      if (method === "HEAD") {
        res.resume();
        res.on("end", () => finish());
        return;
      }
      const decoder = decoderFor(encoding);
      if (!decoder && encoding !== "identity") out.decodeError = "unsupported_encoding";
      let size = 0;
      res.on("data", (chunk) => {
        out.wireBytes += chunk.length;
        // Compressed bombs: stop long before a decoder could inflate them.
        if (out.wireBytes > maxBytes * 4) {
          out.truncated = true;
          finish();
        }
      });
      res.on("error", (error) => finish(error));
      res.on("aborted", () => finish(Object.assign(new Error("response aborted"), { code: "ECONNRESET" })));
      const stream = decoder ? res.pipe(decoder) : res;
      stream.on("data", (chunk) => {
        if (settled) return;
        if (size + chunk.length > maxBytes) {
          chunks.push(chunk.subarray(0, maxBytes - size));
          size = maxBytes;
          out.truncated = true;
          finish();
          return;
        }
        chunks.push(chunk);
        size += chunk.length;
      });
      stream.on("end", () => finish());
      if (decoder) {
        decoder.on("error", (error) => {
          out.decodeError = error.code ?? "decode_error";
          finish();
        });
      }
    });
    req.end();
  });
}

function retryAfterMs(value) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at - Date.now() : null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * `request` through the pool, with one retry: after a transient network error
 * or 5xx (backoff 1.5–2.5 s), or after a 429/503 whose Retry-After is ≤ 30 s.
 * @param {string} url
 * @param {Parameters<typeof request>[1] & { pool: { run: Function }, poolKey?: string }} options
 */
export async function politeRequest(url, { pool, poolKey, ...options }) {
  const key = poolKey ?? new URL(url).hostname;
  const first = await pool.run(key, () => request(url, options));
  let wait = null;
  if (first.status === 429 || first.status === 503) {
    const after = retryAfterMs(first.headers["retry-after"]);
    if (after !== null && after <= 30_000) wait = Math.max(after, 1000);
    else if (first.status === 503 && after === null) wait = 1500 + Math.random() * 1000;
  } else if (
    (first.status !== null && first.status >= 500) ||
    (first.error && RETRYABLE.has(first.error.code))
  ) {
    wait = 1500 + Math.random() * 1000;
  }
  if (wait === null) return { ...first, attempts: 1 };
  await sleep(wait);
  const second = await pool.run(key, () => request(url, options));
  return { ...second, attempts: 2 };
}

const CHARSET_META = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i;

/** Decode an HTML body: header charset, else <meta charset>, else UTF-8. */
export function decodeHtml(body, contentType = "") {
  let label = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1];
  if (!label) label = CHARSET_META.exec(body.subarray(0, 4096).toString("latin1"))?.[1];
  try {
    return new TextDecoder(label ?? "utf-8").decode(body);
  } catch {
    return new TextDecoder("utf-8").decode(body);
  }
}

/** Robots.txt is UTF-8 by RFC 9309; keep a BOM so the parser can report it. */
export function decodeText(body) {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(body);
}

export function isHtmlResponse(res) {
  const type = (res.headers["content-type"] ?? "").toLowerCase();
  if (type.includes("text/html") || type.includes("application/xhtml")) return true;
  if (type && !type.includes("text/plain") && !type.includes("octet-stream")) return false;
  const head = res.body.subarray(0, 512).toString("latin1").trimStart().toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html");
}
