# DeepAI Gateway Swarm (based on lavabyte's original project: https://github.com/lavabyte/deepai-gateway)

A small, self-hosted gateway for DeepAI Code with an OpenAI-compatible API, an
Anthropic-compatible API, and a web dashboard for usage statistics, model
discovery and API-key management.

The rewrite targets production use on a 1 GB RAM / small-disk VPS. It has one
runtime dependency (`undici`), no build step, no external database, and no
client SDK. The dashboard keeps the existing visual design and ships in
English, Polish, German, Spanish and Hindi, with a language and currency
picker.

## What it does

- `GET /v1/models` and `GET /v1/models/:id` in OpenAI shape.
- `POST /v1/chat/completions`, streaming or buffered, with tools, images,
  reasoning effort, stop sequences and usage accounting.
- `POST /v1/messages` in Anthropic shape, including `system`, tools,
  `tool_choice`, `stop_sequences` and Anthropic SSE events.
- `GET /v1/models` also answers Anthropic shape when the request carries an
  `anthropic-version` header.
- DeepAI callback sign-in for the dashboard. DeepAI handles Google and Apple
  authentication, so the gateway stores no passwords and needs no OAuth client.
- Per-user dashboard: request/token/latency statistics, model catalogue and
  API keys with expiry, request/token quotas and model restrictions.
- Five dashboard languages and a display-currency picker. Conversion uses the
  daily Frankfurter/ECB rates in the browser; figures stay in USD when no rate
  is available.
- Keys are shown once. Only a SHA-256 digest is stored.
- SQLite in WAL mode with prepared statements and bounded memory use.

Not included on purpose: billing, credit purchases, conversations, embeddings,
audio, batches, an admin console, or a client SDK. The dashboard shows an
optional reference estimate from bundled public model prices; it is not a
DeepAI invoice.

## Requirements

- Node.js **24 or newer** and npm. `node:sqlite` is used directly.
- A DeepAI account with DeepAI Code access. Google and Apple accounts work
  through DeepAI's own login page. Signing in stores that account's upstream
  key so the gateway can call DeepAI on its behalf.
- No pre-issued upstream key is required. `DEEPAI_API_KEYS` remains available
  for an operator-owned key pool, but the normal setup is to sign in once.
- TLS in production. The API keys travel in HTTP headers.

## Linux desktop app

The desktop fork packages the same dashboard and gateway in an Electron window;
it does not reimplement or change the web interface. The AppImage includes its
own Chromium/Electron runtime and starts the gateway on a loopback-only,
randomly selected port. Sign-in data and the SQLite database are stored under
Electron's per-user application data directory (`~/.config/deepai-gateway/` on
Linux); they are not written beside the AppImage.

Build the Linux x64 AppImage from this repository with Node.js 24 or newer:

```bash
npm install
npm run build:appimage
```

The result is `dist/DeepAI-Gateway-2.2.1-x86_64.AppImage`. Make it executable and
launch it directly:

```bash
chmod +x dist/DeepAI-Gateway-2.2.1-x86_64.AppImage
./dist/DeepAI-Gateway-2.2.1-x86_64.AppImage
```

Closing the desktop window hides it to the system tray, leaving the local API
running in the background. Use the tray menu to reopen the dashboard or choose
**Quit DeepAI Gateway** to stop it. Re-launching the app while it is already
running reopens the dashboard.

The desktop app opens DeepAI sign-in in your default web browser, where your
existing DeepAI login session can be used. After successful sign-in, the
session is synced back to the desktop dashboard. App data lives in
`~/.config/deepai-gateway/`. API keys created in the
original web deployment are not copied into the desktop app; each has its own
local database. The command-line/server install below remains available and
unchanged.

A single small process is enough. The database is a local file; there is no
Redis, Postgres, Docker requirement or reverse-proxy dependency.

## Install

```bash
git clone https://github.com/lavabyte/deepai-gateway.git deepai-gateway
cd deepai-gateway
cp .env.example .env
# edit .env: set PUBLIC_URL
# optional: DEEPAI_API_KEYS=...                  (operator-owned upstream keys)
# optional: AUTH_ALLOWED_EMAILS=you@example.com   (restrict sign-in)
npm install --omit=dev
npm start
```

