# AGENTS.md

Read this before changing anything in this repository.

EZ EXHIBITZ is subordinate to `mind` (`dno-luigi/mind`), which is the authority for
brand, secrets, model roles and standards. The rules in that repository's `AGENTS.md`
apply here as well; its `docs/MIND-AUTHORITY.md` is the charter. This file records only
what is specific to this project, and only invariants: if a fact can change without
anyone editing this file, it does not belong here.

## What this is

A packet builder: the front end in `src/` (React + Vite) and the API in `worker/`, served
from one origin on Cloudflare. The browser reaches the API through `location.origin`.

## Owner entitlement

- **Two axes.** `role` (`owner` | `customer`) is separate from `plan`. The owner is not an
  admin, and nothing in this repository grants admin rights.
- **The server decides the role.** `worker/owner.js` (`roleFor`) is the only place that
  answers "is this the owner". `src/lib/owner.js` carries the request and reports the
  answer; it never decides anything, and `ExportStage` only renders what the server said.
- **The code is exchanged, not kept.** It arrives in `X-Owner-Code`, is compared after
  hashing both sides to equal-length digests, and becomes an HMAC-signed `HttpOnly;
  Secure; SameSite=Lax` cookie (`ezx_owner`). Nothing is bound to an IP or a user agent,
  and nothing is written to page storage.
- **An owner export is recorded, never counted.** `used` and `credits` do not move.
- **Five wrong codes per source per minute, then `429`.** A wrong code is a `401` with one
  generic message.
- **Fail closed.** With `OWNER_ACCESS_CODE` or `OWNER_SESSION_KEY` unset, the route
  answers `401` and nobody is an owner.
- **Secrets by name only:** `OWNER_ACCESS_CODE`, `OWNER_SESSION_KEY`. Never echo, log,
  commit or paste a value. Locally they belong in `.dev.vars`, which is ignored.
- **Verify:** `node --test test/owner.test.mjs`, then `npm run build`.

## Packet sealing

- **Hash the original, never the JPEG.** The manifest is SHA-256 of each file's
  `f.buffer`, taken before `buildPacket()` runs. `imageToJpeg()` is lossy and
  engine-dependent; a hash of it would not survive a different machine.
- **Nothing in the manifest varies between runs.** No timestamp, no path, no
  locale-formatted number, no browser. One of those makes "two exports of the
  same state carry the same hash" false.
- **The writer stays reproducible.** One export timestamp is passed in; `/ID` is
  derived from the manifest hash; there is no `new Date()` and no random byte
  inside `Writer`. Two exports with the same timestamp are byte-identical.
- **One record per delivery, never rewritten.** `seals` is keyed by
  `(manifest_hash, pdf_sha256)` and written with `INSERT OR IGNORE`. A re-export
  with a newer timestamp is its own row.
- **One build per state.** `ExportStage` builds once and reuses the bytes for the
  download and the share link, so the registered hash is the file the person got.
- **The check address is a constant.** `src/components/home/checkUrl.js` owns
  `CHECK_ORIGIN` and every printed address comes from `checkUrlFor()`. Never
  `location.origin`: the address is baked into `/Info` and the record sheet at
  export, so a packet built on a preview would print an address that dies with it.
  Changing the origin after the first production export orphans every packet
  already handed over.
- **One numbering truth.** `planPages` reports `total` (the pages it plans) and
  `fileTotal` (`total` plus the one record sheet). Everything that describes the
  downloaded file uses `fileTotal`: the page count on screen, the preview caption and
  mock stamps, `share_links.page_count`, the `pages` sent with an export, and the
  stamp inside the PDF. The last stamped page reads "Page 8 of 9" and the record sheet
  is the unnumbered ninth. A build with no sheet (`buildPacket` without a seal) stamps
  `total`, because it must not claim a page it did not write.

## Checks

    npm ci
    npm run build
    node --test test/owner.test.mjs
    node --test test/seal.test.mjs
    node scripts/verify.mjs <packet.pdf> [--registry records.json] [--url https://origin]
    node scripts/fixture.mjs .fixture      # a four-kind sealed packet, no browser

`--url` reads the public register the record sheet points at. That reply carries the
    delivery hashes and dates only, so a re-save comes back `manifest-only` with the
    note saying why; page fingerprints are compared only from a `--registry` record.
