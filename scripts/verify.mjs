#!/usr/bin/env node
// Check a sealed packet without a browser and without an account.
//
//   node scripts/verify.mjs packet.pdf
//   node scripts/verify.mjs packet.pdf --registry records.json
//
// --registry is a JSON file holding either an array of records or an object
// keyed by manifest hash, each record shaped like the register row:
//
//   { "manifest_hash": "...", "pdf_sha256": "...", "pages": ["..."], "exported_at": "..." }
//
// Without it the run still extracts the hash from the file and says whether the
// bytes match a record; it just has nothing to compare against, so the verdict is
// unregistered for anything that is not readable.
//
// Exit status: 0 exact or content-identical, 1 manifest-only, 2 unregistered or
// no hash, 3 the file could not be read. CI can act on that alone.
import { readFile } from "node:fs/promises";
import { verifyPdf } from "../worker/verify.js";

function usage() {
  console.error("usage: node scripts/verify.mjs <packet.pdf> [--registry records.json]");
  process.exit(3);
}

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const flag = args.indexOf("--registry");
const registryPath = flag >= 0 ? args[flag + 1] : null;
if (!file) usage();

let records = null;
if (registryPath) {
  const raw = JSON.parse(await readFile(registryPath, "utf8"));
  records = Array.isArray(raw) ? Object.fromEntries(raw.map((r) => [r.manifest_hash, r])) : raw;
}

const bytes = new Uint8Array(await readFile(file));
let result;
try {
  result = await verifyPdf(bytes, {
    lookup: async (hash) => (records ? records[hash] || null : null),
  });
} catch (err) {
  console.error(`could not read ${file}: ${err && err.message ? err.message : err}`);
  process.exit(3);
}

const line = (label, value) => console.log(`${label.padEnd(16)}${value}`);
console.log("");
console.log(`VERDICT         ${result.verdict}`);
line("file", result.fileSha256);
line("manifest hash", result.manifestHash || "(none found)");
line("found in", result.from || "(nowhere)");
if (result.record) {
  line("registered", `${result.record.exported_at || "(no date)"}`);
  line("record bytes", result.record.pdf_sha256);
}
if (result.pagesCompared) line("pages compared", String(result.pagesCompared));
if (result.differ?.length) line("pages that differ", result.differ.slice(0, 40).join(", "));
if (result.note) line("note", result.note);
console.log("");

const code = { exact: 0, "content-identical": 0, "manifest-only": 1 }[result.verdict] ?? 2;
process.exit(code);
