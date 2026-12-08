// A packet that a reader has updated in place.
//
// A PDF is updated in place the only way it can be: the file keeps every byte it had
// and appends the changed objects, a new cross-reference section and a new trailer.
// That trailer names the catalog the document now is, and it sits after the trailer
// the file started with, which still names the old one. Both catalogs are live in the
// file, so which trailer a reader trusts is a decision it makes, not a fact in the file.
//
// test/fixtures/incremental/two-trailers.pdf is the delivered packet (the same bytes as
// fixtures/qpdf/packet-original.pdf, nine pages) followed by one incremental save by a
// foreign writer, MuPDF 1.28.6 through PyMuPDF 2.2. The update adds a new catalog whose
// page tree holds the first exhibit page alone and points the appended trailer at it:
//
//   trailer at 15209  << /Size 33 /Root 1 0 R ... >>        nine pages, what the file was
//   trailer at 15557  << /Size 35 /Root 34 0 R ... /Prev 14539 >>  one page, what it is
//
// An independent reader agrees the document is the one-page version, which is why the
// expectation below is one page and not nine: this must not encode one reader's taste.
// The reader used to stop at the first trailer it met, so an updated packet reported the
// catalog it started with — a stale answer, silently.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { parsePdf } from "../src/components/home/pdfRead.js";

const bytes = new Uint8Array(
  await readFile(new URL("./fixtures/incremental/two-trailers.pdf", import.meta.url)),
);
const text = new TextDecoder("latin1").decode(bytes);

const trailers = [...text.matchAll(/\btrailer\b/g)];
const roots = trailers.map((t) => {
  const m = /\/Root\s+(\d+)\s+\d+\s+R/.exec(text.slice(t.index, t.index + 4096));
  return m ? +m[1] : null;
});

test("the fixture carries two trailers naming two different catalogs", () => {
  assert.equal(trailers.length, 2);
  assert.ok(roots[0] != null && roots[1] != null, "both trailers name a catalog");
  assert.notEqual(roots[0], roots[1]);
  assert.ok(trailers[1].index > trailers[0].index, "the update is the later one");
});

test("the newest trailer wins, not the first one met", async () => {
  const { pages, objs } = await parsePdf(bytes);
  assert.equal(pages.length, 1, "the catalog the file now is, not the one it started with");
  assert.ok(objs.has(roots[1]), "and it is the catalog the appended trailer names");
});

test("the original packet still reads as the nine pages it is", async () => {
  const original = new Uint8Array(
    await readFile(new URL("./fixtures/qpdf/packet-original.pdf", import.meta.url)),
  );
  const { pages } = await parsePdf(original);
  assert.equal(pages.length, 9);
});
