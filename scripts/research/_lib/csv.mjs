/**
 * RFC 4180 CSV: CRLF records, fields quoted only when they contain a quote,
 * comma, CR or LF. Published data conventions live here too: booleans as 0/1,
 * multi-values joined with `|`, null and undefined as empty fields.
 */

export function formatValue(value) {
  if (value === null || value === undefined) return "";
  if (value === true) return "1";
  if (value === false) return "0";
  if (Array.isArray(value)) return value.map(formatValue).join("|");
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  return String(value);
}

function quote(field) {
  return /[",\r\n]/.test(field) ? `"${field.replaceAll('"', '""')}"` : field;
}

/**
 * @param {Record<string, unknown>[]} rows
 * @param {string[]} columns
 */
export function toCsv(rows, columns) {
  const lines = [columns.map(quote).join(",")];
  for (const row of rows) lines.push(columns.map((c) => quote(formatValue(row[c]))).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

/** @returns {string[][]} */
export function parseCsv(text) {
  const records = [];
  let record = [];
  let field = "";
  let quoted = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === ",") {
      record.push(field);
      field = "";
    } else if (c === "\r" || c === "\n") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      record.push(field);
      records.push(record);
      record = [];
      field = "";
    } else {
      field += c;
    }
  }
  if (field !== "" || record.length) {
    record.push(field);
    records.push(record);
  }
  return records;
}

/** @returns {Record<string, string>[]} */
export function parseCsvObjects(text) {
  const [header, ...rows] = parseCsv(text);
  if (!header) return [];
  return rows.map((row) => Object.fromEntries(header.map((name, i) => [name, row[i] ?? ""])));
}
