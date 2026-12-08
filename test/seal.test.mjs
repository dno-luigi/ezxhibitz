// The seal: a manifest hash taken before the PDF exists, embedded in it,
// registered at export, and read back by the layered verifier.
//
//   node --test test/seal.test.mjs
//
// No browser and no Cloudflare. The builder is a pure function of its arguments,
// the verifier takes its register as a callback, and the Worker's stores are Maps.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { buildPacket } from "../src/components/home/pdfBuild.js";
import { manifestFor, sha256Hex, groupedHash } from "../src/components/home/manifest.js";
import { inspectPages } from "../src/components/home/fingerprint.js";
import { checkUrlFor, CHECK_ORIGIN } from "../src/components/home/checkUrl.js";
import { planPages } from "../src/lib/packet.js";
import { verifyPdf, infoOf, recordFromSeal } from "../worker/verify.js";
import { handleUsage } from "../worker/usage.js";
import { bytesToStr, strToBytes } from "../src/components/home/bytes.js";

const SETTINGS = { style: "letters", prefix: "Exhibit", slip: true, pageNumbers: true, position: "top-right" };
// The address the app prints is the fixed origin from checkUrl.js (Gate 0). The
// fixtures build against it, so the sheet these tests read is the sheet that ships.
const CHECK = `${CHECK_ORIGIN}/api/seal`;
const T1 = "2026-12-08T10:00:00.000Z";
const T2 = "2026-12-09T11:30:00.000Z";
const enc = new TextEncoder();

const MOTION = ["MOTION TO COMPEL", "Comes now the plaintiff and moves the court.", "Respectfully submitted."];
const NOTICE = ["NOTICE OF HEARING", "Please take notice that the motion will be heard."];

const item = (id, title, lines) => ({
  id,
  name: `${title.replace(/\s+/g, "-").toLowerCase()}.docx`,
  title,
  kind: "Word",
  pageCount: Math.max(1, Math.ceil(lines.length / 43)),
  status: "ready",
});

/** A two-exhibit packet. `tamper` changes one original byte; `reverse` swaps the order. */
function packet({ reverse = false, tamper = false } = {}) {
  const motion = item("a", "Motion to compel", MOTION);
  const notice = item("b", "Notice of hearing", NOTICE);
  const files = new Map([
    ["a", { buffer: enc.encode(tamper ? "the altered motion, byte for byte" : "the original motion, byte for byte").buffer, data: { lines: MOTION } }],
    ["b", { buffer: enc.encode("the original notice, byte for byte").buffer, data: { lines: NOTICE } }],
  ]);
  return { items: reverse ? [notice, motion] : [motion, notice], files };
}

async function sealed({ reverse = false, tamper = false } = {}, timestamp = T1, hashOverride = null) {
  const { items, files } = packet({ reverse, tamper });
  const manifest = await manifestFor(items, files, SETTINGS);
  const hash = hashOverride || manifest.hash;
  const bytes = new Uint8Array(
    await (
      await buildPacket(items, files, SETTINGS, { hash, title: items[0].title, checkUrl: checkUrlFor(hash), timestamp })
    ).arrayBuffer(),
  );
  return { bytes, manifest, hash, items, files };
}

/** What the register would hold for this delivery. */
async function recordFor({ bytes, manifest }) {
  const { pages } = await inspectPages(bytes);
  return {
    manifest_hash: manifest.hash,
    pdf_sha256: await sha256Hex(bytes),
    pages: pages.slice(0, -1).map((p) => p.fingerprint),
    exported_at: T1,
  };
}

const lookup = (record) => async (hash) => (record && record.manifest_hash === hash ? record : null);

