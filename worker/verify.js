// The layered verifier.
//
// Input: the bytes of a PDF, plus a way to look a manifest hash up in the
// register. Output: a verdict, the record if there is one, and the evidence each
// layer used. Layers run in order, and a later layer only runs when the earlier
// one passed.
//
//   L0 exact file      SHA-256 of the whole file     this is the delivered file, bit for bit
//   L1 manifest        hash from /Info, else from    this packet state was registered at export
//                      the printed verification sheet
//   L2 content         per-page fingerprints         these are the pages that were exported
//
// The verdicts, tried in this order:
//
//   exact              L0 matches. The file is the one that was delivered.
//   content-identical  L1 matches and every page fingerprint matches. The bytes
//                      differ because the file was saved again, and the reader
//                      can be named by whoever calls this.
//   manifest-only      L1 matches but at least one page does not. Either the pages
//                      were edited, or a re-save re-coded text the verifier cannot
//                      read the same way twice. `differ` says which pages.
//   unregistered       a hash was found but no record carries it.
//   no-hash            neither /Info nor the printed sheet yielded a hash.
//
// It ships as one function, importable by the Worker and by scripts/verify.mjs,
// so CI can run it over fixture PDFs without a browser or an account.
import { bytesToStr } from "../src/components/home/bytes.js";
import { entries } from "../src/components/home/pdfRead.js";
import { inspectPages } from "../src/components/home/fingerprint.js";
import { sha256Hex, ungroupHash } from "../src/components/home/manifest.js";

const literal = (value) => {
  const m = /^\(([\s\S]*)\)$/.exec(String(value || "").trim());
  if (!m) return null;
  return m[1].replace(/\\([nrtbf()\\])/g, (all, e) => ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" })[e] ?? e);
};

/**
 * The document information dictionary, from the trailer or the cross-reference
 * stream, whichever carries it. Our own writer writes a plain /Info object; a
 * re-save usually keeps or rewrites it the same way, and when it does not, the
 * printed sheet is the fallback.
 */
export function infoOf(bytes) {
  const text = bytesToStr(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  const refs = [...text.matchAll(/\/Info\s+(\d+)\s+\d+\s+R/g)];
  if (!refs.length) return {};
  const num = refs[refs.length - 1][1];
  const at = text.lastIndexOf(`${num} 0 obj`);
  if (at < 0) return {};
  const end = text.indexOf("endobj", at);
  const e = entries(text.slice(at, end < 0 ? text.length : end));
  return {
    manifestHash: e.EZManifestHash ? literal(e.EZManifestHash.value) : null,
    checkUrl: e.EZCheck ? literal(e.EZCheck.value) : null,
    title: e.EZTitle ? literal(e.EZTitle.value) : null,
    created: e.CreationDate ? literal(e.CreationDate.value) : null,
    producer: e.Producer ? literal(e.Producer.value) : null,
  };
}

/**
 * The record a public register reply stands for.
 *
 * GET /api/seal/<hash> answers with the delivery hashes and dates and nothing
 * else — the page fingerprints stay in the register, because a fingerprint of a
 * page is something you can test a guess against. So a record built from it has
 * no pages: a file that is not one of the delivered bytes comes back
 * manifest-only with that reason said plainly, never content-identical on
 * evidence nobody sent.
 *
 * When the file matches one of several deliveries, that delivery is the record;
 * otherwise the earliest one is, since the register is append-only.
 */
export function recordFromSeal(body, hash, fileSha256 = null) {
  const list = Array.isArray(body?.deliveries)
    ? body.deliveries.filter((d) => d && typeof d.pdf_sha256 === "string" && /^[0-9a-f]{64}$/i.test(d.pdf_sha256))
    : [];
  if (!list.length) return null;
  const wanted = String(fileSha256 || "").toLowerCase();
  const match = wanted ? list.find((d) => d.pdf_sha256.toLowerCase() === wanted) : null;
  const oldest = [...list].sort((a, b) => String(a.exported_at || "").localeCompare(String(b.exported_at || "")))[0];
  const pick = match || oldest;
  return {
    manifest_hash: String(body?.manifest_hash || hash || "").toLowerCase(),
    pdf_sha256: pick.pdf_sha256.toLowerCase(),
    exported_at: String(pick.exported_at || ""),
    pages: [],
  };
}

/**
 * Verify one PDF.
 *
 * lookup(manifestHash) resolves to the register record, or null:
 *   { manifest_hash, pdf_sha256, pages: [fingerprint...], exported_at }
 * It is a function so the Worker can read D1 and a test can hand over an object.
 */
export async function verifyPdf(input, { lookup = null } = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const fileSha256 = await sha256Hex(bytes);
  const info = infoOf(bytes);
  const { pages } = await inspectPages(bytes);

  // The last page is the verification sheet: it carries the hash, so it is kept
  // out of the page list rather than hashing a page about hashing.
  const exhibit = pages.slice(0, -1);
  const sheet = pages.length ? pages[pages.length - 1] : null;

  let manifestHash = info.manifestHash || null;
  let from = manifestHash ? "info" : null;
  if (!manifestHash && sheet) {
    manifestHash = ungroupHash(sheet.text);
    if (manifestHash) from = "sheet";
  }

  if (!manifestHash) {
    return { verdict: "no-hash", from: null, manifestHash: null, fileSha256, pagesCompared: 0, differ: [], info, sheet };
  }

  const record = lookup ? await lookup(manifestHash) : null;
  if (!record) {
    return { verdict: "unregistered", from, manifestHash, fileSha256, pagesCompared: 0, differ: [], record: null, info, sheet };
  }

  if (String(record.pdf_sha256 || "") === fileSha256) {
    return { verdict: "exact", from, manifestHash, fileSha256, pagesCompared: 0, differ: [], record, info, sheet };
  }

  const expected = Array.isArray(record.pages) ? record.pages : [];
  if (!expected.length) {
    // Sealed before page fingerprints were kept: the manifest is proven and the
    // pages are not. Said plainly rather than guessed at.
    return {
      verdict: "manifest-only",
      from,
      manifestHash,
      fileSha256,
      pagesCompared: 0,
      differ: [],
      note: "the record carries no page fingerprints",
      record,
      info,
      sheet,
    };
  }

  const differ = [];
  for (let i = 0; i < Math.max(expected.length, exhibit.length); i += 1) {
    if (expected[i] !== exhibit[i]?.fingerprint) differ.push(i + 1);
  }

  return {
    verdict: differ.length ? "manifest-only" : "content-identical",
    from,
    manifestHash,
    fileSha256,
    pagesCompared: exhibit.length,
    differ,
    record,
    info,
    sheet,
  };
}
