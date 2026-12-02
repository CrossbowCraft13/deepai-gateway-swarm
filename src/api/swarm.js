import { readJson } from '../http/body.js';
import { errorJson, json, html } from '../http/respond.js';
import { ApiError, apiError } from './errors.js';
import { assertSameOrigin, requireSession } from './shared.js';
import { SWARM_STATUSES, swarmAccountById } from '../swarm/store.js';
import { publicAccount } from '../swarm/swarm.js';
import { renderConnectPage } from '../web/connect-page.js';
import { isPlainObject } from '../util.js';

const MASK_THRESHOLD = 12;

export function registerSwarmRoutes(router, context) {
  const { config, db, logger, swarm } = context;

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

  router.get('/swarm-connect/:id', async ({ req, res, params }) => {
    try {
      const session = requireSession(req, db, config);
      void session;
      const id = integerParam(params.id);
      const row = swarmAccountById(db, id);
      if (row === undefined) throw apiError(404, 'not_found', 'That swarm account does not exist.');
      html(res, 200, renderConnectPage({
        account: {
          label: row.label,
          email: row.email,
          password: row.password,
        },
        gatewayOrigin: config.publicUrl,
      }));
    } catch (error) {
      sendSwarmError(res, logger, error);
    }
  });

  router.post('/api/panel/swarm/generate', wrap(async ({ req, res }) => {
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

function integerParam(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw apiError(400, 'invalid_request', 'Bad account id.');
  return parsed;
}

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
}