test("the manifest hashes the originals, and nothing that varies between runs", async () => {
  const { items, files } = packet();
  const manifest = await manifestFor(items, files, SETTINGS);
  assert.match(manifest.hash, /^[0-9a-f]{64}$/);
  assert.deepEqual(
    manifest.files.map((f) => f.name),
    ["motion-to-compel.docx", "notice-of-hearing.docx"],
  );
  assert.equal(manifest.files[0].sha256, await sha256Hex(enc.encode("the original motion, byte for byte").buffer));
  // No timestamp, no path, no machine in the bytes the hash covers.
  assert.ok(!/20\d\d-\d\d-\d\dT/.test(manifest.json), "no timestamp in the manifest");
  assert.ok(!manifest.json.includes("/"), "no path separator in the manifest");
  assert.ok(manifest.json.startsWith('{"version":1,"files":['), "fixed key order");
});

test("two exports of one state are byte-identical when the timestamp is pinned", async () => {
  const a = await sealed({}, T1);
  const b = await sealed({}, T1);
  assert.deepEqual([...a.bytes], [...b.bytes], "identical bytes, so identical file hash");
  assert.equal(await sha256Hex(a.bytes), await sha256Hex(b.bytes));
});

test("with the clock free, only the two date strings differ", async () => {
  const a = await sealed({}, T1);
  const b = await sealed({}, T2);
  assert.notEqual(await sha256Hex(a.bytes), await sha256Hex(b.bytes), "different delivery, different bytes");
  assert.equal(infoOf(bytesToStr(a.bytes)).manifestHash, infoOf(bytesToStr(b.bytes)).manifestHash, "same manifest hash");
  // The two dates in /Info and the one printed on the sheet: the sheet says when
  // the packet was exported, which is the only thing about it that is a date.
  const flat = (bytes) =>
    bytesToStr(bytes)
      .replace(/D:\d{14}Z/g, "D:FIXED")
      .replace(/Exported \d{4}-\d{2}-\d{2}/g, "Exported FIXED");
  assert.equal(flat(a.bytes), flat(b.bytes), "the dates are the only difference");
  // The trailer /ID is derived from the manifest hash, not generated.
  const id = (bytes) => /\/ID \[<([0-9a-f]{32})> <([0-9a-f]{32})>\]/.exec(bytesToStr(bytes));
  assert.equal(id(a.bytes)[1], id(b.bytes)[1]);
  assert.equal(id(a.bytes)[1], a.manifest.hash.slice(0, 32));
});

test("one changed byte, or a reordered packet, changes the manifest hash", async () => {
  const original = await sealed();
  const tampered = await sealed({ tamper: true });
  const reordered = await sealed({ reverse: true });
  assert.notEqual(tampered.manifest.hash, original.manifest.hash);
  assert.notEqual(reordered.manifest.hash, original.manifest.hash);
  // Same file, same name, different bytes: the hash is what moved, not the listing.
  assert.equal(tampered.manifest.files[0].name, original.manifest.files[0].name);
  assert.notEqual(tampered.manifest.files[0].sha256, original.manifest.files[0].sha256);
});

test("the hash is in /Info and back on the printed sheet, grouped the same way", async () => {
  const { bytes, manifest } = await sealed();
  const info = infoOf(bytes);
  assert.equal(info.manifestHash, manifest.hash);
  assert.equal(info.title, "Motion to compel");
  assert.match(info.created, /^D:\d{14}Z$/);
  const { pages } = await inspectPages(bytes);
  const sheet = pages[pages.length - 1];
  assert.ok(sheet.text.includes(groupedHash(manifest.hash)), "the sheet carries the grouped hash");
  assert.ok(sheet.text.includes(CHECK), "and the address to check it at");
  assert.ok(sheet.text.includes(manifest.hash), "printed whole, not shortened");
  assert.equal(pages.length, 4, "two exhibit pages, one slip sheet, one record sheet");
});

test("a delivered file verifies as exact", async () => {
  const p = await sealed();
  const result = await verifyPdf(p.bytes, { lookup: lookup(await recordFor(p)) });
  assert.equal(result.verdict, "exact");
  assert.equal(result.fileSha256, (await recordFor(p)).pdf_sha256);
});

test("a file saved again verifies as content-identical, with the same manifest", async () => {
  const delivered = await sealed({}, T1);
  const record = await recordFor(delivered);
  const resaved = await sealed({}, T2); // new bytes, same packet state
  const result = await verifyPdf(resaved.bytes, { lookup: lookup(record) });
  assert.notEqual(result.fileSha256, record.pdf_sha256, "the bytes really did change");
  assert.equal(result.verdict, "content-identical");
  assert.equal(result.manifestHash, record.manifest_hash);
});

