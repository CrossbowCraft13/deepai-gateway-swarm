import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db.js';
import { createSession } from '../src/auth/session.js';
import { insertKey } from '../src/keys.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// ---------------------------------------------------------------------------
// Stub upstream: emulates DeepAI's signup surface, the desktop_code lanes and
// a mail.tm-compatible inbox API so the swarm factory runs end to end offline.
// ---------------------------------------------------------------------------

const UPSTREAM_KEY_GOOD = '7c3d1a2e-90b4-4c11-8f2a-1a2b3c4d5e6f';
const UPSTREAM_KEY_SOCIAL = '8d4e2b3f-a1c5-4d22-9a3b-2b3c4d5e6f7a';
const UPSTREAM_KEY_SPENT = '9e5f3c4a-b2d6-4e33-ab4c-3c4d5e6f7a8b';

const upstreamState = {
  registrations: [],
  logins: [],
  exchanges: [],
  chats: [],
  deadKeys: new Set(),
  spentKeys: new Set(),
  gatedKeys: new Set(),
  issued: [],
};

const KNOWN_KEYS = new Set([UPSTREAM_KEY_GOOD, UPSTREAM_KEY_SOCIAL, UPSTREAM_KEY_SPENT]);

function isKnownKey(key) {
  return KNOWN_KEYS.has(key) || /^minted-\d+-[0-9a-f]+$/.test(String(key));
}

function allowanceFor(key) {
  void key;
  return {
    enabled: true,
    balance: '5.000',
    granted: '5.000',
    refresh_at: '2026-12-02T00:00:00Z',
  };
}

function sse(res, payloads) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const payload of payloads) res.write(`data: ${JSON.stringify(payload)}\n\n`);
  res.end();
}

function stubHandler(req, res) {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const bodyRaw = Buffer.concat(chunks).toString();
    const json = (status, payload, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(payload));
    };
    const url = new URL(req.url, 'http://stub.local');
    const path = url.pathname.replace(/^\/mail/, '');

    // ---- mailbox API (mail.tm-shaped) -------------------------------------
    if (path === '/domains') {
      return json(200, { 'hydra:member': [{ domain: 'swarmtest.invalid' }] });
    }
    if (path === '/accounts' && req.method === 'POST') {
      const payload = JSON.parse(bodyRaw || '{}');
      return json(201, { address: payload.address });
    }
    if (path === '/token' && req.method === 'POST') {
      const payload = JSON.parse(bodyRaw || '{}');
      return json(200, { token: `mailbox-token-for-${payload.address}` });
    }

    // ---- web account surface ----------------------------------------------
    if (path === '/daily-time-sync/registration/') {
      const email = url.searchParams.get('email') ?? bodyRaw;
      upstreamState.registrations.push(email);
      return json(200, { key: `legacy-${upstreamState.registrations.length}` });
    }
    if (path === '/daily-time-sync/login/') {
      upstreamState.logins.push(bodyRaw);
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'sessionid=stub-session-1; Path=/; HttpOnly',
      });
      return res.end('{}');
    }
    if (path === '/deepai_code/desktop_auth/') {
      const state = url.searchParams.get('state') ?? '';
      // Mirrors the live validator: state MUST be hex.
      if (!/^[0-9a-f]+$/.test(state)) {
        return json(400, { error: { message: 'Invalid desktop sign-in request.' } });
      }
      const redirectTarget = `http://127.0.0.1:8787/auth-callback?code=stub-oauth-code-${upstreamState.logins.length}&state=${state}`;
      res.writeHead(302, { location: redirectTarget });
      return res.end();
    }
    if (path === '/deepai_code/desktop_auth/exchange/') {
      const payload = JSON.parse(bodyRaw || '{}');
      if (typeof payload.code !== 'string' || payload.code === '') return json(400, { error: { code: 'bad_request' } });
      const apiKey = `minted-${upstreamState.issued.length + 1}-${'0123456789abcdef'.repeat(2)}`;
      upstreamState.issued.push(apiKey);
      upstreamState.exchanges.push(payload.code);
      if (upstreamState.gatedOnMint === true) upstreamState.gatedKeys.add(apiKey);
      return json(200, { api_key: apiKey, username: `fresh-user-${upstreamState.issued.length}`, is_pro: false });
    }

    // ---- code lanes ---------------------------------------------------------
    // Mirrors live behaviour (2026-12): only lane 8 is accepted; older
    // revisions earn 426 so the gateway's lane auto-detection gets exercised.
    const LANES_ACCEPTED = new Set(['8']);
    if (path === '/deepai_code/models') {
      const key = req.headers['api-key'] ?? '';
      if (!isKnownKey(key)) return json(401, { error: { code: 'auth_required', message: 'sign in' } });
      if (!LANES_ACCEPTED.has(String(req.headers['x-deepai-code-theos']))) {
        return json(426, { error: { code: 'lane_version_unsupported', message: 'update the app' } });
      }
      return json(200, { models: [
        { id: 'stub-chat', name: 'Stub Chat', premier: false, contextWindow: 8192, maxTokens: 1024, api: 'openai-completions' },
      ] });
    }
    if (path === '/deepai_code/theos') {
      const key = req.headers['api-key'] ?? '';
      if (!LANES_ACCEPTED.has(String(req.headers['x-deepai-code-theos']))) {
        return json(426, { error: { code: 'lane_version_unsupported', message: 'update the app' } });
      }
      if (!isKnownKey(key)) {
        return json(401, { error: { code: 'auth_required', message: 'unknown key' } });
      }
      if (upstreamState.deadKeys.has(key)) {
        return json(401, { error: { code: 'auth_required', message: 'gone' } });
      }
      if (upstreamState.gatedKeys.has(key)) {
        return json(403, { error: { code: 'social_login_required', message: 'social only' } });
      }
      if (upstreamState.spentKeys.has(key)) {
        return json(200, { error: { code: 'theos_exhausted', message: 'come back tomorrow' } });
      }
      return json(200, allowanceFor(key));
    }
    if (path === '/deepai_code/chat/completions') {
      const key = req.headers['api-key'] ?? '';
      if (!isKnownKey(key) || upstreamState.deadKeys.has(key)) {
        return json(401, { error: { code: 'auth_required', message: 'unknown key' } });
      }
      upstreamState.chats.push(key);
      return sse(res, [
        { choices: [{ delta: { role: 'assistant', content: 'pong' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } },
      ]);
    }

    json(404, { error: { code: 'not_found' } });
  });
}

