#!/usr/bin/env node
// A sealed packet built without a browser, for exercising the verifier.
//
//   node scripts/fixture.mjs [outDir]        default: ./.fixture
//
// Four exhibits, so every item kind the builder accepts is in one packet: a Word
// document (text our own writer emits), an imported two-page PDF, a JPG and a
// PNG. It writes the packet plus the two files the protocol compares against, and
// the register row scripts/verify.mjs needs.
//
// What it can and cannot prove: the three layers over every item kind. It is not
// a reader. Only a real program re-saving the file exercises L2 against a foreign
// writer, which is the GUI protocol's job, not this script's.
//
// The two image exhibits carry a 1x1 baseline JPEG. This machine has no image
// encoder and the builder stores every image as JPEG, so a real photo is what a
// person adds in the app; here the picture is a stand-in and a page's identity is
// its size. Nothing in the verifier looks at pixels.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildPacket } from "../src/components/home/pdfBuild.js";
import { manifestFor, sha256Hex } from "../src/components/home/manifest.js";
import { inspectPages } from "../src/components/home/fingerprint.js";
import { checkUrlFor } from "../src/components/home/checkUrl.js";
import { planPages } from "../src/lib/packet.js";
import { bytesToStr } from "../src/components/home/bytes.js";

const OUT = process.argv[2] || ".fixture";
const SETTINGS = { style: "letters", prefix: "Exhibit", slip: true, pageNumbers: true, position: "top-right" };
const PINNED = "2026-12-08T10:00:00.000Z"; // the delivery
const LATER = "2026-12-08T15:30:00.000Z"; // the same state, saved again

const MOTION = [
  "MOTION TO COMPEL",
  "Comes now the plaintiff, by and through counsel, and moves the court for an order",
  "compelling the defendant to produce the documents requested on March 3.",
  "The request was served forty-two days ago. No objection was filed. No documents",
  "have been produced. Counsel conferred twice, on April 2 and April 9, and no",
  "date certain was offered.",
  "WHEREFORE the plaintiff asks the court to compel production within ten days.",
  "Respectfully submitted this 12th day of April.",
];
const NOTICE = ["NOTICE OF HEARING", "Please take notice that the motion will be heard."];
for (let i = 1; i <= 60; i += 1) NOTICE.push(`Line ${i} of the notice, so the imported exhibit runs to two pages.`);

const enc = new TextEncoder();
const line = (kind, title, pageCount) => ({
  id: title.replace(/\s+/g, "-").toLowerCase(),
  name: `${title.replace(/\s+/g, "-").toLowerCase()}.${kind === "PDF" ? "pdf" : kind === "Word" ? "docx" : "jpg"}`,
  title,
  kind,
  pageCount,
  status: "ready",
});

// One valid 1x1 baseline JPEG. Checked below rather than trusted.
const JPEG_1X1 =
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwcJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiigD//2Q==";

const image = new Uint8Array(Buffer.from(JPEG_1X1, "base64"));
if (image[0] !== 0xff || image[1] !== 0xd8 || image[image.length - 2] !== 0xff || image[image.length - 1] !== 0xd9) {
  throw new Error("the stand-in JPEG is not a JPEG; refusing to build a packet that lies about its pages");
}

