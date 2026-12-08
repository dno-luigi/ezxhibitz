// What a page is, for the purpose of saying "this is still that page".
//
// Read from an exported PDF and read again from the same PDF after somebody saved
// it in another program, so it has to survive what a re-save does: re-compress
// streams, split or join them, rewrite drawing operators, renumber objects. It
// therefore covers what a reader sees, and nothing about how the file is written:
//
//   the page's text, NFC-normalized and whitespace-collapsed
//   the page's width and height in points
//   each image on the page, by pixel dimensions, in drawing order
//
// It is not pixel identity. A re-save may re-encode a JPEG exhibit, and then the
// picture is the same while its bytes are not; the honest claim is "text and page
// structure match".
//
// Where it can fail, so nobody is surprised: a page whose text is drawn with
// subset-font hex codes can come out of a re-save with different codes, and then
// the text no longer matches. Such a page reports manifest-only, and the printed
// verification sheet — which survives flattening, printing and repair — is what
// remains. That is the fallback the brief asks for, not an accident.
import { bytesToStr, strToBytes, inflateBytes } from "./bytes.js";
import { parsePdf, entries } from "./pdfRead.js";
import { sha256Hex } from "./manifest.js";

const refNum = (value) => {
  const m = /^\s*(\d+)\s+\d+\s+R\s*$/.exec(String(value || ""));
  return m ? +m[1] : null;
};

function refs(value) {
  return [...String(value || "").matchAll(/(\d+)\s+\d+\s+R/g)].map((m) => +m[1]);
}

function numbers(value) {
  return (String(value || "").match(/-?\d*\.?\d+/g) || []).map(Number);
}

function unescape(s) {
  return s.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (m, e) => {
    if (e === "n") return "\n";
    if (e === "r") return "\r";
    if (e === "t") return "\t";
    if (e === "b") return "\b";
    if (e === "f") return "\f";
    if (/^[0-7]+$/.test(e)) return String.fromCharCode(parseInt(e, 8));
    return e;
  });
}

/**
 * Every literal string a content stream shows, in order.
 *
 * Hex strings are not read: a subset font re-codes them on a re-save, so they
 * would be a false difference. Inline images are not expected in a packet page;
 * if one appeared, its bytes would land here and make the page's text useless,
 * which is visible in the verdict rather than silent.
 */
function literals(ops) {
  const out = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i] !== "(") continue;
    let depth = 0;
    let text = "";
    let j = i;
    for (; j < ops.length; j++) {
      const ch = ops[j];
      if (ch === "\\") {
        text += ch + (ops[j + 1] ?? "");
        j++;
        continue;
      }
      if (ch === "(") {
        depth++;
        if (depth === 1) continue;
      } else if (ch === ")") {
        depth--;
        if (!depth) break;
      }
      text += ch;
    }
    out.push(unescape(text));
    i = j;
  }
  return out;
}

const squash = (text) => String(text || "").normalize("NFC").replace(/\s+/g, " ").trim();

async function streamText(parsed, num) {
  const object = parsed.objs.get(num);
  if (!object || object.stream == null) return "";
  const e = entries(object.dict);
  const filter = e.Filter ? e.Filter.value : "";
  if (!filter) return object.stream;
  if (!/FlateDecode/.test(filter)) return "";
  try {
    return bytesToStr(await inflateBytes(strToBytes(object.stream)));
  } catch {
    return "";
  }
}

function resolve(parsed, value) {
  const num = refNum(value);
  return num != null ? parsed.objs.get(num)?.dict || "" : String(value || "");
}

function imagesOf(parsed, resources) {
  const xobject = entries(resolve(parsed, resources)).XObject;
  if (!xobject) return [];
  return refs(resolve(parsed, xobject.value))
    .map((num) => entries(parsed.objs.get(num)?.dict || ""))
    .filter((e) => /\/Image\b/.test(e.Subtype?.value || ""))
    .map((e) => `${Math.round(Number(e.Width?.value) || 0)}x${Math.round(Number(e.Height?.value) || 0)}`);
}

/**
 * Every page in a PDF, with the evidence its fingerprint is made from.
 *
 * Returns [{ index, width, height, images, text, fingerprint }]. The fingerprint
 * is what a record keeps; the rest is there so a verifier can say which page
 * changed, and why.
 */
export async function inspectPages(bytes) {
  const parsed = await parsePdf(bytes);
  const pages = [];
  for (let i = 0; i < parsed.pages.length; i++) {
    const pg = parsed.pages[i];
    const e = entries(parsed.objs.get(pg.num)?.dict || "");
    const box = numbers(e.MediaBox?.value || pg.inh.MediaBox || "[0 0 612 792]");
    const [x0, y0, x1, y1] = box.length >= 4 ? box : [0, 0, 612, 792];
    const width = Math.round(Math.abs(x1 - x0));
    const height = Math.round(Math.abs(y1 - y0));
    let ops = "";
    for (const num of refs(e.Contents?.value)) ops += (await streamText(parsed, num)) + "\n";
    const text = squash(literals(ops).join(" "));
    const images = imagesOf(parsed, e.Resources?.value || pg.inh.Resources);
    const fingerprint = await sha256Hex(JSON.stringify([width, height, images, text]));
    pages.push({ index: i + 1, width, height, images, text, fingerprint });
  }
  return { pages };
}

/** Just the fingerprints, in page order. */
export async function pageFingerprints(bytes) {
  return (await inspectPages(bytes)).pages.map((p) => p.fingerprint);
}