// ---------------------------------------------------------------------------

let stub;
let gateway;
let workdir;
let baseUrl;
let stubPort;
let sessionCookie;
let dbFile;
let gatewayApiKey;

function listen(server) {
  return new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
}

async function waitForGateway(timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/healthz`);
      if (response.ok) return;
    } catch {
    }
    await new Promise((wait) => setTimeout(wait, 150));
  }
  throw new Error('gateway did not become ready');
}

function http(method, path, { body, cookie, headers = {} } = {}) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (response) => ({ status: response.status, body: await response.json().catch(() => null) }));
}

describe('swarm', () => {
  before(async () => {
    stub = createServer(stubHandler);
    await listen(stub);
    stubPort = stub.address().port;
    workdir = mkdtempSync(join(tmpdir(), 'deepai-swarm-test-'));
    dbFile = join(workdir, 'gateway.db');
    const gatewayPort = await freePort();
    baseUrl = `http://127.0.0.1:${gatewayPort}`;
    gateway = spawn(process.execPath, ['src/server.js'], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(gatewayPort),
        HOST: '127.0.0.1',
        PUBLIC_URL: baseUrl,
        DATABASE: dbFile,
        LOG_LEVEL: process.env.TEST_DEBUG ? 'info' : 'error',
        LOG_REQUESTS: 'false',
        DEEPAI_ORIGIN: `http://127.0.0.1:${stubPort}`,
        SWARM_MAIL_BASE: `http://127.0.0.1:${stubPort}/mail`,
        SWARM_MAINTAIN_READY: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    gateway.stdout.resume();
    gateway.stderr.resume();
    await waitForGateway();
    const db = openDatabase(dbFile);
    const now = Date.now();
    const result = db.prepare(`INSERT INTO users
      (provider, subject, email, created_at, last_seen_at, upstream_key, is_pro)
      VALUES ('deepai', 'subject-op', 'op@example.com', ?, ?, ?, 0)`)
      .run(now, now, UPSTREAM_KEY_SOCIAL);
    const userId = Number(result.lastInsertRowid);
    sessionCookie = `dg_session=${createSession(db, userId, 3_600_000).token}`;
    const created = insertKey(db, {
      userId,
      name: 'CLI',
      expiresAt: null,
      limitWindow: 'unlimited',
      limitRequests: null,
      limitTokens: null,
      models: null,
    });
    gatewayApiKey = created.plaintext;
    db.close();
  });

  after(async () => {
    gateway?.kill('SIGTERM');
    await new Promise((quit) => gateway?.once('exit', quit));
    await new Promise((quit) => stub?.close(quit));
    rmSync(workdir, { recursive: true, force: true });
  });

  test('panel swarm endpoint requires a session', async () => {
    const anonymous = await http('GET', '/api/panel/swarm');
    assert.equal(anonymous.status, 401);
    const signed = await http('GET', '/api/panel/swarm', { cookie: sessionCookie });
    assert.equal(signed.status, 200);
    assert.equal(signed.body.enabled, true);
    assert.equal(signed.body.counts.total, 0);
  });

  test('imported keys are validated and join the ready pool', async () => {
    const refusal = await http('POST', '/api/panel/swarm/keys', {
      cookie: sessionCookie,
      body: { keys: ['not-a-real-key-aaaaaaaaaaaaaa'] },
    });
    assert.equal(refusal.status, 200);
    assert.equal(refusal.body.admitted, 0);

    const result = await http('POST', '/api/panel/swarm/keys', {
      cookie: sessionCookie,
      body: { keys: [UPSTREAM_KEY_GOOD, UPSTREAM_KEY_GOOD] },
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.admitted, 1);
    assert.equal(result.body.failed, 0);

    const listing = await http('GET', '/api/panel/swarm', { cookie: sessionCookie });
    const account = listing.body.accounts[0];
    assert.equal(account.status, 'ready');
    assert.equal(account.source, 'imported');
    assert.ok(account.api_key_masked.includes('…'));
    assert.ok(!listing.body.accounts.some((entry) => JSON.stringify(entry).includes(UPSTREAM_KEY_GOOD)));
  });

  test('gateway traffic is served from the swarm pool and attributed', async () => {
    assert.deepEqual(upstreamState.chats, []);

    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${gatewayApiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'stub-chat', messages: [{ role: 'user', content: 'ping' }] }),
    });
    assert.equal(response.status, 200);
    // The gateway user has no upstream key of its own and DEEPAI_API_KEYS is
    // unset, so the only way this call could succeed is through the swarm pool.
    assert.deepEqual(upstreamState.chats, [UPSTREAM_KEY_GOOD]);

    const listing = await http('GET', '/api/panel/swarm', { cookie: sessionCookie });
    const account = listing.body.accounts.find((entry) => entry.source === 'imported');
    assert.equal(account.requests_total, 1);
    assert.ok(account.tokens_total >= 1);
  });

  test('the factory registers, signs in and mints a ready account', async () => {
    const result = await http('POST', '/api/panel/swarm/generate', {
      cookie: sessionCookie,
      body: { count: 1 },
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, 1);
    assert.equal(result.body.failed, 0);
    assert.ok(upstreamState.registrations.length >= 1);
    assert.ok(upstreamState.exchanges.length >= 1);

    const listing = await http('GET', '/api/panel/swarm', { cookie: sessionCookie });
    const generated = listing.body.accounts.find((entry) => entry.source === 'generated');
    assert.ok(generated);
    assert.equal(generated.status, 'ready');
    assert.equal(generated.email.endsWith('@swarmtest.invalid'), true);
  });

  test('generated accounts that hit the social gate bank a real key and promote after consent', async () => {
    // From here on, freshly minted keys behave like email-only DeepAI
    // accounts: minted fine, but /deepai_code is gated until one social
    // consent lands upstream.
    upstreamState.gatedOnMint = true;

    const result = await http('POST', '/api/panel/swarm/generate', {
      cookie: sessionCookie,
      body: { count: 1 },
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.ok, 1);
    assert.equal(result.body.pending, 1);
    const minted = upstreamState.issued.at(-1);
    assert.ok(minted);

    const listing = await http('GET', '/api/panel/swarm', { cookie: sessionCookie });
    const gated = listing.body.accounts.find((entry) => entry.email === result.body.runs?.[0]?.email)
      ?? listing.body.accounts.find((entry) => entry.source === 'generated' && entry.status === 'social_required');
    assert.ok(gated, 'the gated account is listed');
    assert.equal(gated.has_credentials, true);
    assert.ok(gated.api_key_masked !== 'pending-consent', 'the real key is banked, not a placeholder');

    // The user completes the consent; the very next probe promotes the
    // account into the ready pool with the SAME key.
    upstreamState.gatedKeys.delete(minted);
    upstreamState.gatedOnMint = false;
    const check = await http('POST', `/api/panel/swarm/accounts/${gated.id}/refresh`, { cookie: sessionCookie, body: {} });
    assert.equal(check.status, 200);
    const after = await http('GET', '/api/panel/swarm', { cookie: sessionCookie });
    const promoted = after.body.accounts.find((entry) => entry.id === gated.id);
    assert.equal(promoted.status, 'ready');
  });

  test('exhausted accounts wake up when their allowance resets', async () => {
    upstreamState.spentKeys.add(UPSTREAM_KEY_GOOD);
    await http('POST', `/api/panel/swarm/accounts/1/refresh`, { cookie: sessionCookie });
    let listing = await http('GET', '/api/panel/swarm', { cookie: sessionCookie });
    let account = listing.body.accounts.find((entry) => entry.id === 1);
    assert.equal(account.status, 'exhausted');

    upstreamState.spentKeys.delete(UPSTREAM_KEY_GOOD);
    await http('POST', `/api/panel/swarm/accounts/1/refresh`, { cookie: sessionCookie });
    listing = await http('GET', '/api/panel/swarm', { cookie: sessionCookie });
    account = listing.body.accounts.find((entry) => entry.id === 1);
    assert.equal(account.status, 'ready');
  });

  test('deleting a swarm account drops it from the pool', async () => {
    const listing = await http('GET', '/api/panel/swarm', { cookie: sessionCookie });
    const victim = listing.body.accounts.at(-1);
    const removed = await http('DELETE', `/api/panel/swarm/accounts/${victim.id}`, { cookie: sessionCookie });
    assert.equal(removed.status, 200);
    const after = await http('GET', '/api/panel/swarm', { cookie: sessionCookie });
    assert.equal(after.body.accounts.some((entry) => entry.id === victim.id), false);
  });

  test('masked listings never leak full upstream keys', async () => {
    const listing = await http('GET', '/api/panel/swarm', { cookie: sessionCookie });
    const serialised = JSON.stringify(listing.body);
    assert.ok(!serialised.includes(UPSTREAM_KEY_SOCIAL));
    for (const raw of [UPSTREAM_KEY_GOOD, UPSTREAM_KEY_SPENT]) {
      assert.ok(!serialised.includes(raw));
    }
  });

  test('identity ledger imports, masks and auto-assigns to waiting accounts', async () => {
    // Fixture: two fresh gated accounts so pairing math is deterministic here.
    upstreamState.gatedOnMint = true;
    const made = await http('POST', '/api/panel/swarm/generate', { cookie: sessionCookie, body: { count: 2 } });
    assert.equal(made.body.ok, 2, 'precondition generation succeeds');
    upstreamState.gatedOnMint = false;

    // Harvest in BOTH accepted flavours: classic colon lines and the JSONL
    // emitted by gmail-account-automation's results.jsonl.
    const harvest = [
      '# classic flavour',
      'bot.one.4821@gmail.com:S0meth1ng!Strong:recover1@gmail.com',
      'bot.two.777@gmail.com:Another-Pass-99',
      'bot.one.4821@gmail.com:S0meth1ng!Strong',
      'not-an-email-line',
      // JSONL flavour (verbatim results.jsonl rows, success and failure)
      JSON.stringify({ email: 'json.row.one@gmail.com', password: 'Jsonl-Pass-11', full_name: 'Json Row', success: true, phone_used: '+62811x', errors: [], timestamp: '2026-12-02 10:00:00' }),
      JSON.stringify({ email: 'failed.row@gmail.com', password: 'z', full_name: 'Fail Row', success: false, phone_used: '', errors: ['wall'], timestamp: '2026-12-02 10:01:00' }),
    ].join('\n');
    const imported = await http('POST', '/api/panel/swarm/identities', {
      cookie: sessionCookie,
      body: { text: harvest },
    });
    assert.equal(imported.status, 200);
    assert.equal(imported.body.imported, 3, 'colon rows + JSONL row; duplicate, junk and failed-run rows are counted, not stored');
    assert.equal(imported.body.duplicates, 1);
    assert.equal(imported.body.invalid, 2, 'junk line + failed-run JSONL row');

    const listing = await http('GET', '/api/panel/swarm', { cookie: sessionCookie });
    const jsonRow = listing.body.identities.find((entry) => entry.email_masked.includes('***'));
    assert.ok(listing.body.identities.length >= 3);
    const serialised = JSON.stringify(listing.body);
    assert.ok(!serialised.includes('S0meth1ng!Strong'), 'identity passwords never leave the server');
    assert.ok(!serialised.includes('Jsonl-Pass-11'), 'JSONL identity passwords equally protected');
    assert.ok(listing.body.identities[0].email_masked.includes('***'));
    assert.equal(listing.body.identities[0].has_password, true);

    const waitingBefore = listing.body.accounts.filter((a) => a.status === 'social_required').length;
    assert.ok(waitingBefore >= 2, 'test precondition: consent-parked accounts exist');
    const assigned = await http('POST', '/api/panel/swarm/identities/assign', {
      cookie: sessionCookie,
      body: {},
    });
    assert.equal(assigned.status, 200);
    assert.ok(assigned.body.paired >= 2, 'greedy pairing covers the waiting accounts');
    const after = await http('GET', '/api/panel/swarm', { cookie: sessionCookie });
    assert.ok(after.body.identity_counts.assigned >= 2);
    assert.equal(
      after.body.identity_counts.available,
      after.body.identity_counts.total - after.body.identity_counts.assigned,
      'every unpaired identity stays available; assigned tracks the pair count',
    );

    // The helper page of a linked account surfaces ITS assigned identity.
    const linked = after.body.accounts.find((a) => a.status === 'social_required');
    const page = await fetch(`${baseUrl}/swarm-connect/${linked.id}`, { headers: { cookie: sessionCookie } });
    const markup = await page.text();
    assert.match(markup, /@gmail\.com/, 'the assigned identity is presented at the moment of use');
    assert.match(markup, /Assigned identity/);

    // Removing a free identity works; assigned ones keep working until removed.
    const spare = await http('POST', '/api/panel/swarm/identities', {
      cookie: sessionCookie,
      body: { text: 'spare.one@gmail.com:SparePass-11' },
    });
    assert.equal(spare.body.imported, 1);
    const again = await http('GET', '/api/panel/swarm', { cookie: sessionCookie });
    const spareRow = again.body.identities.find((i) => i.status === 'available');
    const removed = await http('DELETE', `/api/panel/swarm/identities/${spareRow.id}`, { cookie: sessionCookie });
    assert.equal(removed.status, 200);
  });

  test('connection helper honours tickets and sessions, nothing else', async () => {
    // Fixture: one dedicated gated account for this test's assertions.
    upstreamState.gatedOnMint = true;
    await http('POST', '/api/panel/swarm/generate', { cookie: sessionCookie, body: { count: 1 } });
    upstreamState.gatedOnMint = false;
    const listing = await http('GET', '/api/panel/swarm', { cookie: sessionCookie });
    const victim = listing.body.accounts.find((entry) => entry.status === 'social_required');
    assert.ok(victim, 'fixture: gated account exists');

    // Signed-out with no ticket: refused (the pre-desktop 401 the user saw).
    const denied = await fetch(`${baseUrl}/swarm-connect/${victim.id}`, { redirect: 'manual' });
    assert.equal(denied.status, 401, 'helper leaks no credentials to signed-out visitors');

    // Ticket flow: exactly how the isolated desktop window opens the helper.
    const ticket = await http('GET', `/api/panel/swarm/accounts/${victim.id}/helper-ticket`, { cookie: sessionCookie });
    assert.equal(ticket.status, 200);
    assert.match(ticket.body.url, /\?t=\d+\.[0-9a-f]+\.[0-9a-f]+$/);
    const viaTicket = await fetch(`${baseUrl}${ticket.body.url}`);
    assert.equal(viaTicket.status, 200, 'a valid ticket admits the isolated window');
    const markup = await viaTicket.text();
    assert.match(markup, /accounts\/google\/login\/\?process=connect/);
    assert.match(markup, /Connect Google/);
    assert.ok(!markup.includes(UPSTREAM_KEY_GOOD), 'raw upstream keys never appear on the helper page');

    // A ticket for account A must not be replayed for account B's page.
    const second = listing.body.accounts[1] ?? victim;
    const cross = await fetch(`${baseUrl}/swarm-connect/${second.id}?t=${ticket.body.url.split('t=')[1]}`);
    if (second.id !== victim.id) assert.equal(cross.status, 401, 'tickets are bound to one account');

    // Tampered ticket: refused even though shape is right.
    const raw = ticket.body.url.split('t=')[1];
    const tampered = raw.slice(0, -1) + (raw.endsWith('0') ? '1' : '0');
    const bad = await fetch(`${baseUrl}/swarm-connect/${victim.id}?t=${tampered}`);
    assert.equal(bad.status, 401);

    // Plain browser flow still works with the session cookie.
    const viaSession = await fetch(`${baseUrl}/swarm-connect/${victim.id}`, { headers: { cookie: sessionCookie } });
    assert.equal(viaSession.status, 200);

    const missing = await fetch(`${baseUrl}/swarm-connect/999999`, { headers: { cookie: sessionCookie } });
    assert.equal(missing.status, 404);
  });
});

function freePort() {
  return new Promise((resolvePort) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => resolvePort(port));
    });
  });
}
