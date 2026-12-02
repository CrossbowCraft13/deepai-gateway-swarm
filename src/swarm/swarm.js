import {
  addSwarmAccount,
  deleteSwarmAccount,
  markSwarmChecked,
  markSwarmCooldown,
  markSwarmStatus,
  readySwarmCount,
  readySwarmKeys,
  recordSwarmRun,
  recentSwarmRuns,
  swarmAccountByKey,
  swarmAccountById,
  swarmAccountByEmail,
  swarmAccountCount,
  swarmAccountList,
  swarmSummaryCounts,
  touchSwarmUsage,
} from './store.js';
import { generateAccount, MailboxProvider, makeHandle, makeMailboxProvider, makePassword } from './factory.js';
import { readAllowance } from '../upstream/account.js';

const PARALLEL_PROBES = 3;

function classifyAllowance(result) {
  if (result.ok) return { status: 'ready', errorCode: null };
  if (result.code === 'social-login-required') return { status: 'social_required', errorCode: 'social_login_required' };
  if (result.code === 'exhausted') return { status: 'exhausted', errorCode: 'theos_exhausted' };
  if (result.code === 'rejected') return { status: 'dead', errorCode: 'rejected' };
  return { status: 'cooling', errorCode: result.code ?? 'unreachable' };
}

/**
 * Poll-free small semaphore for probe batches.
 */
