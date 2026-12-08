// A foreign writer's output, checked in.
//
// qpdf 12.4.2 (through pikepdf) rewrote the same packet two ways: linearized, and
// with its objects packed into object streams and every stream compressed. Neither
// file is ours, which is the whole point — they stand in for what Acrobat or Preview
// does to a packet on save, and they are what caught this reader refusing a
// linearized file whose final trailer does not repeat /Root.
//
// Nothing here needs qpdf at run time: the files are the evidence.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { verifyPdf } from "../worker/verify.js";

const dir = new URL("./fixtures/qpdf/", import.meta.url);
const read = async (name) => new Uint8Array(await readFile(new URL(name, dir)));
const records = JSON.parse(await readFile(new URL("records.json", dir), "utf8"));
const lookup = async (hash) => records.find((r) => r.manifest_hash === hash) || null;

test("the packet itself is the delivered bytes", async () => {
  const result = await verifyPdf(await read("packet-original.pdf"), { lookup });
  assert.equal(result.verdict, "exact");
  assert.equal(result.manifestHash, records[0].manifest_hash);
});

for (const name of ["packet-linearized.pdf", "packet-objectstreams.pdf"]) {
  test(`${name} is read and verifies as content-identical`, async () => {
    const result = await verifyPdf(await read(name), { lookup });
    // A reader that rewrites the file must not make the packet unreadable, and must
    // not change which state it claims to be.
    assert.equal(result.verdict, "content-identical");
    assert.equal(result.manifestHash, records[0].manifest_hash);
    assert.equal(result.pagesCompared, 8, "every exhibit page was compared");
    assert.deepEqual(result.differ, [], "and none of them differs");
  });
}
