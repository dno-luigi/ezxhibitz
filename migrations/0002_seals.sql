-- The register of sealed packets.
--
-- One row per delivery, not one per packet: two exports of the same state share a
-- manifest hash, the trailer /ID and usually the page fingerprints, but their
-- bytes differ once the export timestamps differ. Both rows are kept, and the
-- verifier picks the one whose bytes the holder has.
--
-- Append-only in the strongest sense this schema can express: the key is the
-- pair, and every write is INSERT OR IGNORE. A row that exists is never updated,
-- so what a packet said at export cannot be rewritten afterwards.

CREATE TABLE IF NOT EXISTS seals (
  manifest_hash TEXT NOT NULL,
  pdf_sha256    TEXT NOT NULL,
  manifest      TEXT NOT NULL DEFAULT '',
  pages         TEXT NOT NULL DEFAULT '[]',
  check_url     TEXT,
  exported_at   TEXT NOT NULL,
  role          TEXT,
  ip_hash       TEXT,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (manifest_hash, pdf_sha256)
);

CREATE INDEX IF NOT EXISTS seals_manifest ON seals (manifest_hash, created_at);
