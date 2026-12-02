import { stmt, transaction } from '../db.js';

export const SWARM_STATUSES = Object.freeze([
  'checking', 'ready', 'cooling', 'exhausted', 'social_required', 'dead',
]);

export const RUN_KINDS = Object.freeze(['import', 'enroll', 'generate']);
export const RUN_OUTCOMES = Object.freeze(['ok', 'failed', 'partial']);

export function addSwarmAccount(db, account) {
  const now = Date.now();
  const result = stmt(db, `INSERT INTO swarm_accounts
    (label, email, password, api_key, source, status, created_at)
    VALUES (?, ?, ?, ?, ?, 'checking', ?)`)
    .run(
      account.label ?? '',
      account.email ?? '',
      account.password ?? null,
      account.apiKey,
      account.source,
      now,
    );
  return swarmAccountById(db, Number(result.lastInsertRowid));
}

export function swarmAccountById(db, id) {
  return stmt(db, 'SELECT * FROM swarm_accounts WHERE id = ?').get(id);
}

export function swarmAccountByKey(db, apiKey) {
  return stmt(db, 'SELECT * FROM swarm_accounts WHERE api_key = ?').get(apiKey);
}

export function swarmAccountByEmail(db, email) {
  return stmt(db, 'SELECT * FROM swarm_accounts WHERE email = ? AND email != \'\'').get(email);
}

export function swarmAccountCount(db) {
  return Number(stmt(db, 'SELECT COUNT(*) AS n FROM swarm_accounts').get()?.n ?? 0);
}

export function swarmAccountList(db) {
  return stmt(db, 'SELECT * FROM swarm_accounts ORDER BY created_at DESC, id DESC').all();
}

export function readySwarmKeys(db, now = Date.now()) {
  return stmt(db, `SELECT api_key FROM swarm_accounts
    WHERE status = 'ready'
      AND (cooldown_until IS NULL OR cooldown_until <= ?)
    ORDER BY COALESCE(last_used_at, 0), id`).all(now).map((row) => row.api_key);
}

export function readySwarmCount(db, now = Date.now()) {
  return Number(stmt(db, `SELECT COUNT(*) AS n FROM swarm_accounts
    WHERE status = 'ready'
      AND (cooldown_until IS NULL OR cooldown_until <= ?)`).get(now)?.n ?? 0);
}

export function swarmSummaryCounts(db) {
  const rows = stmt(db, 'SELECT status, COUNT(*) AS n FROM swarm_accounts GROUP BY status').all();
  const counts = Object.fromEntries(SWARM_STATUSES.map((status) => [status, 0]));
  for (const row of rows) counts[row.status] = Number(row.n);
  counts.total = rows.reduce((total, row) => total + Number(row.n), 0);
  return counts;
}

