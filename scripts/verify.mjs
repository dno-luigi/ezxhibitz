#!/usr/bin/env node
// Check a sealed packet without a browser and without an account.
//
//   node scripts/verify.mjs packet.pdf
//   node scripts/verify.mjs packet.pdf --registry records.json
//   node scripts/verify.mjs packet.pdf --url https://ez.nspired.cc
//   node scripts/verify.mjs packet.pdf --url https://ez.nspired.cc/api/seal/<hash>
//
// --registry is a JSON file holding either an array of records or an object keyed
// by manifest hash, each record shaped like the register row:
//
//   { "manifest_hash": "...", "pdf_sha256": "...", "pages": ["..."], "exported_at": "..." }
//
// --url reads that record from the public register instead, at the address the
// record sheet prints. The reply carries the delivery hashes and dates only, so
// it proves the file is (or is not) one of the delivered bytes; page
// fingerprints stay in the register, and without them a re-save comes back
// manifest-only with the note saying why. Passing both uses the registry record.
//
// Without either the file still has its hash read out; there is just nothing to
// compare it against, so the verdict is unregistered.
//
// Exit status: 0 exact or content-identical, 1 manifest-only, 2 unregistered or
// no hash, 3 the file could not be read or the register could not be reached.
import { readFile } from "node:fs/promises";
import { verifyPdf, recordFromSeal } from "../worker/verify.js";
import { sha256Hex } from "../src/components/home/manifest.js";

const VALUE_FLAGS = new Set(["--registry", "--url"]);

function usage() {
  console.error(
    "usage: node scripts/verify.mjs <packet.pdf> [--registry records.json] [--url https://origin]",
  );
  process.exit(3);
}

const args = process.argv.slice(2);
const opts = {};
let file = null;
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (VALUE_FLAGS.has(a)) {
    opts[a.slice(2)] = args[i + 1] ?? null;
    i += 1;
    continue;
  }
  if (a.startsWith("--")) continue;
  if (!file) file = a;
}
if (!file) usage();

let records = null;
if (opts.registry) {
  const raw = JSON.parse(await readFile(opts.registry, "utf8"));
  records = Array.isArray(raw) ? Object.fromEntries(raw.map((r) => [r.manifest_hash, r])) : raw;
}

/** The register address for a hash: a bare origin, or the printed address itself. */
function endpoint(value, hash) {
  const clean = String(value).replace(/\/+$/, "");
  const printed = /^(.*\/api\/seal\/)([0-9a-f]{64})$/i.exec(clean);
  if (printed) return `${printed[1]}${hash}`;
  return `${clean}/api/seal/${hash}`;
}

async function fetchRecord(value, hash, fileSha256) {
  const url = endpoint(value, hash);
  let res;
  try {
    res = await fetch(url, { headers: { accept: "application/json" } });
  } catch (err) {
    console.error(`could not reach ${url}: ${err && err.message ? err.message : err}`);
    process.exit(3);
  }
  if (res.status === 404) {
    console.error(`no packet carries that hash at ${url}`);
    return null;
  }
  if (!res.ok) {
    console.error(`${url} answered ${res.status}`);
    process.exit(3);
  }
  let body;
  try {
    body = await res.json();
  } catch {
    console.error(`${url} did not answer with JSON`);
    process.exit(3);
  }
  const record = recordFromSeal(body, hash, fileSha256);
  if (!record) return null;
  // The printed address names one hash; a reply about another packet is not ours.
  if (record.manifest_hash !== hash) return null;
  return { ...record, from_url: url };
}

const bytes = new Uint8Array(await readFile(file));
const fileSha256 = await sha256Hex(bytes);
let registerUrl = null;

const lookup = async (hash) => {
  if (records && records[hash]) return records[hash];
  if (!opts.url) return null;
  const record = await fetchRecord(opts.url, hash, fileSha256);
  if (record) registerUrl = record.from_url;
  return record;
};

let result;
try {
  result = await verifyPdf(bytes, { lookup });
} catch (err) {
  console.error(`could not read ${file}: ${err && err.message ? err.message : err}`);
  process.exit(3);
}

const line = (label, value) => console.log(`${label.padEnd(18)}${value}`);
console.log("");
console.log(`VERDICT         ${result.verdict}`);
line("file", result.fileSha256);
line("manifest hash", result.manifestHash || "(none found)");
line("found in", result.from || "(nowhere)");
if (opts.registry) line("registry", opts.registry);
if (registerUrl) line("register", registerUrl);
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
