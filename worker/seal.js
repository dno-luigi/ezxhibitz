// The public side of the register: what a packet's printed sheet points at.
//
// A GET with nothing but the manifest hash reads back the deliveries that hash
// was registered under. It answers with hashes and dates only: the file names in
// a manifest are the filer's business, and a court packet's title alone can say
// more than its owner wants indexed.
import { fail, json } from "./util.js";

const LIMIT = 25;

export async function handleSeal(request, env, hash) {
  if (!env.DB) return fail(503, "not_connected", "The register is not connected on this site yet.");

  let results;
  try {
    ({ results } = await env.DB.prepare(
      "SELECT pdf_sha256, exported_at FROM seals WHERE manifest_hash = ? ORDER BY exported_at DESC LIMIT ?",
    )
      .bind(hash, LIMIT)
      .all());
  } catch (err) {
    // A database that has not had its tables made yet is not a missing packet.
    console.error("seal lookup failed:", err && err.message ? err.message : err);
    return fail(503, "not_ready", "The register is not ready on this site yet.");
  }

  const rows = Array.isArray(results) ? results : [];
  if (!rows.length) return fail(404, "not_found", "No packet carries that manifest hash.");

  return json({
    manifest_hash: hash,
    deliveries: rows.map((r) => ({ pdf_sha256: r.pdf_sha256, exported_at: r.exported_at })),
    note: "This endpoint holds the manifest hash and the delivery dates. Checking a PDF against them is scripts/verify.mjs until the check page exists.",
  });
}
