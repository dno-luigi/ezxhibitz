// The seal: a manifest hash taken before the PDF exists, embedded in it,
// registered at export, and read back by the layered verifier.
//
//   node --test test/seal.test.mjs
//
// No browser and no Cloudflare. The builder is a pure function of its arguments,
// the verifier takes its register as a callback, and the Worker's stores are Maps.
import assert from "node:assert/strict";
import test from "node:test";

import { buildPacket } from "../src/components/home/pdfBuild.js";
import { manifestFor, sha256Hex, groupedHash } from "../src/components/home/manifest.js";
import { inspectPages } from "../src/components/home/fingerprint.js";
import { verifyPdf, infoOf } from "../worker/verify.js";
import { handleUsage } from "../worker/usage.js";
import { bytesToStr, strToBytes } from "../src/components/home/bytes.js";

const SETTINGS = { style: "letters", prefix: "Exhibit", slip: true, pageNumbers: true, position: "top-right" };
const CHECK = "https://ezxhibitz.test/api/seal";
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
      await buildPacket(items, files, SETTINGS, { hash, title: items[0].title, checkUrl: `${CHECK}/${hash}`, timestamp })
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

function memEnv() {
  const kv = new Map();
  const r2 = new Map();
  const writes = [];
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
          return { success: true };
        },
        all: async () => ({ results: [] }),
        first: async () => null,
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
  };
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
