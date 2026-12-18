/**
 * Frictionless Data Package v2 descriptor (https://datapackage.org/standard/)
 * for a published snapshot: every file with its size and sha256, and a Table
 * Schema column dictionary for each CSV, so the data documents itself.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

export const CSV_DIALECT = {
  header: true,
  delimiter: ",",
  lineTerminator: "\r\n",
  quoteChar: '"',
  doubleQuote: true,
};

export function fileInfo(file) {
  const buffer = readFileSync(file);
  return { bytes: buffer.length, sha256: createHash("sha256").update(buffer).digest("hex") };
}

/**
 * @param {{ dir: string, name: string, title: string, description: string, version: string,
 *   created: string, homepage?: string, keywords?: string[], licenses: object[], sources: object[],
 *   contributors?: object[],
 *   resources: { name: string, path: string, title?: string, description?: string,
 *     fields?: { name: string, type: string, description: string, constraints?: object }[],
 *     primaryKey?: string[] }[] }} spec
 */
export function dataPackage({ dir, resources, ...meta }) {
  return {
    $schema: "https://datapackage.org/profiles/2.0/datapackage.json",
    ...meta,
    resources: resources.map(({ fields, primaryKey, ...resource }) => {
      const { bytes, sha256 } = fileInfo(path.join(dir, resource.path));
      const csv = resource.path.endsWith(".csv");
      return {
        ...resource,
        ...(csv ? { type: "table" } : {}),
        format: csv ? "csv" : "json",
        mediatype: csv ? "text/csv" : "application/json",
        encoding: "utf-8",
        bytes,
        hash: `sha256:${sha256}`,
        ...(csv ? { dialect: CSV_DIALECT } : {}),
        ...(fields ? { schema: { fields, missingValues: [""], ...(primaryKey ? { primaryKey } : {}) } } : {}),
      };
    }),
  };
}