export function markSwarmChecked(db, id, patch) {
  const sets = ['checked_at = ?', 'error_code = ?'];
  const values = [Date.now(), patch.errorCode ?? null];
  if (patch.balance !== undefined) {
    sets.push('balance = ?', 'granted = ?', 'refresh_at = ?');
    values.push(patch.balance, patch.granted ?? null, patch.refreshAt ?? null);
  }
  if (patch.status !== undefined) {
    sets.push('status = ?', 'fail_count = 0');
    values.push(patch.status);
  }
  values.push(id);
  stmt(db, `UPDATE swarm_accounts SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  return swarmAccountById(db, id);
}

export function markSwarmCooldown(db, id, until) {
  stmt(db, `UPDATE swarm_accounts SET cooldown_until = ?, status = ?, error_code = ?
    WHERE id = ?`).run(until, 'cooling', 'cooldown', id);
  return swarmAccountById(db, id);
}

export function markSwarmStatus(db, id, status, errorCode = null) {
  const failBump = status === 'cooling' || status === 'social_required' || status === 'dead'
    ? ', fail_count = fail_count + 1'
    : '';
  stmt(db, `UPDATE swarm_accounts SET status = ?, error_code = ?, cooldown_until = NULL${failBump}
    WHERE id = ?`).run(status, errorCode, id);
  return swarmAccountById(db, id);
}

export function touchSwarmUsage(db, apiKey, tokens = 0) {
  const now = Date.now();
  stmt(db, `UPDATE swarm_accounts SET
      requests_total = requests_total + 1,
      tokens_total = tokens_total + ?,
      last_used_at = ?,
      cooldown_until = NULL
    WHERE api_key = ?`).run(Math.max(0, Math.trunc(tokens) || 0), now, apiKey);
}

export function deleteSwarmAccount(db, id) {
  return stmt(db, 'DELETE FROM swarm_accounts WHERE id = ?').run(id).changes;
}

export function recordSwarmRun(db, kind, outcome, detail = null, accountId = null) {
  stmt(db, `INSERT INTO swarm_runs (kind, outcome, detail, account_id, created_at)
    VALUES (?, ?, ?, ?, ?)`).run(kind, outcome, detail, accountId, Date.now());
}

export function recentSwarmRuns(db, limit = 20) {
  return stmt(db, `SELECT * FROM swarm_runs ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(limit).map((row) => ({ ...row, account_id: row.account_id === null ? null : Number(row.account_id) }));
}

/* ----------------------------------------------------------- identity ledger */

export function addIdentity(db, { email, password = null, recovery = null, note = null }) {
  const now = Date.now();
  const result = stmt(db, `INSERT INTO swarm_identities (email, password, recovery, note, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (email) DO NOTHING`).run(email, password, recovery, note, now);
  if (Number(result.changes) === 0) {
    return { identity: stmt(db, 'SELECT * FROM swarm_identities WHERE email = ?').get(email), duplicate: true };
  }
  return { identity: stmt(db, 'SELECT * FROM swarm_identities WHERE email = ?').get(email), duplicate: false };
}

export function identityById(db, id) {
  return stmt(db, 'SELECT * FROM swarm_identities WHERE id = ?').get(id);
}

export function identityForAccount(db, accountId) {
  return stmt(db, `SELECT * FROM swarm_identities WHERE account_id = ? AND status = 'assigned'`)
    .get(accountId);
}

export function listIdentities(db) {
  return stmt(db, 'SELECT * FROM swarm_identities ORDER BY created_at DESC, id DESC').all();
}

export function deleteIdentity(db, id) {
  return Number(stmt(db, 'DELETE FROM swarm_identities WHERE id = ?').run(id).changes);
}

export function identityCounts(db) {
  const rows = stmt(db, 'SELECT status, COUNT(*) AS n FROM swarm_identities GROUP BY status').all();
  const counts = { available: 0, assigned: 0, burned: 0, total: 0 };
  for (const row of rows) counts[row.status] = Number(row.n);
  counts.total = rows.reduce((total, row) => total + Number(row.n), 0);
  return counts;
}

/**
 * Greedy pairing: oldest unclaimed waiting account gets the oldest available
 * identity. Targets accounts parked behind the social gate; re-runs are safe.
 */
export function autoAssignIdentities(db) {
  return transaction(db, () => {
    const waiting = stmt(db, `SELECT a.* FROM swarm_accounts a
      WHERE a.status = 'social_required'
        AND NOT EXISTS (SELECT 1 FROM swarm_identities i WHERE i.account_id = a.id)
      ORDER BY a.created_at ASC, a.id ASC`).all();
    const available = stmt(db, `SELECT * FROM swarm_identities
      WHERE status = 'available' ORDER BY created_at ASC, id ASC`).all();
    const pairs = [];
    const limit = Math.min(waiting.length, available.length);
    for (let index = 0; index < limit; index += 1) {
      stmt(db, `UPDATE swarm_identities SET status = 'assigned', account_id = ? WHERE id = ?`)
        .run(waiting[index].id, available[index].id);
      pairs.push({ accountId: Number(waiting[index].id), identityId: Number(available[index].id) });
    }
    return pairs;
  });
}

export function publicIdentity(row, masked = true) {
  const email = String(row.email ?? '');
  const at = email.lastIndexOf('@');
  const emailMasked = masked
    ? (at > 0 ? `${email.slice(0, Math.min(2, at))}***${email.slice(at)}` : '***')
    : email;
  return {
    id: Number(row.id),
    email_masked: emailMasked,
    provider: 'google',
    status: row.status,
    account_id: row.account_id === null ? null : Number(row.account_id),
    has_password: Boolean(row.password),
    has_recovery: Boolean(row.recovery),
    created_at: Number(row.created_at),
  };
}

export function withSwarmTransaction(db, fn) {
  return transaction(db, fn);
}
