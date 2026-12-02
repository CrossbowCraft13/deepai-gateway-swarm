import { createHash, getRandomValues } from 'node:crypto';

const ADJECTIVES = [
  'brisk', 'calm', 'clever', 'coral', 'crisp', 'dawn', 'eager', 'fern', 'gentle', 'gleaming',
  'harbor', 'ivy', 'jolly', 'keen', 'lunar', 'maple', 'mellow', 'north', 'opal', 'pine',
  'quill', 'rapid', 'ripple', 'sienna', 'slate', 'solstice', 'spruce', 'tidal', 'umber', 'willow',
];

const NOUNS = [
  'anchor', 'basin', 'beacon', 'brook', 'cedar', 'cipher', 'comet', 'delta', 'ember', 'falcon',
  'gable', 'grove', 'hill', 'island', 'jetty', 'lantern', 'meadow', 'needle', 'orchard', 'pivot',
  'ridge', 'saddle', 'spire', 'summit', 'thicket', 'timber', 'valley', 'wharf', 'wick', 'zenith',
];

const SYMBOLS = '!@#$%^&*-_=+';

function pick(list) {
  return list[Math.floor(Math.random() * list.length)];
}

export function makeHandle() {
  const digits = String(Math.floor(Math.random() * 10_000)).padStart(4, '0');
  return `${pick(ADJECTIVES)}.${pick(NOUNS)}.${digits}`;
}

export function makePassword() {
  const capitalise = (word) => word.charAt(0).toUpperCase() + word.slice(1);
  const digits = String(Math.floor(Math.random() * 900) + 100);
  const symbol = SYMBOLS[Math.floor(Math.random() * SYMBOLS.length)];
  return `${capitalise(pick(ADJECTIVES))}.${capitalise(pick(NOUNS))}${digits}${symbol}`
    + capitalise(pick(NOUNS));
}

export function pkcePair() {
  const bytes = getRandomValues(new Uint8Array(32));
  const verifier = Buffer.from(bytes).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge };
}

const BASE62 = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

function randomString(length) {
  let out = '';
  for (let i = 0; i < length; i += 1) out += BASE62[Math.floor(Math.random() * BASE62.length)];
  return out;
}

const DISPOSABLE_HINT = 'please use your own email address';
const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36';

function describeUpstreamError(status, text) {
  const error = new Error(`DeepAI answered HTTP ${status}: ${String(text ?? '').slice(0, 200)}`);
  error.status = status;
  return error;
}

function collectCookies(response, jar) {
  const pieces = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [];
  for (const piece of pieces) {
    const [pair] = piece.split(';');
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (name === '' || value === '') continue;
    jar.set(name, value);
  }
}

function cookieHeader(jar) {
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ');
}

/**
 * Generic mail.tm-compatible provisioning (mail.tm, mail.gw, clones).
 */
export class MailboxProvider {
  constructor({ base, fetchImpl, logger, domain = '' }) {
    this.base = String(base ?? '').replace(/\/+$/, '');
    this.fetchImpl = fetchImpl ?? globalThis.fetch;
    this.logger = logger ?? null;
    this.preferredDomain = domain;
  }