test("edited pages on a registered packet are manifest-only, and named", async () => {
  const delivered = await sealed();
  const record = await recordFor(delivered);
  // Same manifest hash, different pages: the file claims the old state.
  const edited = await sealed({ reverse: true }, T1, delivered.manifest.hash);
  const result = await verifyPdf(edited.bytes, { lookup: lookup(record) });
  assert.equal(result.verdict, "manifest-only");
  assert.deepEqual(result.differ, [1, 2, 3], "the three exhibit pages, and not the sheet");
});

test("an unknown hash is unregistered, and a plain PDF has no hash at all", async () => {
  const p = await sealed();
  const unregistered = await verifyPdf(p.bytes, { lookup: lookup(null) });
  assert.equal(unregistered.verdict, "unregistered");
  assert.equal(unregistered.from, "info");

  const { items, files } = packet();
  const plain = new Uint8Array(await (await buildPacket(items, files, SETTINGS)).arrayBuffer());
  const bare = await verifyPdf(plain, { lookup: lookup(null) });
  assert.equal(bare.verdict, "no-hash");
  assert.equal(bare.manifestHash, null);
});

test("when a reader drops /Info, the printed sheet still answers", async () => {
  const p = await sealed();
  const record = await recordFor(p);
  // What a re-save that loses the information dictionary leaves behind.
  const stripped = strToBytes(bytesToStr(p.bytes).replace(/\/Info \d+ 0 R/g, ""));
  const result = await verifyPdf(stripped, { lookup: lookup(record) });
  assert.equal(result.from, "sheet");
  assert.equal(result.manifestHash, record.manifest_hash);
  assert.equal(result.verdict, "content-identical");
});

test("the printed check address is the fixed origin, not wherever the packet was built", async () => {
  assert.equal(CHECK_ORIGIN, "https://ez.nspired.cc");
  assert.equal(checkUrlFor("ab"), "https://ez.nspired.cc/api/seal/ab");
  // useBuilder is the only place that decides the address; consulting location
  // would bake a preview origin into a packet that outlives the preview.
  const source = await readFile(new URL("../src/components/home/useBuilder.js", import.meta.url), "utf8");
  assert.ok(!/location\.origin/.test(source), "no location.origin in the export path");
  const { bytes } = await sealed();
  const { pages } = await inspectPages(bytes);
  assert.ok(pages[pages.length - 1].text.includes(CHECK_ORIGIN), "and the sheet prints it");
});

test("the page count on screen is the page count of the file, record sheet included", async () => {
  const { items } = packet();
  const plan = planPages(items, SETTINGS);
  assert.equal(plan.total, 3, "two exhibit pages and one slip sheet");
  assert.equal(plan.fileTotal, 4, "plus the record sheet");
  const { bytes } = await sealed();
  const { pages } = await inspectPages(bytes);
  assert.equal(pages.length, plan.fileTotal, "the file holds what the screen said");
  // Decision 5: the stamp counts the same file, and the sheet it counts is unnumbered.
  assert.match(pages[0].text, /Page 1 of 4/, "the first exhibit page counts the sheet");
  assert.ok(!/Page \d+ of \d+/.test(pages[pages.length - 1].text), "the record sheet carries no number");

  // A build with no sheet must not claim a page it did not write.
  const plain = new Uint8Array(await (await buildPacket(items, packet().files, SETTINGS)).arrayBuffer());
  const bare = await inspectPages(plain);
  assert.equal(bare.pages.length, plan.total);
  assert.match(bare.pages[0].text, /Page 1 of 3/, "counts only what it wrote");
});