async function main() {
  await mkdir(OUT, { recursive: true });

  // The imported PDF is a real one: the builder's own output, fed back in as a file.
  const noticeItem = line("Word", "Notice of hearing", Math.max(1, Math.ceil(NOTICE.length / 43)));
  const noticeFiles = new Map([[noticeItem.id, { buffer: enc.encode(NOTICE.join("\n")).buffer, data: { lines: NOTICE } }]]);
  // No page numbers on this one: a stamp baked into the imported file would sit
  // beside the packet's own stamp on the same page, and the fixture would then show
  // two numbering truths of its own making. The builder's own stamp is the real one.
  const importedBytes = new Uint8Array(
    await (
      await buildPacket([noticeItem], noticeFiles, { ...SETTINGS, pageNumbers: false })
    ).arrayBuffer(),
  );
  const importedPages = (await inspectPages(importedBytes)).pages.length;

  const items = [
    line("Word", "Motion to compel", Math.max(1, Math.ceil(MOTION.length / 43))),
    line("PDF", "Notice of hearing", importedPages),
    line("Image", "Exhibit photo", 1),
    line("Image", "Exhibit chart", 1),
  ];
  const files = new Map([
    [items[0].id, { buffer: enc.encode(MOTION.join("\n")).buffer, data: { lines: MOTION } }],
    [items[1].id, { buffer: importedBytes.buffer, data: null }],
    [items[2].id, { buffer: image.buffer, data: { w: 1, h: 1, jpeg: image } }],
    [items[3].id, { buffer: image.buffer, data: { w: 1, h: 1, jpeg: image } }],
  ]);

  const manifest = await manifestFor(items, files, SETTINGS);
  const checkUrl = checkUrlFor(manifest.hash);
  const build = (timestamp) =>
    buildPacket(items, files, SETTINGS, {
      hash: manifest.hash,
      title: items[0].title,
      checkUrl,
      timestamp,
    });

  const original = new Uint8Array(await (await build(PINNED)).arrayBuffer());
  const resaved = new Uint8Array(await (await build(LATER)).arrayBuffer());
  const { pages } = await inspectPages(original);
  const record = {
    manifest_hash: manifest.hash,
    pdf_sha256: await sha256Hex(original),
    pages: pages.slice(0, -1).map((p) => p.fingerprint),
    exported_at: PINNED,
    check_url: checkUrl,
  };

  // A tamper that a reader would survive: one visible string, replaced with
  // another of the same length, so no offset or stream length moves.
  const text = bytesToStr(original);
  const needle = "MOTION TO COMPEL";
  const swap = "MOTION TO COMPEA";
  if (needle.length !== swap.length) throw new Error("the tamper must not change a byte count");
  if (text.indexOf(needle) < 0) throw new Error(`could not find "${needle}" to tamper with`);
  const tampered = new Uint8Array(Buffer.from(text.replace(needle, swap), "latin1"));
  if (tampered.length !== original.length) throw new Error("the tampered file changed size");

  const plan = planPages(items, SETTINGS);
  const report = {
    built: "scripts/fixture.mjs",
    pinned_timestamp: PINNED,
    manifest_hash: manifest.hash,
    check_url: checkUrl,
    plan: { exhibit_pages: plan.total, record_sheet: 1, file_pages: plan.fileTotal },
    pages_in_file: pages.length,
    files: {
      "packet-original.pdf": { sha256: record.pdf_sha256, expect: "exact" },
      "packet-resaved.pdf": { sha256: await sha256Hex(resaved), expect: "content-identical" },
      "packet-tampered.pdf": { sha256: await sha256Hex(tampered), expect: "manifest-only (page 1 named)" },
    },
    note: "packet-resaved.pdf is the same state built again, which is what a re-save looks like to the verifier. It is not a reader's output: only the GUI protocol can speak for Acrobat, Preview or qpdf.",
  };

  await writeFile(join(OUT, "packet-original.pdf"), original);
  await writeFile(join(OUT, "packet-resaved.pdf"), resaved);
  await writeFile(join(OUT, "packet-tampered.pdf"), tampered);
  await writeFile(join(OUT, "records.json"), `${JSON.stringify([record], null, 2)}\n`);
  await writeFile(join(OUT, "fixture.json"), `${JSON.stringify(report, null, 2)}\n`);

  console.log(`manifest hash   ${manifest.hash}`);
  console.log(`check address   ${checkUrl}`);
  console.log(`pages           ${pages.length} (${plan.total} exhibit pages + 1 record sheet)`);
  console.log(`original sha256 ${record.pdf_sha256}`);
  console.log(`written to      ${OUT}/`);
}

await main();