  async request(path, { method = 'GET', body = null, token = null, maxBackoffs = 4 } = {}) {
    const headers = { accept: 'application/json', 'user-agent': 'deepai-gateway-swarm' };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    if (body !== null) headers['content-type'] = 'application/json';
    const send = () => this.fetchImpl(`${this.base}${path}`, {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    let response = await send();
    // Shared inbox APIs throttle aggressively (mail.tm); honour Retry-After
    // with an escalating pause instead of hammering.
    for (let backoff = 0; response.status === 429 && backoff < maxBackoffs; backoff += 1) {
      const announced = Number(response.headers.get('retry-after'));
      const delay = Number.isFinite(announced) && announced > 0
        ? Math.min(30_000, announced * 1_000)
        : [2_000, 5_000, 10_000, 20_000][Math.min(backoff, 3)];
      await new Promise((pause) => setTimeout(pause, delay));
      response = await send();
    }
    const text = await response.text();
    let payload = null;
    try { payload = text === '' ? null : JSON.parse(text); } catch { payload = null; }
    if (!response.ok) {
      const error = new Error(`mailbox answered HTTP ${response.status}: ${text.slice(0, 200)}`);
      error.status = response.status;
      error.payload = payload;
      throw error;
    }
    return payload;
  }

  async createMailbox(handle) {
    let domain = this.preferredDomain;
    if (domain === '') {
      const payload = await this.request('/domains');
      // mail.tm answers either Mercure-style { 'hydra:member': [...] } or a
      // bare array depending on negotiation; accept both plus plain pagination.
      const members = Array.isArray(payload)
        ? payload
        : Array.isArray(payload?.['hydra:member'])
          ? payload['hydra:member']
          : Array.isArray(payload?.member)
            ? payload.member
            : [];
      domain = members.find((entry) => entry?.isActive !== false)?.domain ?? members[0]?.domain ?? '';
      if (domain === '') throw new Error('mailbox provider offered no domains');
    }
    const address = `${handle.replace(/[^a-z0-9]/gi, '')}${Math.floor(Math.random() * 90 + 10)}@${domain}`;
    const password = makePassword();
    await this.request('/accounts', { method: 'POST', body: { address, password } });
    const tokenResponse = await this.request('/token', { method: 'POST', body: { address, password } });
    if (typeof tokenResponse?.token !== 'string' || tokenResponse.token === '') {
      throw new Error('mailbox provider did not return an access token');
    }
    return { address, password, token: tokenResponse.token };
  }
}

/**
 * temp-mail.io provisioning: public domains that commonly pass upstream
 * "own email address" filters. Credentials belong to DeepAI; this provider
 * only reserves the inbox address.
 */
export class TempMailProvider {
  constructor({ base, fetchImpl, logger, domain = '' }) {
    this.base = String(base ?? '').replace(/\/+$/, '') || 'https://api.internal.temp-mail.io';
    this.fetchImpl = fetchImpl ?? globalThis.fetch;
    this.logger = logger ?? null;
    this.preferredDomain = domain;
  }

  async request(path, { method = 'GET', body = null } = {}) {
    const headers = { accept: 'application/json', 'user-agent': 'deepai-gateway-swarm' };
    if (body !== null) headers['content-type'] = 'application/json';
    const response = await this.fetchImpl(`${this.base}${path}`, {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    const text = await response.text();
    let payload = null;
    try { payload = text === '' ? null : JSON.parse(text); } catch { payload = null; }
    if (!response.ok) {
      const error = new Error(`mailbox answered HTTP ${response.status}: ${text.slice(0, 200)}`);
      error.status = response.status;
      error.payload = payload;
      throw error;
    }
    return payload;
  }

  async createMailbox(handle) {
    let domain = this.preferredDomain;
    if (domain === '') {
      const payload = await this.request('/api/v3/domains');
      const domains = Array.isArray(payload?.domains) ? payload.domains : [];
      domain = domains.find((entry) => entry?.type === 'public' && entry?.isActive !== false)?.name
        ?? domains[0]?.name ?? '';
      if (domain === '') throw new Error('mailbox provider offered no domains');
    }
    const name = `${String(handle).replace(/[^a-z0-9]/gi, '')}${Math.floor(Math.random() * 9000 + 1000)}`;
    const created = await this.request('/api/v3/email/new', {
      method: 'POST',
      body: { name, domain },
    });
    const address = typeof created?.email === 'string' && created.email !== ''
      ? created.email
      : `${name}@${domain}`;
    return { address, password: null, token: null };
  }
}

export function makeMailboxProvider({ kind, ...rest }) {
  if (String(kind).toLowerCase() === 'tempmail') return new TempMailProvider(rest);
  return new MailboxProvider(rest);
}

/**
 * Registers a DeepAI account through the same endpoints the deepai.org
 * sign-up dialog calls, then signs in and completes a desktop_code
 * sign-in (PKCE) to mint a Code API key.
 *
 * Live-verified wire shape (2026-11):
 *   POST /daily-time-sync/registration/  {email, username, password1, password2} -> {key}
 *   POST /daily-time-sync/login/         {username, password} -> sessionid cookie
 *   GET  /deepai_code/desktop_auth/?state&port&code_challenge&code_challenge_method=S256 -> 302 ?code=
 *   POST /deepai_code/desktop_auth/exchange/ {code, code_verifier} -> {api_key, username, is_pro}
 *
 * Note: DeepAI currently serves /deepai_code only to accounts that also carry a
 * Google or Apple sign-in (social_login_required). Freshly generated accounts
 * therefore enrol as `social_required` until that one consent is given with the
 * stored credentials; keys imported or recruited from social sessions are
 * usable immediately.
 */
export async function generateAccount({
  fetchImpl,
  origin,
  webOrigin,
  email,
  password,
  laneVersion = '7',
}) {
  const site = webOrigin ?? 'https://deepai.org';
  const headers = {
    'user-agent': BROWSER_UA,
    origin: site,
    referer: `${site}/`,
  };

  const registrationForm = new URLSearchParams({
    email,
    username: email,
    password1: password,
    password2: password,
  });
  const registered = await fetchImpl(`${origin}/daily-time-sync/registration/`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
    body: registrationForm.toString(),
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  const registrationText = await registered.text();
  let registrationPayload = null;
  try { registrationPayload = JSON.parse(registrationText); } catch { registrationPayload = null; }
  if (!registered.ok) {
    const flat = JSON.stringify(registrationPayload ?? registrationText).toLowerCase();
    if (flat.includes(DISPOSABLE_HINT)) {
      const refusal = new Error('the mailbox domain was rejected by the signup filter');
      refusal.code = 'mailbox_rejected';
      throw refusal;
    }
    throw describeUpstreamError(registered.status, registrationText);
  }
  if (registrationPayload === null || typeof registrationPayload !== 'object'
    || typeof registrationPayload.key !== 'string' || registrationPayload.key === '') {
    throw new Error('registration did not return an account key');
  }

  const jar = new Map();
  const loginForm = new URLSearchParams({ username: email, password });
  const login = await fetchImpl(`${origin}/daily-time-sync/login/`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
    body: loginForm.toString(),
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  const loginText = await login.text();
  if (!login.ok) throw describeUpstreamError(login.status, loginText);
  collectCookies(login, jar);
  const cookies = cookieHeader(jar);
  if (!/(^|;\s*)sessionid=/i.test(`; ${cookies}`)) {
    throw new Error('sign-in did not establish a session');
  }

  let minted;
  try {
    minted = await mintCodeKey({ fetchImpl, origin, cookies, laneVersion });
  } catch (error) {
    // The account itself exists and its credentials are durable; only the
    // desktop_code handshake failed. Surface a typed condition so the caller
    // can still keep the recruit in the social_required holding pen.
    if (/did not redirect/.test(error?.message ?? '')) {
      const socialNeeded = new Error('the account needs a social (Google or Apple) consent before DeepAI Code is served');
      socialNeeded.code = 'social_pending';
      socialNeeded.registrationKey = registrationPayload.key;
      throw socialNeeded;
    }
    throw error;
  }
  return {
    apiKey: minted.apiKey,
    username: minted.username || email,
    isPro: minted.isPro === true,
    registrationKey: registrationPayload.key,
  };
}

/** Completes a desktop_code sign-in for an existing authenticated session cookie string. */
export async function mintCodeKey({ fetchImpl, origin, cookies, laneVersion = '7' }) {
  const { verifier, challenge } = pkcePair();
  const state = randomString(40);
  const desktopAuth = `${origin}/deepai_code/desktop_auth/?state=${encodeURIComponent(state)}`
    + '&port=8787'
    + `&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`;
  const redirectResponse = await fetchImpl(desktopAuth, {
    method: 'GET',
    headers: {
      accept: 'text/html,application/xhtml+xml',
      'user-agent': BROWSER_UA,
      cookie: cookies,
      referer: `${(webOriginOf(origin))}/`,
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(20_000),
  });
  const location = redirectResponse.headers.get('location');
  if (!location) {
    throw new Error(
      `desktop_auth did not redirect (HTTP ${redirectResponse.status}); the account likely needs a social sign-in first`,
    );
  }
  let code = null;
  try {
    code = new URL(location).searchParams.get('code');
  } catch {
    code = null;
  }
  if (typeof code !== 'string' || code === '') throw new Error('desktop_auth redirect carried no code');

  const exchange = await fetchImpl(`${origin}/deepai_code/desktop_auth/exchange/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': BROWSER_UA },
    body: JSON.stringify({ code, code_verifier: verifier }),
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  const text = await exchange.text();
  if (!exchange.ok) throw describeUpstreamError(exchange.status, text);
  let payload = null;
  try { payload = JSON.parse(text); } catch { payload = null; }
  if (payload === null || typeof payload !== 'object'
    || typeof payload.api_key !== 'string' || payload.api_key === '') {
    throw new Error('the sign-in exchange did not return an API key');
  }
  return {
    apiKey: payload.api_key,
    username: typeof payload.username === 'string' ? payload.username : '',
    isPro: payload.is_pro === true,
  };
}

function webOriginOf(origin) {
  const value = String(origin ?? '').replace(/\/+$/, '');
  return value === '' ? 'https://deepai.org' : value;
}