test("a public register reply proves the delivered bytes, and says what it cannot prove", async () => {
  const p = await sealed();
  const record = await recordFor(p);
  const body = {
    manifest_hash: record.manifest_hash,
    deliveries: [
      { pdf_sha256: "b".repeat(64), exported_at: T2 },
      { pdf_sha256: record.pdf_sha256, exported_at: T1 },
    ],
  };
  // The delivery that matches the file is the record, not simply the newest one.
  const fromPublic = recordFromSeal(body, record.manifest_hash, await sha256Hex(p.bytes));
  assert.equal(fromPublic.pdf_sha256, record.pdf_sha256);
  assert.deepEqual(fromPublic.pages, [], "a public reply carries no page fingerprints");
  assert.equal((await verifyPdf(p.bytes, { lookup: async () => fromPublic })).verdict, "exact");

  // The same packet saved again: the manifest still proves, the pages are not
  // compared because nobody sent fingerprints — said plainly, not guessed at.
  const resaved = await sealed({}, T2);
  const again = recordFromSeal(body, record.manifest_hash, await sha256Hex(resaved.bytes));
  const result = await verifyPdf(resaved.bytes, { lookup: async () => again });
  assert.equal(result.verdict, "manifest-only");
  assert.equal(result.note, "the record carries no page fingerprints");

  assert.equal(recordFromSeal({ manifest_hash: "x", deliveries: [] }, "x"), null);
  assert.equal(recordFromSeal({ deliveries: [{ pdf_sha256: "nope" }] }, "x"), null);
});

/**
 * The Worker's stores as Maps. The seals table behaves as D1 does: INSERT OR IGNORE
 * reports success with meta.changes = 0 when the row is already there, and `first`
 * reads back what was written — which is what decides "registered" now.
 * failInsert makes the write throw; ignoreInsert makes it vanish silently, the way a
 * refused constraint does.
 */
function memEnv({ failInsert = null, ignoreInsert = false } = {}) {
  const kv = new Map();
  const r2 = new Map();
  const writes = [];
  const seals = new Map();
  const DB = {
    prepare(sql) {
      const stmt = {
        sql,
        args: [],
        bind(...args) {
          stmt.args = args;
          return stmt;
        },
        run: async () => {
          writes.push({ sql, args: stmt.args });
          if (!/INSERT OR IGNORE INTO seals/.test(sql)) return { success: true, meta: { changes: 1 } };
          if (failInsert) throw failInsert;
          if (ignoreInsert) return { success: true, meta: { changes: 0 } };
          const key = `${stmt.args[0]}|${stmt.args[1]}`;
          if (seals.has(key)) return { success: true, meta: { changes: 0 } };
          seals.set(key, { pdf_sha256: stmt.args[1] });
          return { success: true, meta: { changes: 1 } };
        },
        all: async () => ({ results: [] }),
        first: async () => seals.get(`${stmt.args[0]}|${stmt.args[1]}`) || null,
      };
      return stmt;
    },
    batch: async (list) => list.map(() => ({ success: true })),
  };
  return {
    env: {
      DB,
      KV: {
        get: async (k) => (kv.has(k) ? kv.get(k) : null),
        put: async (k, v) => void kv.set(k, v),
        delete: async (k) => void kv.delete(k),
      },
      FILES: {
        get: async (k) => (r2.has(k) ? { json: async () => JSON.parse(r2.get(k)) } : null),
        put: async (k, v) => void r2.set(k, String(v)),
      },
    },
    writes,
    seals,
  };
}

/** Run `fn` with console.error captured, so a test can read what the Worker logged. */
async function captureErrors(fn) {
  const logged = [];
  const real = console.error;
  console.error = (...args) => logged.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(" "));
  try {
    await fn();
  } finally {
    console.error = real;
  }
  return logged;
}

const usageReq = () =>
  new Request("https://ezxhibitz.test/api/site/ezxhibitz/usage", { method: "POST" });

const sealBody = (p) => ({
  op: "consume",
  pages: 2,
  sig: "a1b2c3d4",
  seal: {
    manifestHash: p.manifest.hash,
    manifest: p.manifest.json,
    pdfSha256: "",
    pages: [],
    exportedAt: T1,
    checkUrl: `${CHECK}/${p.manifest.hash}`,
  },
});

