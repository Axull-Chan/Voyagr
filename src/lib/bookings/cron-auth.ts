import { createHash, timingSafeEqual } from "node:crypto"

/**
 * Who may run the scheduled booking job: only a caller presenting
 * `Authorization: Bearer <CRON_SECRET>`. The secret lives in two places: a
 * Vercel sensitive variable (read here) and Supabase Vault (read by the pg_cron
 * job that calls the route). It is never in the repository or a migration.
 *
 * A missing or short secret disables the route rather than opening it: a
 * misconfigured deploy must fail closed. The comparison hashes both sides
 * first, so it is constant-time whatever the lengths.
 */

export const MIN_CRON_SECRET_LENGTH = 32

export type CronAuth = { ok: true } | { ok: false; status: 401 | 503 }

export function authorizeCronRequest(authorization: string | null, secret: string | undefined): CronAuth {
  if (!secret || secret.length < MIN_CRON_SECRET_LENGTH) return { ok: false, status: 503 }
  const match = /^Bearer\s+(.+)$/.exec(authorization ?? "")
  if (!match?.[1]) return { ok: false, status: 401 }
  const given = createHash("sha256").update(match[1].trim()).digest()
  const expected = createHash("sha256").update(secret).digest()
  return timingSafeEqual(given, expected) ? { ok: true } : { ok: false, status: 401 }
}
