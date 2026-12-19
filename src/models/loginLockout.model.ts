import { getDb } from '@/utils/database';

type LockoutRow = {
  failed_attempts: number;
  locked_until: string | null;
};

const normalizeEmail = (email: string): string => email.trim().toLowerCase();

export const LoginLockoutModel = {
  isLocked(email: string, nowMs = Date.now()): boolean {
    const row = getDb()
      .prepare('SELECT failed_attempts, locked_until FROM login_lockouts WHERE email = ?')
      .get(normalizeEmail(email)) as LockoutRow | undefined;
    if (!row?.locked_until) return false;
    const lockedUntil = Date.parse(row.locked_until);
    if (Number.isNaN(lockedUntil) || lockedUntil <= nowMs) {
      getDb()
        .prepare(
          "UPDATE login_lockouts SET failed_attempts = 0, locked_until = NULL, updated_at = datetime('now') WHERE email = ?",
        )
        .run(normalizeEmail(email));
      return false;
    }
    return true;
  },

  recordFailure(email: string, maxAttempts: number, lockoutMinutes: number, nowMs = Date.now()): void {
    const key = normalizeEmail(email);
    const row = getDb()
      .prepare('SELECT failed_attempts, locked_until FROM login_lockouts WHERE email = ?')
      .get(key) as LockoutRow | undefined;

    const lockedUntil = row?.locked_until ? Date.parse(row.locked_until) : NaN;
    const activeLock = Number.isFinite(lockedUntil) && lockedUntil > nowMs;
    const attempts = activeLock ? row?.failed_attempts ?? 0 : (row?.failed_attempts ?? 0) + 1;
    const nextLockedUntil =
      attempts >= maxAttempts ? new Date(nowMs + lockoutMinutes * 60_000).toISOString() : null;

    getDb()
      .prepare(
        `INSERT INTO login_lockouts (email, failed_attempts, locked_until, updated_at)
         VALUES (?, ?, ?, datetime('now'))
         ON CONFLICT(email) DO UPDATE SET
           failed_attempts = excluded.failed_attempts,
           locked_until = excluded.locked_until,
           updated_at = datetime('now')`,
      )
      .run(key, attempts, nextLockedUntil);
  },

  clear(email: string): void {
    getDb().prepare('DELETE FROM login_lockouts WHERE email = ?').run(normalizeEmail(email));
  },
};
