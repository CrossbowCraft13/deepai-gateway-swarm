import { readJson } from '../http/body.js';
import { errorJson, json, html } from '../http/respond.js';
import { ApiError, apiError } from './errors.js';
import { assertSameOrigin, requireSession } from './shared.js';
import {
  SWARM_STATUSES,
  swarmAccountById,
  identityForAccount,
  addIdentity,
  autoAssignIdentities,
  deleteIdentity,
  identityById,
  listIdentities,
  identityCounts,
  publicIdentity,
} from '../swarm/store.js';
import { publicAccount } from '../swarm/swarm.js';
import { issueHelperToken, verifyHelperToken } from '../swarm/helper-token.js';
import { renderConnectPage } from '../web/connect-page.js';
import { isPlainObject, clientIp } from '../util.js';
import { RateLimiter } from '../http/limiter.js';
import { sessionCookieName, sessionFromRequest } from '../auth/session.js';

const MASK_THRESHOLD = 12;

export function registerSwarmRoutes(router, context) {
  const { config, db, logger, swarm } = context;

  const relayLimiter = new RateLimiter({ limit: 10, windowMs: 60_000 });

  const wrap = (handler) => async (ctx) => {
    try {
      const session = requireSession(ctx.req, db, config);
      await handler({ ...ctx, session });
    } catch (error) {
      sendSwarmError(ctx.res, logger, error);
    }
  };

  router.get('/api/panel/swarm', wrap(async ({ res, session }) => {
    if (!swarm?.enabled) {
      json(res, 200, { enabled: false, accounts: [], runs: [] });
      return;
    }
    const status = swarm.status();
    // Serve routes only to signed-in operators; the session check above is the gate.
    void session;
    json(res, 200, {
      ...status,
      accounts: swarm.listAccounts(),
      runs: swarm.listRuns(),
      sms_intents: swarm.listSmsIntents ? swarm.listSmsIntents() : [],
      identities: listIdentities(db).map((row) => publicIdentity(row)),
      identity_counts: identityCounts(db),
    });
  }));

  router.post('/api/panel/swarm/keys', wrap(async ({ req, res }) => {
    assertSameOrigin(req, config);
    if (!swarm?.enabled) throw apiError(503, 'swarm_disabled', 'The swarm is disabled on this gateway.');
    const body = await readJson(req, 128 * 1024);
    if (!isPlainObject(body) || !Array.isArray(body.keys)) {
      throw apiError(400, 'invalid_request', 'Send `{ "keys": ["...", ...] }`.');
    }
    const result = await swarm.importKeys(body.keys);
    json(res, 200, { ok: true, ...result });
  }));

  router.get('/api/panel/swarm/accounts/:id/helper-ticket', wrap(async ({ req, res, params }) => {
    const id = integerParam(params.id);
    const row = swarmAccountById(db, id);
    if (row === undefined) throw apiError(404, 'not_found', 'That swarm account does not exist.');
    const ticket = issueHelperToken(db, id);
    json(res, 200, { ok: true, url: `/swarm-connect/${id}?t=${ticket.token}`, expiresAt: ticket.expiresAt });
  }));

  router.get('/swarm-connect/:id', async ({ req, res, params }) => {
    try {
      // Dual credential: the operator's dashboard session cookie (browser flow)
      // OR a short-lived helper ticket carried in the query (the desktop app's
      // isolated swarm-auth window has no dashboard cookie by design).
      const requested = integerParam(params.id);
      const authorised = resolveHelperAuth(req, db, config);
      if (authorised === null || authorised !== requested) {
        errorJson(res, 401, 'not_signed_in', 'Sign in to use the connection helper.');
        return;
      }
      const row = swarmAccountById(db, requested);
      if (row === undefined) throw apiError(404, 'not_found', 'That swarm account does not exist.');
      const identity = identityForAccount(db, requested);
      html(res, 200, renderConnectPage({
        account: {
          label: row.label,
          email: row.email,
          password: row.password,
        },
        identity: identity === undefined
          ? null
          : { email: identity.email, password: identity.password },
        gatewayOrigin: config.publicUrl,
      }));
    } catch (error) {
      sendSwarmError(res, logger, error);
    }
  });

  router.post('/api/panel/swarm/identities', wrap(async ({ req, res }) => {
    assertSameOrigin(req, config);
    const body = await readJson(req, 512 * 1024);
    if (!isPlainObject(body) || typeof body.text !== 'string') {
      throw apiError(400, 'invalid_request', 'Send `{ "text": "...lines..." }`.');
    }
    const parsed = parseIdentityLines(body.text);
    if (parsed.valid.length === 0) {
      throw apiError(400, 'invalid_request', 'No `email password` pairs were found in that text.');
    }
    let imported = 0;
    let duplicates = 0;
    for (const entry of parsed.valid) {
      const { duplicate } = addIdentity(db, entry);
      if (duplicate) duplicates += 1;
      else imported += 1;
    }
    json(res, 200, { ok: true, imported, duplicates, invalid: parsed.invalid });
  }));

  router.post('/api/panel/swarm/identities/assign', wrap(async ({ req, res }) => {
    assertSameOrigin(req, config);
    const pairs = autoAssignIdentities(db);
    json(res, 200, { ok: true, paired: pairs.length, pairs });
  }));

  router.delete('/api/panel/swarm/identities/:id', wrap(async ({ req, res, params }) => {
    assertSameOrigin(req, config);
    const id = integerParam(params.id);
    if (deleteIdentity(db, id) === 0) {
      throw apiError(404, 'not_found', 'That identity does not exist.');
    }
    json(res, 200, { ok: true });
  }));

  /** Public, CORS-open sink for bookmarklet-captured verification intents. */
  const cors = (res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  };

  router.options('/api/swarm/sms-relay', async ({ res }) => {
    cors(res);
    res.writeHead(204); res.end();
  });

  router.post('/api/swarm/sms-relay', async ({ req, res }) => {
    cors(res);
    const limit = relayLimiter.hit(clientIp(req, config.trustProxy));
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfter));
      errorJson(res, 429, 'rate_limited', 'Too many relays. Slow down.');
      return;
    }
    try {
      const body = await readJson(req, 4 * 1024);
      if (!isPlainObject(body)) throw apiError(400, 'invalid_request', 'Send a JSON object.');
      const number = String(body.number || '').trim();
      const message = String(body.body || '').trim();
      if (!/^[+0-9()\-\s]{6,25}$/.test(number)) {
        throw apiError(400, 'invalid_request', 'A phone number is required.');
      }
      if (message.length < 2 || message.length > 400) {
        throw apiError(400, 'invalid_request', 'A message body is required.');
      }
      const entry = swarm.recordSmsIntent({
        number, body: message, via: String(body.via || 'bookmarklet'),
      });
      json(res, 201, { ok: true, id: entry.id });
    } catch (error) {
      sendSwarmError(res, logger, error);
    }
  });

  router.delete('/api/panel/swarm/sms-relay/:id', wrap(async ({ req, res, params }) => {
    assertSameOrigin(req, config);
    if (swarm.clearSmsIntent(params.id) === 0) {
      throw apiError(404, 'not_found', 'That capture does not exist.');
    }
    json(res, 200, { ok: true });
  }));

