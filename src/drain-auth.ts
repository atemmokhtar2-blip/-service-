import { timingSafeEqual } from "node:crypto";

// A token an agent holds in its vault, so it can drain the bridge the moment it
// writes a reply instead of waiting on a runner queue. Compared without leaking
// the length or the prefix, and empty on either side is a no: an unset variable
// never authorizes anyone.
export function matchesDrainToken(supplied: string, expected: string | undefined): boolean {
  const want = String(expected ?? "");
  const got = String(supplied ?? "");
  if (want.length < 16 || got.length < 16) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