async function forEachParallel(items, limit, fn) {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (;;) {
      const item = queue.shift();
      if (item === undefined) return;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

/**
 * Owns the swarm: account life-cycle, pool fusion with the upstream client,
 * the auto factory and the daily-reset bookkeeping.
 *
 * Status graph
 *   checking ──probe──▶ ready
 *   ready    ──429───▶ cooling ──refresh_at due──▶ probe ─▶ ready
 *   ready    ──spent──▶ exhausted ──refresh_at due──▶ probe ─▶ ready
 *   probe refused with social gate ─▶ social_required (kept, needs one consent)
 *   probe refused outright (401)   ─▶ dead
 */
export class Swarm {
  constructor({ config, db, logger, fetchImpl, upstream }) {
    this.config = config;
    this.db = db;
    this.logger = logger;
    this.fetchImpl = fetchImpl ?? globalThis.fetch;
    this.upstream = upstream;
    this.timers = [];
    this.generating = null;
    this.stopping = false;
    this.mailboxes = null;
  }

  get enabled() {
    return this.config.swarm.enabled === true;
  }

  /* ------------------------------------------------------------- queries */

  status(now = Date.now()) {
    if (!this.enabled) return { enabled: false, accounts: null };
    return {
      enabled: true,
      counts: swarmSummaryCounts(this.db),
      readyCount: readySwarmCount(this.db, now),
      maxAccounts: this.config.swarm.maxAccounts,
      maintainReady: this.config.swarm.maintainReady,
      probeMinutes: this.config.swarm.probeMinutes,
      factoryOrigin: this.config.upstream.origin,
    };
  }

  listAccounts(masked = true) {
    return swarmAccountList(this.db).map((row) => publicAccount(row, masked));
  }

  listRuns() {
    return recentSwarmRuns(this.db);
  }

  /* ------------------------------------------------------------ life-cycle */

  start() {
    if (!this.enabled || this.timers.length > 0) return;
    this.syncPool();
    this.cycle().catch((error) => {
      this.logger.warn(`swarm cycle failed: ${error?.message ?? error}`);
    });
    const tick = setInterval(() => {
      this.cycle().catch((error) => {
        this.logger.warn(`swarm cycle failed: ${error?.message ?? error}`);
      });
    }, this.config.swarm.probeMinutes * 60_000);
    const refill = setInterval(() => {
      this.autoMaintain().catch((error) => {
        this.logger.warn(`swarm maintain failed: ${error?.message ?? error}`);
      });
    }, 60 * 60_000);
    tick.unref?.();
    refill.unref?.();
    this.timers.push(tick, refill);
  }

  stop() {
    this.stopping = true;
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }

  /** Probes due accounts, promotes exhausted ones whose allowance reset, syncs the pool. */
  async cycle(now = Date.now()) {
    if (!this.enabled || this.stopping) return;
    const due = this.dueAccounts(now);
    if (due.length > 0) {
      await forEachParallel(due, PARALLEL_PROBES, async (row) => {
        await this.probeAccount(row.id).catch(() => {});
      });
    }
    this.syncPool();
  }

  dueAccounts(now = Date.now()) {
    const rows = swarmAccountList(this.db);
    const cadenceMs = this.config.swarm.probeMinutes * 60_000;
    return rows.filter((row) => {
      if (row.status === 'dead') return false;
      if (row.status === 'cooling' || row.status === 'exhausted') {
        if (row.cooldown_until !== null && Number(row.cooldown_until) > now) return false;
        const refresh = Date.parse(row.refresh_at ?? '');
        if (Number.isFinite(refresh) && refresh > now + 60_000) return false;
        return true;
      }
      if (row.checked_at === null) return true;
      const age = now - Number(row.checked_at);
      if (row.status === 'social_required') return age > 6 * 3_600_000;
      return age >= cadenceMs;
    }).slice(0, 12);
  }

  async probeAccount(id) {
    const row = swarmAccountById(this.db, id);
    if (row === undefined) return null;
    const result = await readAllowance(this.fetchImpl, this.config.upstream, row.api_key);
    const verdict = classifyAllowance(result);
    if (verdict.status === 'cooling') {
      const backoffMs = 30 * 60_000;
      return markSwarmCooldown(this.db, row.id, Date.now() + backoffMs);
    }
    if (verdict.status === 'ready') {
      return markSwarmChecked(this.db, row.id, {
        status: 'ready',
        errorCode: null,
        balance: result.allowance?.balance ?? null,
        granted: result.allowance?.granted ?? null,
        refreshAt: result.allowance?.refreshAt ?? null,
      });
    }
    return markSwarmStatus(this.db, row.id, verdict.status, verdict.errorCode);
  }

  /* ---------------------------------------------------------------- pool */

  readyCount(now = Date.now()) {
    return this.enabled ? readySwarmCount(this.db, now) : 0;
  }

  /** Fuses ready swarm keys into the upstream client pool (mutates, preserves state). */
  syncPool() {
    if (!this.enabled || this.upstream === undefined || this.upstream === null) return;
    const wanted = readySwarmKeys(this.db);
    const pool = this.upstream.pool;
    if (pool === undefined) return;
    const swarmKeys = new Set(wanted);
    for (const entry of [...pool.entries]) {
      if (entry.swarm === true && !swarmKeys.has(entry.key)) {
        pool.entries.splice(pool.entries.indexOf(entry), 1);
      } else if (entry.swarm === true) {
        swarmKeys.delete(entry.key);
      }
    }
    for (const key of swarmKeys) {
      pool.entries.push({ key, cooldownUntil: 0, inflight: 0, lastUsed: 0, swarm: true });
    }
  }

  /** Attributes a served request (and its tokens) back to the swarm account. */
  noteServed(apiKey, tokens = 0) {
    if (!this.enabled || typeof apiKey !== 'string' || apiKey === '') return;
    const row = swarmAccountByKey(this.db, apiKey);
    if (row === undefined) return;
    touchSwarmUsage(this.db, apiKey, tokens);
  }

  /** Upstream told us a swarm key is rate limited or spent. */
  noteUpstreamReject(apiKey, kind, retryAfterMs = 0) {
    if (!this.enabled || typeof apiKey !== 'string') return;
    const row = swarmAccountByKey(this.db, apiKey);
    if (row === undefined) return;
    const kindName = String(kind ?? '').toLowerCase();
    if (kindName === 'auth') {
      // Let the periodic allowance probe decide whether the key is really gone.
      markSwarmCooldown(this.db, row.id, Date.now() + 30 * 60_000);
      this.syncPool();
      return;
    }
    if (kindName === 'rate_limit') {
      const wait = Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? Math.min(6 * 3_600_000, retryAfterMs)
        : 30 * 60_000;
      markSwarmCooldown(this.db, row.id, Date.now() + wait);
      this.syncPool();
    }
  }

  /* --------------------------------------------------------------- intake */

  async recruit(apiKey, username = '') {
    if (!this.enabled || typeof apiKey !== 'string' || apiKey === '') return null;
    const existing = swarmAccountByKey(this.db, apiKey);
    if (existing !== undefined) return existing;
    return this.admitAccount({
      apiKey,
      source: 'enrolled',
      label: username || `swarm-${Date.now()}`,
      kind: 'enroll',
    });
  }

  async importKeys(keys) {
    if (!this.enabled) throw new Error('swarm is disabled');
    if (!Array.isArray(keys)) throw new Error('`keys` must be a list');
    const cleaned = [];
    for (const key of keys) {
      if (typeof key !== 'string') continue;
      const trimmed = key.trim();
      if (trimmed !== '' && !cleaned.includes(trimmed)) cleaned.push(trimmed);
    }
    if (cleaned.length === 0) throw new Error('send at least one upstream key');
    let admitted = 0;
    let failed = 0;
    const admittedIds = [];
    for (const key of cleaned.slice(0, 64)) {
      const account = await this.admitAccount({ apiKey: key, source: 'imported', kind: 'import' })
        .catch(() => null);
      if (account === null) failed += 1;
      else {
        admitted += 1;
        admittedIds.push(account.id);
      }
    }
    this.syncPool();
    return { admitted, failed, ids: admittedIds };
  }

  /** Validates a candidate upstream key and files it in the swarm. */
  async admitAccount({ apiKey, source, kind, label = '', email = '', password = null }) {
    if (swarmAccountByKey(this.db, apiKey) !== undefined) {
      return swarmAccountByKey(this.db, apiKey);
    }
    if (swarmAccountCount(this.db) >= this.config.swarm.maxAccounts) {
      throw new Error(`the swarm holds at most ${this.config.swarm.maxAccounts} accounts`);
    }
    const result = await readAllowance(this.fetchImpl, this.config.upstream, apiKey);
    const verdict = classifyAllowance(result);
    if (verdict.status === 'dead') {
      recordSwarmRun(this.db, kind, 'failed', 'the key was refused by DeepAI');
      const refusal = new Error('the key was refused by DeepAI');
      refusal.code = 'key_refused';
      throw refusal;
    }
    const row = addSwarmAccount(this.db, {
      apiKey,
      source,
      label: label || `${source}-${Date.now()}`,
      email,
      password,
    });
    if (verdict.status === 'ready') {
      markSwarmChecked(this.db, row.id, {
        status: 'ready',
        errorCode: null,
        balance: result.allowance?.balance ?? null,
        granted: result.allowance?.granted ?? null,
        refreshAt: result.allowance?.refreshAt ?? null,
      });
    } else if (verdict.status === 'cooling') {
      markSwarmCooldown(this.db, row.id, Date.now() + 15 * 60_000);
    } else {
      markSwarmStatus(this.db, row.id, verdict.status, verdict.errorCode);
    }
    recordSwarmRun(this.db, kind, 'ok', source === 'enrolled' ? 'recruited' : 'admitted', row.id);
    return swarmAccountById(this.db, row.id);
  }

  /* -------------------------------------------------------------- factory */

  mailbox() {
    if (this.mailboxes === null) {
      this.mailboxes = makeMailboxProvider({
        kind: this.config.swarm.mailProvider,
        base: this.config.swarm.mailBase,
        domain: this.config.swarm.mailDomain,
        fetchImpl: this.fetchImpl,
        logger: this.logger,
      });
    }
    return this.mailboxes;
  }

  async generateOnce() {
    const count = swarmAccountCount(this.db);
    if (count >= this.config.swarm.maxAccounts) {
      recordSwarmRun(this.db, 'generate', 'failed', 'account limit reached');
      return { ok: false, error: 'account limit reached' };
    }
    const handle = makeHandle();
    const mailbox = await this.mailbox().createMailbox(handle);
    const password = makePassword();
    let minted;
    try {
      minted = await generateAccount({
        fetchImpl: this.fetchImpl,
        origin: this.config.upstream.origin,
        webOrigin: this.config.swarm.identityOrigin,
        email: mailbox.address,
        password,
      });
    } catch (error) {
      if (error?.code === 'social_pending' && typeof error.registrationKey === 'string') {
        // The account exists with durable credentials; park it until its one
        // social consent unlocks DeepAI Code.
        const parked = this.parkGenerated({
          email: mailbox.address,
          password,
          registrationKey: error.registrationKey,
          handle,
        });
        recordSwarmRun(this.db, 'generate', 'partial', 'created; awaits social consent', parked?.id ?? null);
        return { ok: true, pending: true, accountId: parked?.id ?? null, error: error.message };
      }
      throw error;
    }
    const existing = swarmAccountByEmail(this.db, mailbox.address);
    if (existing !== undefined) {
      recordSwarmRun(this.db, 'generate', 'failed', 'duplicate mailbox', existing.id);
      return { ok: false, error: 'duplicate mailbox', accountId: existing.id };
    }
    const row = addSwarmAccount(this.db, {
      apiKey: minted.apiKey,
      source: 'generated',
      label: minted.username || handle,
      email: mailbox.address,
      password,
    });
    const probe = await readAllowance(this.fetchImpl, this.config.upstream, minted.apiKey);
    const verdict = classifyAllowance(probe);
    if (verdict.status === 'ready') {
      markSwarmChecked(this.db, row.id, {
        status: 'ready',
        errorCode: null,
        balance: probe.allowance?.balance ?? null,
        granted: probe.allowance?.granted ?? null,
        refreshAt: probe.allowance?.refreshAt ?? null,
      });
    } else {
      markSwarmStatus(this.db, row.id, verdict.status === 'cooling' ? 'checking' : verdict.status, verdict.errorCode);
    }
    recordSwarmRun(this.db, 'generate', 'ok', 'generated', row.id);
    this.syncPool();
    return { ok: true, accountId: Number(row.id) };
  }

  parkGenerated({ email, password, registrationKey, handle }) {
    if (swarmAccountByEmail(this.db, email) !== undefined) return null;
    const row = addSwarmAccount(this.db, {
      apiKey: `pending:${registrationKey}:${Date.now()}`,
      source: 'generated',
      label: handle,
      email,
      password,
    });
    markSwarmStatus(this.db, row.id, 'social_required', 'social_login_required');
    return swarmAccountById(this.db, row.id);
  }

  /** Serialized driver so dashboard clicks never overlap factory runs. */
  generate(count = 1) {
    if (!this.enabled) return Promise.reject(new Error('swarm is disabled'));
    const rounds = Math.max(1, Math.min(4, Math.trunc(Number(count) || 1)));
    if (this.generating !== null) return this.generating.then(() => this.generate(count)).catch(() => this.generate(count));
    this.generating = (async () => {
      const results = [];
      for (let i = 0; i < rounds; i += 1) {
        if (this.stopping) break;
        try {
          results.push(await this.generateOnce());
        } catch (error) {
          recordSwarmRun(this.db, 'generate', 'failed', String(error?.message ?? error));
          results.push({ ok: false, error: String(error?.message ?? error) });
        }
      }
      this.syncPool();
      return results;
    })().finally(() => {
      this.generating = null;
    });
    return this.generating;
  }

  async autoMaintain() {
    if (!this.enabled || this.config.swarm.maintainReady <= 0) return;
    const deficit = this.config.swarm.maintainReady - this.readyCount();
    if (deficit <= 0) return;
    await this.generate(Math.min(deficit, 2));
  }

  /* -------------------------------------------------------------- mutations */

  removeAccount(id) {
    const row = swarmAccountById(this.db, id);
    if (row === undefined) return 0;
    const changes = deleteSwarmAccount(this.db, id);
    this.syncPool();
    return Number(changes);
  }

  async refreshAccount(id) {
    const probed = await this.probeAccount(id);
    this.syncPool();
    return probed;
  }
}

export function publicAccount(row, masked = true) {
  const keyShown = String(row.api_key ?? '');
  return {
    id: Number(row.id),
    label: row.label,
    email: row.email,
    has_credentials: Boolean(row.email && row.password),
    api_key_masked: masked
      ? (keyShown.startsWith('pending:')
        ? 'pending-consent'
        : `${keyShown.slice(0, 8)}…${keyShown.slice(-4)}`)
      : keyShown,
    source: row.source,
    status: row.status,
    balance: row.balance,
    granted: row.granted,
    refresh_at: row.refresh_at,
    checked_at: row.checked_at === null ? null : Number(row.checked_at),
    error_code: row.error_code,
    requests_total: Number(row.requests_total ?? 0),
    tokens_total: Number(row.tokens_total ?? 0),
    last_used_at: row.last_used_at === null ? null : Number(row.last_used_at),
    created_at: Number(row.created_at),
  };
}