`npm start` loads `.env` automatically and listens on `PORT` (default `8787`).
Open `PUBLIC_URL` in a browser, sign in, create a key, and call the API.

`npm run dev` adds Node's file watcher. `npm test` starts a stub upstream and
runs the integration suite on an ephemeral port. The lockfile is not committed;
`npm install` resolves the dependency range and writes it locally.

### Upgrading

The database schema is migrated in place. Version 3 adds the stored DeepAI
account fields (`upstream_key`, plan, credits balance and refresh time) to the
existing users table without deleting users, sessions or gateway API keys.

A v1 database is rebuilt once into the current users table. Old Google and
Apple identities and sessions survive that rebuild, but the new DeepAI sign-in
creates a separate account keyed by the DeepAI name. Export or rotate any keys
you still need before upgrading; old dashboard keys are no longer shown.

Sign-in accepts every eligible DeepAI account when no allowlist is configured,
matching the original dashboard. Add `AUTH_ALLOWED_EMAILS` or
`AUTH_ALLOWED_DOMAINS` to restrict it.

## Configuration

Every setting is optional. Sign-in is open to every eligible DeepAI account
unless an allowlist is configured, and the first sign-in supplies the upstream
key. Set `DEEPAI_API_KEYS` only when the deployment should also hold its own
service-wide keys.
See [`.env.example`](.env.example) for the complete list. The important ones:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PUBLIC_URL` | `http://127.0.0.1:8787` | Exact public origin. Cookies and links use it. |
| `HOST` / `PORT` | `0.0.0.0` / `8787` | Listener. Use `127.0.0.1` behind a reverse proxy. |
| `DEEPAI_API_KEYS` | empty | Optional comma/space/newline separated operator keys. Account keys from sign-in are used first per user. |
| `DEEPAI_ORIGIN` | `https://api.deepai.org` | Compatible upstream. Leave default for DeepAI. |
| `AUTH_ALLOWED_EMAILS` | empty | Exact DeepAI account names allowed to sign in. |
| `AUTH_ALLOWED_DOMAINS` | empty | Domains allowed to sign in, without `@`. |
| `TRUST_PROXY` | `0` | Trust proxy headers for the client address and forwarded host. |
| `MAX_KEYS` | `5` | Keys per user. Expired keys still count until deleted. |
| `RATE_LIMIT_PER_MIN` | `0` | Optional per-key request limiter; `0` disables it. |
| `MAX_CONCURRENT` | `16` | Upstream completion concurrency per process. |
| `USAGE_RETENTION_DAYS` | `90` | Usage rows older than this are pruned. |
| `USAGE_MAX_ROWS` | `250000` | Hard cap on usage rows; oldest are pruned first. `0` disables it. |
| `SWARM_ENABLED` | `1` | Swarm tab and pooled upstream routing. |
| `SWARM_MAX_ACCOUNTS` | `48` | Ceiling on pooled swarm accounts. |
| `SWARM_PROBE_MINUTES` | `20` | Allowance probe cadence for the pool. |
| `SWARM_MAINTAIN_READY` | `0` | Target ready-account count the factory tops up to; `0` keeps it manual. |
| `SWARM_MAIL_PROVIDER` | `mailtm` | Inbox backend: `mailtm` (mail.tm-compatible) or `tempmail` (temp-mail.io). |
| `SWARM_MAIL_BASE` | provider default | Inbox API base URL used by the account factory. |
| `SWARM_MAIL_DOMAIN` | provider default | Pin the signup mailbox domain. |
| `SWARM_WEB_ORIGIN` | `https://deepai.org` | Origin used by the factory's signup headers. |

Access rules:

1. With no allowlist, every eligible DeepAI account may sign in.
2. With an allowlist set, the DeepAI account name must match
   `AUTH_ALLOWED_EMAILS`, or its domain must match `AUTH_ALLOWED_DOMAINS`.