test("the export registers the seal, once per delivery, and never rewrites a row", async () => {
  const p = await sealed();
  const { env, writes } = memEnv();
  const seal = {
    manifestHash: p.manifest.hash,
    manifest: p.manifest.json,
    pdfSha256: await sha256Hex(p.bytes),
    pages: (await inspectPages(p.bytes)).pages.map((page) => page.fingerprint),
    exportedAt: T1,
    checkUrl: `${CHECK}/${p.manifest.hash}`,
  };

  const first = await handleUsage(usageReq(), env, { op: "consume", pages: 2, sig: "a1b2c3d4", seal });
  assert.equal((await first.json()).registered, true);

  const insert = writes.find((w) => w.sql.includes("INSERT OR IGNORE INTO seals"));
  assert.ok(insert, "the seal was written");
  assert.equal(insert.args[0], seal.manifestHash);
  assert.equal(insert.args[1], seal.pdfSha256);
  assert.equal(JSON.parse(insert.args[3]).length, seal.pages.length);
  assert.match(insert.sql, /INSERT OR IGNORE/, "append-only: an existing row is left alone");
});

test("a malformed seal is dropped whole, and the export still goes through", async () => {
  const { env, writes } = memEnv();
  const res = await handleUsage(usageReq(), env, {
    op: "consume",
    pages: 1,
    seal: { manifestHash: "not-a-hash", pdfSha256: "also-not", pages: ["nope"] },
  });
  const body = await res.json();
  assert.equal(body.allowed, true);
  assert.equal(body.registered, false);
  assert.equal(writes.filter((w) => w.sql.includes("seals")).length, 0);
});

test("a refused export registers nothing", async () => {
  const p = await sealed();
  const { env, writes } = memEnv();
  const body = sealBody(p);
  body.seal.pdfSha256 = await sha256Hex(p.bytes);
  // A new signature each time: a re-export of the same packet inside the week is
  // free by design, so only a different packet spends the allowance.
  for (let i = 0; i < 3; i += 1) await handleUsage(usageReq(), env, { ...body, sig: `a1b2c3d${i}` });
  const before = writes.filter((w) => w.sql.includes("seals")).length;
  const refused = await handleUsage(usageReq(), env, { ...body, sig: "a1b2c3d9" });
  const out = await refused.json();
  assert.equal(out.allowed, false);
  assert.equal(writes.filter((w) => w.sql.includes("seals")).length, before, "nothing registered for a packet not handed over");
});

/** A seal the Worker accepts whole: two 64-hex hashes and nothing else wrong. */
async function goodSeal(p) {
  return {
    manifestHash: p.manifest.hash,
    manifest: p.manifest.json,
    pdfSha256: await sha256Hex(p.bytes),
    pages: [],
    exportedAt: T1,
    checkUrl: `${CHECK}/${p.manifest.hash}`,
  };
}

// The production failure of 2026-12-08 (NOTEPAD AO): the packet printed a check
// address and the register held no row. A failed write must now say so, in the
// reply and in the log, or the export screen cannot refuse the packet.
test("an insert that throws is reported as not registered, with the error and its reason", async () => {
  const p = await sealed();
  const { env } = memEnv({ failInsert: new Error("D1_ERROR: no such table: main.seals") });
  const body = { op: "consume", pages: 2, sig: "f1e2d3c4", seal: await goodSeal(p) };
  let out;
  const logged = await captureErrors(async () => {
    out = await (await handleUsage(usageReq(), env, body)).json();
  });

  assert.equal(out.allowed, true, "the export itself is still allowed");
  assert.equal(out.registered, false, "and the packet is not registered");
  assert.ok(logged.some((l) => /seal not registered: the insert threw\. Error: D1_ERROR: no such table: main\.seals/.test(l)), "the log names the error");
  assert.ok(logged.some((l) => l.includes(`manifest hash ${p.manifest.hash}`)), "and the record it was for");
});

