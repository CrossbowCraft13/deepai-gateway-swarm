import { createHmac, randomFillSync, timingSafeEqual } from 'node:crypto';
import { stmt } from '../db.js';

/**
 * Short-lived, single-purpose tokens letting the desktop app's isolated
 * swarm-auth window open the connection helper without carrying the
 * operator's dashboard session across partitions. Scope: one helper page,
 * ten minutes, nothing else.
 */

const HELPER_TOKEN_TTL_MS = 10 * 60_000;
const SECRET_KEY = 'swarm_helper_secret';

// Process-wide memo so issue/verify always share one secret even while the
// row-level read races behind the statement cache on the same connection.
const secrets = new WeakMap();

function secret(db) {
  const memo = secrets.get(db);
  if (memo !== undefined) return memo;
  const existing = stmt(db, 'SELECT value FROM meta WHERE key = ?').get(SECRET_KEY)?.value;
  if (typeof existing === 'string' && existing.length >= 32) {
    secrets.set(db, existing);
    return existing;
  }
  const buf = Buffer.allocUnsafe(32);
  randomFillSync(buf);
  const value = buf.toString('hex');
  stmt(db, `INSERT INTO meta (key, value) VALUES (?, ?)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(SECRET_KEY, value);
  const confirmed = stmt(db, 'SELECT value FROM meta WHERE key = ?').get(SECRET_KEY)?.value;
  const resolved = typeof confirmed === 'string' && confirmed.length >= 32 ? confirmed : value;
  secrets.set(db, resolved);
  return resolved;
}

export function issueHelperToken(db, accountId, now = Date.now()) {
  const expires = now + HELPER_TOKEN_TTL_MS;
  const mac = createHmac('sha256', secret(db))
    .update(`${accountId}.${expires}`)
    .digest('hex');
  return { token: `${accountId}.${expires}.${mac}`, expiresAt: expires };
}

/** Returns the authorised swarm-account id, or null when absent/expired/tampered. */
export function verifyHelperToken(db, raw, now = Date.now()) {
  if (typeof raw !== 'string') return null;
  const parts = raw.split('.');
  if (parts.length !== 3) return null;
  const [accountId, expires, mac] = parts;
  const expiryNumber = Number(expires);
  if (!Number.isSafeInteger(expiryNumber) || expiryNumber <= now) return null;
  const idNumber = Number(accountId);
  if (!Number.isSafeInteger(idNumber) || idNumber < 1) return null;
  const expectedHex = createHmac('sha256', secret(db))
    .update(`${accountId}.${expires}`)
    .digest('hex');
  let actual;
  let expected;
  try {
    actual = Buffer.from(mac, 'hex');
    expected = Buffer.from(expectedHex, 'hex');
  } catch {
    return null;
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  const row = stmt(db, 'SELECT id FROM swarm_accounts WHERE id = ?').get(idNumber);
  if (row === undefined) return null;
  return idNumber;
}