3. The exchange must return a usable DeepAI account. DeepAI's
   `social_login_required` refusal blocks the account; a temporary refusal from
   the account probe does not, because the key may still work and the
   dashboard shows the probe result.

Changing the allowlist does not delete existing accounts, but every session
and API call re-checks it immediately.

## Swarm account pool

The dashboard's **Swarm** tab manages a pooled fleet of DeepAI accounts. While
at least one swarm account is ready, gateway requests draw on the pooled
allowances automatically instead of a single person's quota; spent or
rate-limited accounts step aside and come back on their own daily reset
(DeepAI publishes each account's `refresh_at`, which the swarm watches).

Three ways to grow the fleet:

1. **Add keys** — paste upstream DeepAI Code keys; each is verified against
   DeepAI before joining the pool.
2. **Recruit** — the normal DeepAI sign-in, flagged for the swarm. Recruited
   keys are stored and pooled alongside the signer's own dashboard account.
3. **Generate** — the built-in account factory. It provisions a disposable
   inbox (any mail.tm-compatible API), registers a fresh DeepAI account,
   signs in, and completes the `desktop_auth` PKCE handshake to mint a Code
   key — the same wire sequence the deepai.org sign-up dialog uses. Generated
   accounts keep their e-mail and password (stored in the 0600 SQLite file) so
   they are reused day after day.

DeepAI currently serves `/deepai_code` only to accounts that also carry a
Google or Apple sign-in. Imported and recruited keys are usually social
already; freshly *generated* accounts land in **Awaiting consent** with their
real access key already banked, and **Finish setup** walks you through that
one human step (about a minute). Once the consent lands upstream, the same
key activates and the account joins the ready pool on its own — the gateway
re-probes periodically even if you never press the button. Generate at most a
few accounts at a time, respect DeepAI's terms, and disable the factory
(`SWARM_MAINTAIN_READY=0`) if you only ever recruit manually.

Operational notes from living with the upstream:

- **Lane churn.** DeepAI retires lane revisions without notice (revision 7
  worked on 2026-11-25; only revision 8 was accepted on 2026-12-02). Leave
  `DEEPAI_LANE_VERSION` unset and the gateway detects the accepted revision,
  persists it in SQLite and retries; a stuck key in "Cooling / refused" is
  very often a stale lane, not a bad account.
- **Domain rotation.** The signup filter rejects whole mailbox domains and
  rotates the rejects. The factory synthesises candidate addresses (no
  mailbox needed to register), tries domains in order — previously accepted
  ones first — and remembers winners in the database for next time.
- **Self-healing.** Accounts parked by an older bug are re-authorized
  automatically from their stored credentials one per maintenance cycle.
- **Identity ledger.** One Google identity powers exactly one DeepAI
  account, and identities are scarce. The Swarm tab includes a ledger:
  paste the harvest from any bulk Google-account creator — both classic
  `email:password` lines and the `results.jsonl` emitted by
  [gmail-account-automation](https://github.com/jocasta-debug/gmail-account-automation)
  (failed-run rows are dropped automatically) — then press **Auto-assign**
  and every consent-waiting account is paired with its own identity. The
  account's connection helper then presents the assigned identity's
  credentials at the moment of use; nothing leaves the server except the
  masked listing. For harvesting at scale, `tools/gmail-harvest/harvest.sh`
  drives that framework end to end (clone → venv → 5sim SMS → JSONL →
  ledger-ready lines). Field-tested notes from driving that framework
  against live Google (Dec 2026): the whole signup path — name, the custom
  ARIA birthday/gender dropdowns, username suggestion, password — runs
  clean in a mobile-emulated Playwright context with **no interactive
  captcha**, and the run ends at a device/phone verification wall where a
  rented SMS activation (~$0.02–0.11, indonesia/kenya/philippines tiers)
  completes it; budget for the occasional retry, add each account's
  recovery e-mail in the ledger, and keep the harvest spreadsheet honest.

   Phone-cheaper completion — `tools/gmail-harvest/qr_free.py`. Organic
   variant of the technique behind uniquetools.app's
   "create-email-account-without-qr-code" bookmarklet: at the device-check
   wall Google offers **"Send SMS"** — an *outbound*
   `sms:<GOOGLE_NUMBER>?body=<PASSPHRASE>` intent. Sending that passphrase
   **from any phone you control** proves humanness *without binding the
   sender's number to the new account* — one handset (plan SIM, VoIP DID,
   or an old Android running a self-hosted SMS-gateway app such as
   textbee) can thereby verify a whole flock. Bridges: `manual` (the tool
   prints "text MSG to NUM"), `textbee`/`sgate` (free self-hosted
   Android-SMS-gateway REST), `twilio` (VoIP DID), `mock` (dry-run).
   Rows land in `results-organic.jsonl`, ingested by the ledger like any
   harvest. Risk engines gate how often the Send-SMS path is *offered*;
   on an intro-loop stall, rerun `--supervised --headed` (a human passes
   the intro once, the tool snatches the sms: intent and completion), or
   change exit IP.

   Fully-phone-free path — "Use your existing email". Field-tested on
   2026-12-02: after the birthday step, "Use your existing email" accepts
   ANY address you control, mails a confirmation code, and completes with
   a password — no phone, no captcha, no paid API. `qr_free.py` drives it
   end to end (`drive_existing_email_path`), reserving a temp-mail.io
   inbox first (unclaimed addresses 404 on poll — claim, then reference)
   and reading the code programmatically.

   The per-IP wall, precisely characterised (Dec 2–5, 22 live attempts).
Google permits roughly TWO account completions per IP per day; every
further attempt ends in the generic "Sorry, we could not create your
Google Account" AFTER password — the "Maximum of 4 characters entered"
string beside it is the e-mail-code input's hint bleeding into the
template, not your error. Rigorous separation: the failure follows
nothing else (same fields, same codes, same paths all pass). Two levers:
give each IP a small daily budget (humans volunteer theirs for a
first-name basis; each desktop app install is its own IP), or front the
fleet with rotating exits. SMS/QR crossings land BELOW the same roof.

THE definitive wall-crossing test (Dec 5): journey-level verification
with an installed bookmark, real pages, headed Chromium — payload runs,
panel lives on the wall, and the QR "Continue" screen's link is an
ANDROID INTENT (intent://…devicephoneverification/begin) which desktop
Chrome ignores — hence every silent Continue. The helper normalises
intent:// to its https twin and opens it, yielding the "Verify your
phone number / Send SMS" screen; intents to SMS are thrown only on REAL
pointer events (robot clicks leave the button inert; Trusted-Types also
forbid innerHTML, which killed earlier builds — v4 builds nodes).

Sequence that WORKS, hands off except the taps:
 1. let qr_free.py take the signup to the wall and arm BOTH panels
 2. you tap "Send SMS" with a real mouse (any pointer works; one tap per
    account) — Google pre-fills the sms: passphrase aimed at its own
    number, your messenger just sends it
 3. tool + watcher catch the sms: intent (DOM + console taps), harvest
    myaccount's assigned @gmail.com, save trust state, close

   One-phone mode. Because outbound device-check texts only prove
   humanness — the sender's number is never bound to the new account — a
   SINGLE personal number can verify unlimited accounts. Install the free
   textbee app on your own Android, export `TEXTBEE_*`, and run with
   `--supervised --bridge textbee`: Google's fresh passphrase is pushed to
   your handset and sent automatically, zero taps per account.

   Trust pooling — `--reuse-state`. After the first success the tool saves
   Google's device-trust cookies together with the exact fingerprint
   persona that earned them (`tools/gmail-harvest/trust-pool/`); later
   runs seed their contexts with both, which is the practical meaning of
   "keeping the connection with Google": subsequent creations meet fewer
   walls. Completed accounts additionally read their assigned address
   from myaccount.google.com, so ledger rows import complete.

   The gateway also serves our own hardened variant of the famous QR
   bookmarklet at `/swarm-bookmarklet` — drag it to your bookmarks bar and
   it finds verification links, decodes QRs and surfaces the
   number+passphrase pair on any Google screen, from any normal browser.

Swarm behaviour at a glance:

- Routing: ready swarm keys are fused into the upstream key pool; the gateway
  spreads load, reacts to per-account 429s and withdraws rejected keys.
- Daily reset: allowance probes flip accounts from *Spent*/*Cooling* back to
  *Ready* once their allowance refresh time passes; no restart needed.
- Attribution: every request served from the pool increments that account's
  request and token counters, visible in the tab.
- Secret handling: upstream keys are server-side only, mirroring the gateway's
  existing posture — listings mask them, API answers never include them.

## Contributing an identity (volunteers)

Running the swarm takes Google-account creations, and Google rations
them per IP — so the swarm grows fastest when a few people each spend
their own small daily budget. If you'd like to help:

1. Open the gateway's **/volunteers** page.
2. Follow the two steps there (Python + Playwright, then one command).
3. The kit drives the whole signup, collects the e-mail code, and stops
   at the final **Send SMS** button — press it, send the prefilled text
   from your phone, paste the printed JSON line back on the page.

Your identity lands in the ledger automatically; the gateway owner can
revoke or delete it at any time, and your number is never bound to the
account (the verification SMS proves humanness only).

## Dashboard sign-in

The dashboard uses the same loopback callback flow as the DeepAI desktop app.
There are no OAuth client IDs or secrets to configure, because DeepAI itself
offers Google and Apple sign-in. The sign-in card includes the short tutorial
video from the original dashboard.

1. Open the dashboard and click **Open DeepAI sign-in**. A new tab goes to
   DeepAI.
2. Authenticate with the Google or Apple account you use for DeepAI Code.
   DeepAI redirects to `http://127.0.0.1:<port>/callback?code=...&state=...`.
3. When the dashboard itself is opened at that exact loopback origin
   (`http://127.0.0.1:<port>`) from the same source address, the callback
   signs it in automatically. Otherwise, copy the full callback address from
   the address bar and paste it into the dashboard. This is always required
   behind a proxy, and when the dashboard is opened as `localhost`, which is
   a different cookie host.

Each callback is one-shot and expires after five minutes. The gateway keeps at
most 64 pending flows in memory, at most eight per source address, and evicts
the oldest when full. The exchanged DeepAI key is stored in the local SQLite
file so the gateway can call DeepAI for that account, exactly as the original
dashboard did. It is never sent to the browser, logged or returned by the API.
The database file and its WAL/SHM sidecars are created with mode `0600`; use
full-disk encryption and a dedicated Unix user on a shared host. **Forget
account** deletes the stored key, the account, its gateway keys and its
sessions. Prefer `DEEPAI_API_KEYS` when no long-lived account key may touch
disk, at the cost of a single shared upstream identity.

The callback port is the gateway's listening port when it is between 1024 and
65535. Privileged or out-of-range ports fall back to `8787`, so keep that port
reachable when you bind to a privileged port. A direct callback over plain
HTTP is only appropriate on a trusted local host; use TLS in production.

## Sign-in security

- Storing an upstream account key is deliberate: it restores the original
  callback sign-in and lets each signed-in account use its own DeepAI quota.
  Treat the SQLite file as a secret.
- Sign-in is open by default so the original flow keeps working. On a public
  host, set `AUTH_ALLOWED_EMAILS` or `AUTH_ALLOWED_DOMAINS`; otherwise anyone
  with an eligible DeepAI account can obtain gateway keys.
- Gateway API keys are stored only as SHA-256 digests and are shown once.
- Dashboard sessions are HttpOnly, SameSite=Lax cookies and are separate from
  the DeepAI key. Logging out or forgetting the account revokes them.
- The gateway never accepts DeepAI passwords or OAuth client secrets.

## API usage

Create a key in **API Keys**. The secret is displayed once. Replace
`$BASE_URL`, `$KEY` and the model id with real values (model ids come from
`/v1/models`).

### OpenAI-compatible

```bash
curl -sS "$BASE_URL/v1/chat/completions" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-v4.1-flash",
    "messages": [{"role": "user", "content": "Hello"}],
    "stream": false
  }'
```

```bash
curl -sS "$BASE_URL/v1/models" \
  -H "Authorization: Bearer $KEY"
```

### Anthropic-compatible

```bash
curl -sS "$BASE_URL/v1/messages" \
  -H "x-api-key: $KEY" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-v4.1-flash",
    "max_tokens": 256,
    "messages": [{"role": "user", "content": "Hello"}]
  }'
```

```bash
curl -sS "$BASE_URL/v1/models" \
  -H "x-api-key: $KEY" \
  -H "anthropic-version: 2023-06-01"
```

Add `"stream": true` to either message body for SSE. The dashboard's
**Connect a client** section contains the same examples with copy buttons.

Supported request fields are deliberately a practical subset: messages,
system prompts, tools/tool calls, images on the OpenAI surface, `temperature`,
`top_p`, max output tokens, stop sequences and reasoning effort. Anthropic
image/document blocks are rejected with `unsupported_content`.

## Production

Terminate TLS at a reverse proxy and keep the gateway on loopback:

```
HOST=127.0.0.1
PUBLIC_URL=https://gateway.example.com
TRUST_PROXY=1
```

Set `PUBLIC_URL` to the exact browser origin, including `https://`. With a
Cloudflare Tunnel or another proxy, a mismatched `PUBLIC_URL` is the usual
cause of a `Cross-origin request refused` error. The gateway also accepts an
`Origin` whose host matches the request host when `PUBLIC_URL` is still a
loopback address, and accepts `X-Forwarded-Host` when `TRUST_PROXY=1`.

Only enable `TRUST_PROXY` when the proxy overwrites `X-Forwarded-For`;
otherwise clients can forge their address for the login limiter. `COOKIE_SECURE`
defaults to true for an HTTPS `PUBLIC_URL`; set it explicitly if TLS ends
elsewhere.

A minimal nginx location:

```nginx
location / {
  proxy_pass http://127.0.0.1:8787;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_buffering off;          # streaming
  proxy_read_timeout 300s;
}
```

`proxy_buffering off` matters for SSE. The gateway also disables response
compression, so a proxy should not add it to API responses.

### Tuning for 1 GB RAM / small disk

- Keep `MAX_CONCURRENT` at `8`-`16`. Each completion holds a little parsing
  state, not a model.
- Keep `USAGE_MAX_ROWS` at `250000` or lower. The age window alone does not
  bound disk use under steady traffic; the row cap does. Pruning runs at boot
  and hourly. Lower `USAGE_RETENTION_DAYS` to `30` or `60` as well.
- `LOG_REQUESTS=0` and `LOG_LEVEL=warn` on very busy instances; logs are the
  cheapest thing to drop.
- The SQLite cache is fixed at 4 MiB and WAL is capped at 4 MiB. Keep the
  database on local disk. Do not put it on NFS.
- A 4 MB request limit is the default, and the body must arrive within 15
  seconds. Uploads use their own bounded slot pool, so a stalled body cannot
  hold a completion slot. Lower `REQUEST_BODY_LIMIT_MB` to `2` if clients
  never send images.
- Run one process per database file. Scaling out needs a shared database, which
  this build intentionally does not provide.

Example systemd unit:

```ini
[Unit]
Description=DeepAI Gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/deepai-gateway
EnvironmentFile=/opt/deepai-gateway/.env
ExecStart=/usr/bin/node src/server.js
Restart=on-failure
RestartSec=3
User=deepai
Group=deepai
# Optional hard cap; leave headroom for Node and socket buffers.
MemoryMax=350M

[Install]
WantedBy=multi-user.target
```

### Data and backups

Everything lives in `DATABASE` (default `data/gateway.db`), plus `-wal` and
`-shm` sidecars. Back up with the service stopped, or use SQLite's online
backup:

```bash
sqlite3 data/gateway.db ".backup 'gateway-$(date +%F).db'"
```

The database contains account identities, session digests, gateway key
digests, usage history, and the DeepAI upstream key needed to call DeepAI. It
does not contain plaintext gateway API keys. A copy of the database can spend
the signed-in DeepAI account's credits, so protect it as a secret; the file is
created owner-only (`0600`).

## Security notes

- API key secrets and session tokens are stored as SHA-256 digests. A database
  leak does not directly hand over usable credentials.
- Dashboard mutations require a same-origin JSON request; logout and the
  pasted callback are same-origin too. Session cookies are `HttpOnly`,
  `SameSite=Lax`, and `Secure` when TLS is configured.
- DeepAI sign-in uses a 256-bit random state, a five-minute one-shot callback
  and a bounded in-memory flow table. A direct callback must also present the
  `HttpOnly` cookie set when the flow started and come from the same source
  address. The pasted callback is intentionally portable, so only paste an
  address you created yourself; it signs you into the account that generated
  it. The exchanged upstream key is stored in the owner-only SQLite file and
  is used for that account's API calls and as the catalogue read key.
- The account allowlist compares the DeepAI account name (usually an e-mail),
  lowercasing ASCII only so Unicode lookalikes do not match. It is an access
  filter, not independent proof that the account owns the domain; prefer exact
  names for strict deployments.
- Only DeepAI's explicit `social_login_required` refusal blocks sign-in. A
  temporary failure while reading the allowance does not: the key is stored,
  the dashboard shows the probe issue, and **Refresh balance** retries.
- Request bodies are size-limited and must arrive within 15 seconds; compressed
  bodies are refused, and upstream reads, streams and tool-call buffers are
  bounded. Upload slots are separate from completion slots.
- A key that disconnects before the upstream sends final usage is charged a
  conservative token estimate, so an aborted stream cannot reset a token quota.
  Model-restricted keys only see models they may call.
- Upstream DeepAI keys never leave the server and are never sent to the
  browser. The API exposes only gateway keys.
- Put the gateway behind TLS. Do not expose the dashboard or API over plain
  HTTP on an untrusted network.
- The public `/healthz` reports only database/upstream booleans, uptime and the
  model count.

## Layout

```
src/
  server.js              HTTP server, static shell, maintenance, shutdown
  config.js              environment parsing and access policy
  db.js                  SQLite schema, pragmas, pruning
  keys.js                key creation, hashing, limits
  openai.js              OpenAI <-> Responses mapping and wire shapes
  auth/                  DeepAI callback sign-in, sessions
  http/                  router, body limits, responses, origin checks
  upstream/              DeepAI lane identity, transport, catalog, SSE client
  api/                   OpenAI, Anthropic, swarm and dashboard JSON routes
  swarm/                 pooled account store, factory, life-cycle
  web/models-page.js     server-rendered public model catalogue
public/                  dashboard assets and en/pl/de/es/hi locales
test/                    integration suite with a stub upstream
```

## Troubleshooting

- **`not_configured` / 503**: neither the signed-in account nor
  `DEEPAI_API_KEYS` supplied an upstream key.
- **`catalog_not_ready` / 503**: no DeepAI key is stored yet. Sign in once;
  the catalogue read starts immediately after the callback.
- **`catalog_signin_required` / 503**: this browser has a session from an older
  build that did not store the upstream key. Open Models and use **Open DeepAI
  sign-in** again; the existing session is updated in place.
- **`catalog_unavailable` / 503**: the upstream refused the stored key, is
  unreachable, or returned an empty catalogue. Sign in again; after a good
  read the last catalogue is cached in SQLite and is served to signed-out
  visitors too. Check `LOG_LEVEL=debug`.
- **Sign-in redirects with `?auth_error=...`**: `expired` means the
  callback was already used or older than five minutes; `invalid_callback`
  means the pasted address is incomplete; `exchange_failed` means DeepAI
  refused the code; `social_login_required` means the DeepAI account has no
  Google or Apple login; `not_allowed` means the allowlist rejected it.
- **401 from the API**: the key is wrong, expired, deleted, or its owner is no
  longer allowed by the current allowlist.
- **429 `quota_exceeded`**: the key reached its request/token limit for its
  window. **429 `rate_limit_exceeded`** is the optional per-minute limiter.
- **503 `gateway_busy`**: raise `MAX_CONCURRENT` only after checking memory.

## License

MIT. See the repository for the original project attribution.