test("an insert that D1 ignores writes no row, and that is not reported as registered", async () => {
  const p = await sealed();
  const { env, seals } = memEnv({ ignoreInsert: true });
  const body = { op: "consume", pages: 2, sig: "f1e2d3c5", seal: await goodSeal(p) };
  let out;
  const logged = await captureErrors(async () => {
    out = await (await handleUsage(usageReq(), env, body)).json();
  });

  assert.equal(seals.size, 0, "nothing was written");
  assert.equal(out.registered, false);
  assert.ok(logged.some((l) => /the insert was ignored and no row was written/.test(l)), "the reason is logged");
});

test("a seal the Worker refuses to parse is logged, not swallowed", async () => {
  const { env } = memEnv();
  const body = { op: "consume", pages: 1, sig: "f1e2d3c6", seal: { manifestHash: "abc", pdfSha256: "def" } };
  let out;
  const logged = await captureErrors(async () => {
    out = await (await handleUsage(usageReq(), env, body)).json();
  });
  assert.equal(out.registered, false);
  assert.ok(logged.some((l) => /not 64 hex characters/.test(l)), "the log says which hash was wrong");
});

// The flag only guards the packet if the screen obeys it. Reading the source is the
// check this repository uses for the export path (see the check-address test above).
test("the export screen refuses to hand over a packet the server did not register", async () => {
  const source = await readFile(new URL("../src/components/home/ExportStage.jsx", import.meta.url), "utf8");
  const guard = source.indexOf("next.registered === false");
  assert.ok(guard > 0, "the registered flag is read");
  assert.ok(guard < source.indexOf("URL.createObjectURL"), "before the file is handed over");
  assert.ok(source.includes('setError("seal")'), "and it shows the seal error");
  assert.ok(source.includes("COPY.errSeal"), "with its own wording, not the generic one");
  const copy = await readFile(new URL("../src/data/business.js", import.meta.url), "utf8");
  assert.match(copy, /errSeal: "Your packet was not handed over\./, "the wording says the packet did not leave");
});

// The preview is the path the first production packet took (NOTEPAD AO): it never
// asks the server, so its sheet must not read like a delivered one.
test("a preview prints PREVIEW - NOT REGISTERED, and no check address", async () => {
  const { items, files } = packet();
  const manifest = await manifestFor(items, files, SETTINGS);
  const build = async (seal) =>
    new Uint8Array(
      await (await buildPacket(items, files, SETTINGS, { hash: manifest.hash, title: items[0].title, timestamp: T1, ...seal })).arrayBuffer(),
    );

  const previewBytes = await build({ preview: true, checkUrl: "" });
  const preview = await inspectPages(previewBytes);
  const sheet = preview.pages[preview.pages.length - 1].text;
  assert.ok(sheet.includes("PREVIEW - NOT REGISTERED"), "the sheet says what it is");
  assert.ok(sheet.includes("Preview built"), "and does not claim to be an export");
  assert.ok(!sheet.includes("Check the record at"), "no address, because no record exists");
  assert.ok(!sheet.includes(CHECK_ORIGIN));
  assert.ok(!bytesToStr(previewBytes).includes("/EZCheck"), "and none in the file either");
  assert.ok(sheet.includes(groupedHash(manifest.hash)), "the hash stays: it describes the exhibits");

  const deliveredBytes = await build({ checkUrl: checkUrlFor(manifest.hash) });
  const delivered = await inspectPages(deliveredBytes);
  const real = delivered.pages[delivered.pages.length - 1].text;
  assert.ok(real.includes(CHECK_ORIGIN), "a real export still prints the address");
  assert.ok(!real.includes("PREVIEW"), "and never the preview label");
  assert.equal(preview.pages.length, delivered.pages.length, "the same packet, one page count");

  // And only the preview asks for the preview sheet.
  const strip = await readFile(new URL("../src/components/home/PreviewStrip.jsx", import.meta.url), "utf8");
  assert.ok(strip.includes("b.build({ preview: true })"), "the preview says so when it builds");
  const stage = await readFile(new URL("../src/components/home/ExportStage.jsx", import.meta.url), "utf8");
  assert.ok(!stage.includes("preview: true"), "the export path never does");
});