function sendSwarmError(response, logger, error) {
  if (response.headersSent || response.writableEnded) {
    if (!response.destroyed) response.end();
    return;
  }
  if (error instanceof ApiError || error?.name === 'HttpError') {
    errorJson(response, error.status, error.code, error.message);
    return;
  }
  const status = Number(error?.status);
  if (Number.isInteger(status) && status >= 400 && status < 600) {
    errorJson(response, status, error.code ?? 'request_failed', error.message);
    return;
  }
  logger?.warn(`swarm request failed: ${error?.message ?? error}`);
  errorJson(response, 500, 'internal_error', 'The swarm request hit an unexpected error.');
}  router.post('/api/panel/swarm/generate', wrap(async ({ req, res }) => {
    assertSameOrigin(req, config);
    if (!swarm?.enabled) throw apiError(503, 'swarm_disabled', 'The swarm is disabled on this gateway.');
    const body = await readJson(req, 8 * 1024).catch(() => ({}));
    const count = Math.max(1, Math.min(4, Number(isPlainObject(body) ? body.count : 1) || 1));
    const runs = await swarm.generate(count);
    const ok = runs.filter((run) => run?.ok === true).length;
    const pending = runs.filter((run) => run?.ok === true
      && (run.pending === true || run.status === 'social_required')).length;
    json(res, 200, { ok, pending, failed: runs.length - ok - pending, runs });
  }));

  router.post('/api/panel/swarm/accounts/:id/refresh', wrap(async ({ req, res, params }) => {
    assertSameOrigin(req, config);
    if (!swarm?.enabled) throw apiError(503, 'swarm_disabled', 'The swarm is disabled on this gateway.');
    const id = integerParam(params.id);
    const row = await swarm.refreshAccount(id);
    if (row === undefined) throw apiError(404, 'not_found', 'That swarm account does not exist.');
    json(res, 200, { ok: true, account: publicAccount(row) });
  }));

  router.delete('/api/panel/swarm/accounts/:id', wrap(async ({ req, res, params }) => {
    assertSameOrigin(req, config);
    if (!swarm?.enabled) throw apiError(503, 'swarm_disabled', 'The swarm is disabled on this gateway.');
    const id = integerParam(params.id);
    const changes = swarm.removeAccount(id);
    if (changes === 0) throw apiError(404, 'not_found', 'That swarm account does not exist.');
    json(res, 200, { ok: true });
  }));

  router.post('/api/panel/swarm/accounts/:id/credentials', wrap(async ({ req, res, params }) => {
    assertSameOrigin(req, config);
    if (!swarm?.enabled) throw apiError(503, 'swarm_disabled', 'The swarm is disabled on this gateway.');
    const id = integerParam(params.id);
    const account = swarm.listAccounts(false).find((entry) => entry.id === id);
    if (account === undefined) throw apiError(404, 'not_found', 'That swarm account does not exist.');
    if (!account.has_credentials) {
      throw apiError(400, 'no_credentials', 'This account has no stored credentials.');
    }
    const raw = rawCredentials(db, id);
    if (raw === null) throw apiError(404, 'not_found', 'That swarm account does not exist.');
    json(res, 200, {
      email: raw.email,
      password: raw.password,
      hint: MASK_THRESHOLD,
    });
  }));

  void SWARM_STATUSES;
}

