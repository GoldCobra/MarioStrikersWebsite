// The shared secret of the internal routes the bots call (/internal/…, outside /api/: nginx proxies only /api/, so
// only containers on the Docker networks reach them). A request without the right secret is answered like a path that
// does not exist.

import crypto from "node:crypto";

/** "Bearer <secret>" with exactly the configured secret, compared in constant time; never with an empty secret. */
export function secretMatches(header: unknown, secret: string): boolean {
  if (!secret || typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const given = crypto.createHash("sha256").update(header.slice("Bearer ".length)).digest();
  const expected = crypto.createHash("sha256").update(secret).digest();
  return crypto.timingSafeEqual(given, expected);
}
