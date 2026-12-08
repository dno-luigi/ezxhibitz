// The first half of the seal: a hash of the packet state, taken before any PDF exists.
//
// What goes in: the ORIGINAL bytes of each file, in the order they will print, and
// the settings that decide what the pages look like. What stays out: the export
// timestamp, the browser, the machine, any path on disk. Two exports of the same
// state therefore carry the same manifest hash, and one changed byte anywhere in
// the packet changes it.
//
// The JPEG the canvas makes is never hashed. imageToJpeg() is lossy and its output
// depends on the engine, so a hash of it would not survive a different machine,
// and would not describe the file the person actually filed.

const enc = new TextEncoder();

/** SHA-256 of bytes, or of a UTF-8 string, as 64 lowercase hex characters. */
export async function sha256Hex(input) {
  const data =
    typeof input === "string" ? enc.encode(input) : input instanceof Uint8Array ? input : new Uint8Array(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

const str = (value) => JSON.stringify(String(value ?? ""));

// Fixed key order, no whitespace, nothing that depends on a locale. The same state
// has to produce these exact bytes on any machine, or the hash below means nothing.
function canonical(files, settings) {
  const listed = files.map((f) => `{"bytes":${f.bytes},"name":${str(f.name)},"sha256":${str(f.sha256)}}`).join(",");
  const order = files.map((f) => str(f.name)).join(",");
  const s = settings || {};
  return `{"version":1,"files":[${listed}],"order":[${order}],"settings":{"pageNumbers":${!!s.pageNumbers},"position":${str(s.position)},"prefix":${str(s.prefix)},"slip":${!!s.slip},"style":${str(s.style)}}}`;
}

/**
 * The manifest for a packet: every ready item, in packet order, hashed from its
 * original buffer. Returns the canonical bytes, so the record can carry them
 * without the packet's files.
 *
 * Throws "missing" when an item has no bytes — the same reason buildPacket
 * refuses, and better said before anything is built.
 */
export async function manifestFor(items, files, settings) {
  const listed = [];
  for (const it of items) {
    const f = files.get(it.id);
    if (!f || !f.buffer) throw new Error("missing");
    listed.push({
      name: it.name || it.title || "",
      sha256: await sha256Hex(f.buffer),
      bytes: f.buffer.byteLength,
    });
  }
  const json = canonical(listed, settings);
  return { hash: await sha256Hex(json), json, files: listed };
}

/** A 64-character hash in groups of four, so it can be read off paper and typed back. */
export function groupedHash(hash) {
  const clean = String(hash || "").toLowerCase().replace(/[^0-9a-f]/g, "").slice(0, 64);
  return (clean.match(/.{1,4}/g) || []).join(" ");
}

/** The reverse: sixteen groups of four, joined back into the 64 characters. */
export function ungroupHash(text) {
  const groups = String(text || "").toLowerCase().match(/(?:[0-9a-f]{4}\s+){15}[0-9a-f]{4}/);
  if (groups) return groups[0].replace(/\s+/g, "");
  const clean = String(text || "").toLowerCase().replace(/[^0-9a-f]/g, "");
  return clean.length === 64 ? clean : null;
}