function rawCredentials(db, id) {
  const row = db.prepare('SELECT email, password FROM swarm_accounts WHERE id = ?').get(id);
  if (row === undefined || !row.email || !row.password) return null;
  return { email: row.email, password: row.password };
}

/**
 * Parses identity harvest lines from bulk Google-account creators. Two
 * flavours accepted, mixed freely:
 *  - JSONL, as written by gmail-account-automation and friends:
 *      {"email":"x@gmail.com","password":"p","full_name":"X Y", ...}
 *  - classic `email:password[:recovery][:more…]` with `|`,`;`,`,`,tab separators.
 * Returns {valid:[{email,password,recovery,note}], invalid}.
 */
export function parseIdentityLines(text) {
  const valid = [];
  let invalid = 0;
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    // JSONL flavour: recognisable by a leading brace plus a quoted email key.
    if (line.startsWith('{')) {
      try {
        const entry = JSON.parse(line);
        if (entry && typeof entry === 'object' && typeof entry.email === 'string'
          && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(entry.email)
          && typeof entry.password === 'string' && entry.password !== '') {
          // Harvest-tool rows carry an overall outcome; failed creations are
          // not usable identities, so they are dropped rather than stored.
          if (entry.success === false) {
            invalid += 1;
            continue;
          }
          valid.push({
            email: entry.email.toLowerCase(),
            password: entry.password,
            recovery: typeof entry.recovery === 'string' && entry.recovery !== '' ? entry.recovery : null,
            note: [entry.full_name, entry.phone_used, entry.timestamp]
              .filter((part) => typeof part === 'string' && part !== '')
              .join(' · ') || null,
          });
          continue;
        }
      } catch {
        // fall through to the plain-text parser
      }
      invalid += 1;
      continue;
    }
    const fields = line.split(/[:|;\t,]+/).map((field) => field.trim()).filter((field) => field !== '');
    if (fields.length < 2) {
      invalid += 1;
      continue;
    }
    const emailIndex = fields.findIndex((field) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(field));
    if (emailIndex < 0 || emailIndex + 1 >= fields.length) {
      invalid += 1;
      continue;
    }
    valid.push({
      email: fields[emailIndex].toLowerCase(),
      password: fields[emailIndex + 1] || null,
      recovery: fields[emailIndex + 2] || null,
      note: fields.length > emailIndex + 3 ? fields.slice(emailIndex + 3).join(' ') : null,
    });
  }
  return { valid, invalid };
}

/**
 * Credentials accepted on the helper page, in priority order:
 * 1. `?t=` helper ticket (the desktop app's isolated swarm-auth window),
 * 2. the operator's dashboard session cookie (plain browser flow).
 * Returns the authorised swarm-account id, or null.
 */
function resolveHelperAuth(req, db, config) {
  const url = new URL(req.url ?? '/', config.publicUrl);
  const ticket = url.searchParams.get('t');
  if (ticket !== null) {
    const fromTicket = verifyHelperToken(db, ticket);
    if (fromTicket !== null) return fromTicket;
  }
  const session = sessionFromRequest(db, req, Date.now(), sessionCookieName(config.cookieSecure));
  if (session !== null) {
    // Any signed-in operator may open any helper page in the browser flow.
    const requestedMatch = /^\/swarm-connect\/(\d+)$/.exec(url.pathname);
    return requestedMatch === null ? null : Number(requestedMatch[1]);
  }
  return null;
}

function integerParam(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw apiError(400, 'invalid_request', 'Bad account id.');
  return parsed;
}


