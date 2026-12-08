// The address printed on every record sheet.
//
// A fixed constant, never location.origin. The address is baked into the PDF at
// export time, in /Info and on the sheet, so it must not inherit wherever the
// packet happened to be built — a packet exported from a preview build would
// otherwise print a preview address that stops answering. Once packets ship this
// origin has to keep answering /api/seal/<hash> for as long as any packet exists.
//
// Decided 2026-12-08 (Gate 0). Changing it after the first production export
// orphans the address on every packet already handed over.
export const CHECK_ORIGIN = "https://ez.nspired.cc";

/** The public address for one manifest hash. */
export function checkUrlFor(hash) {
  return `${CHECK_ORIGIN}/api/seal/${hash}`;
}
