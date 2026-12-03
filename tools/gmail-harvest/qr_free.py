#!/usr/bin/env python3
"""
qr_free.py — organic "QR-free" Gmail identity completion for the DeepAI
Gateway swarm.

Reimplements (clean-room, from behavioural analysis) the trick popularised
by uniquetools.app's bookmarklet: at Google's device-check wall, the flow
offers "Send SMS", which builds an  sms:<GOOGLE_NUMBER>?body=<PASSPHRASE>
link. Sending that passphrase FROM any phone you control (handset plan,
VoIP DID, spare Android via an SMS-gateway app) completes the device check —
no second camera, no rented receive-number, no QR scanning.

Bridges for the actual radio (--bridge):
  mock     print the sms: intent and continue (dry-runs / CI)
  manual   print "text MSG to NUM", wait for you, then poll
  textbee  POST https://<host>/api/v1/messages/send  (x-api-key)   ← free tier
  sgate    POST https://<host>/api/send {"phoneNumber","message"}   (SMS-Gate)
  twilio   POST /2010-04-01/Accounts/<SID>/Messages.json            (VoIP DID)

Env for bridges: TEXTBEE_HOST, TEXTBEE_KEY, SGS_HOST, SGS_TOKEN,
TWILIO_SID, TWILIO_TOKEN, TWILIO_FROM.

Output: JSONL rows appended to results-organic.jsonl, same schema the
gateway's Identity ledger ingests directly.

Requires: the gmail-account-automation checkout (playwright + fingerprints)
        → point GAA_HOME at it, or it tries ~/.local/share/deepai-gateway/.
"""

import argparse
import json
import os
import re
import sys
import time
from urllib.parse import urlsplit, parse_qs, unquote

import requests

GAA_DEFAULT = os.path.expanduser('~/.local/share/deepai-gateway/gmail-account-automation')
GAA_HOME = os.environ.get('GAA_HOME', GAA_DEFAULT)
sys.path.insert(0, GAA_HOME)

SIGNUP_URL = ('https://accounts.google.com/signup/v2/createaccount'
              '?flowName=GlifWebSignIn&flowEntry=SignUp')


def log(msg):
    print(f'[qr-free] {msg}', flush=True)


# ─────────────────────────────── bridges ────────────────────────────────────

def bridge_send(bridge, number, body):
    """Deliver `body` to `number` through the configured radio.
    Returns (sent: bool, detail: str)."""
    if bridge == 'mock':
        log(f'MOCK-RADIO  → send "{body}" to {number}')
        return True, 'mock'
    if bridge == 'manual':
        log('')
        log('═══ MANUAL SEND ═══')
        log(f'   Text this:  {body}')
        log(f'   To number:  {number}')
        log('═══ (any phone with outbound SMS works) ═══')
        input('[qr-free] press ENTER once sent… ')
        return True, 'manual'
    if bridge == 'textbee':
        host = os.environ.get('TEXTBEE_HOST', 'https://api.textbee.dev')
        key = os.environ['TEXTBEE_KEY']
        device = os.environ.get('TEXTBEE_DEVICE', '')
        url = f'{host.rstrip("/")}/api/v1/gateway/devices/{device}/messages'
        r = requests.post(url, json={'message': body, 'phoneNumbers': [number]},
                          headers={'x-api-key': key}, timeout=20)
        return r.ok, f'HTTP {r.status_code} {r.text[:120]}'
    if bridge == 'sgate':
        host = os.environ['SGS_HOST']
        token = os.environ['SGS_TOKEN']
        r = requests.post(f'{host.rstrip("/")}/api/send',
                          json={'phoneNumber': number, 'message': body},
                          headers={'Authorization': f'Bearer {token}'}, timeout=20)
        return r.ok, f'HTTP {r.status_code} {r.text[:120]}'
    if bridge == 'twilio':
        sid, tok = os.environ['TWILIO_SID'], os.environ['TWILIO_TOKEN']
        sender = os.environ['TWILIO_FROM']
        r = requests.post(
            f'https://api.twilio.com/2010-04-01/Accounts/{sid}/Messages.json',
            data={'To': number, 'From': sender, 'Body': body},
            auth=(sid, tok), timeout=20)
        return r.ok, f'HTTP {r.status_code}'
    raise SystemExit(f'unknown bridge: {bridge}')


# ─────────────────────────── signup choreography ────────────────────────────

def click_action(page, *texts):
    for text in texts:
        for sel in (f'button:has-text("{text}")',
                    f'div[role="button"]:has-text("{text}")',
                    f'span:has-text("{text}")'):
            loc = page.locator(sel)
            if loc.count() > 0:
                loc.first.click()
                return text
    page.keyboard.press('Enter')
    return 'Enter'


def drive_to_wall(page, profile):
    """Run the proven funnel up to the device-check wall. Returns the wall URL."""
    page.goto(SIGNUP_URL, timeout=45_000)
    page.wait_for_selector('#firstName', timeout=20_000)
    page.fill('#firstName', profile['first'])
    page.fill('#lastName', profile['last'])
    click_action(page, 'Next')
    page.wait_for_selector('#day', timeout=20_000)

    combos = page.locator('div[role="combobox"]')
    combos.nth(0).click(); page.wait_for_timeout(500)
    page.locator('ul[role="listbox"] [role="option"]',
                 has_text=profile['month']).first.click()
    page.wait_for_timeout(300)
    page.fill('#day', profile['day'])
    page.fill('#year', profile['year'])
    combos.nth(1).click(); page.wait_for_timeout(500)
    page.locator('ul[role="listbox"] [role="option"]',
                 has_text=profile['gender']).first.click()
    page.wait_for_timeout(300)
    click_action(page, 'Next'); page.wait_for_timeout(4_500)

    # Gmail-address suggestion: click any "…@gmail.com" text row.
    suggestion = page.locator('text=/[a-z0-9.]+@gmail\\.com/').first
    suggestion.click(timeout=10_000)
    page.wait_for_timeout(800)
    click_action(page, 'Next')
    page.wait_for_selector('input[type="password"]', timeout=20_000)
    page.fill('input[type="password"] >> nth=0', profile['password'])
    words = page.locator('input[type="password"]')
    if words.count() > 1:
        words.nth(1).fill(profile['password'])
    click_action(page, 'Next'); page.wait_for_timeout(7_000)
    return page.url


def extract_sms_intent(page, deadline_s=90):
    """Reach Continue → find the sms:<num>?body=<msg> anchor Google renders
    after pressing "Send SMS". Poll generously; risk scoring varies."""
    pressed = press_continue(page)
    if pressed == 'none-found':
        log('Continue control not found (already past intro?)')
    try:
        page.wait_for_load_state('domcontentloaded', timeout=15_000)
    except Exception:
        pass
    page.wait_for_timeout(3_000)

    send_variants = ('Send SMS', 'Send a text message', 'Send text',
                     'Send', 'Text message', 'Use your phone')
    deadline = time.time() + deadline_s
    tried_send = set()
    sweep = 0
    stale_intro_presses = 0
    while time.time() < deadline:
        sweep += 1
        anchor = page.query_selector('a[href^="sms:"], a[href^="sms://"]')
        if anchor:
            href = anchor.get_attribute('href')
            if href and 'body=' in href:
                return href
        # Intro screen loops are common when the risk score is middling:
        # re-press Continue natively, a bounded number of times.
        if page.locator('button:has-text("Continue"), '
                        'div[role="button"]:has-text("Continue")').count() > 0 \
                and stale_intro_presses < 4:
            press_continue(page)
            stale_intro_presses += 1
            page.wait_for_timeout(2_500)
            continue
        if sweep % 2 == 0:
            for text in send_variants:
                if text in tried_send:
                    continue
                for sel in (f'button:has-text("{text}")',
                            f'div[role="button"]:has-text("{text}")',
                            f'span:has-text("{text}")'):
                    loc = page.locator(sel)
                    if loc.count() > 0:
                        try:
                            loc.first.click()
                            tried_send.add(text)
                            page.wait_for_timeout(1_200)
                            break
                        except Exception:
                            pass
        if sweep in (6, 18):
            diagnose(page, sweep)
        page.wait_for_timeout(1_500)
    return None


def press_continue(page):
    """Native DOM click first (plays nicest with Google's own listeners),
    then trusted Playwright click, then keyboard. Returns what worked."""
    handles = page.evaluate("""
      () => [...document.querySelectorAll('button,[role=button]')]
        .filter(el => /^continue$/i.test(el.innerText.trim()))
    """)
    for handle in handles:
        try:
            page.evaluate('el => el.click()', handle)
            return 'dom'
        except Exception:
            pass
    for sel in ('button:has-text("Continue")',
                'div[role="button"]:has-text("Continue")'):
        loc = page.locator(sel)
        if loc.count() > 0:
            try:
                loc.first.scroll_into_view_if_needed()
                loc.first.click()
                return 'playwright'
            except Exception:
                continue
    page.keyboard.press('Enter')
    return 'keyboard'


def diagnose(page, sweep):
    try:
        page.screenshot(path=f'/tmp/opencode/qrfree-sweep{sweep}.png',
                        full_page=True)
        buttons = page.evaluate(
            "() => [...document.querySelectorAll('button,[role=button],a')]"
            ".map(b => b.innerText.trim()).filter(t => t && t.length < 40)")
        log(f'sweep {sweep}: buttons={buttons[:10]}, stage={page.url[-46:]}')
        tel_inputs = page.locator('input[type=tel]').count()
        if tel_inputs > 0:
            log('phone-entry variant detected (receive-side flow; '
                'main.py + 5sim covers that branch)')
    except Exception:
        pass


def parse_sms_link(href):
    """sms:+1800555?body=HELLO → ('+1800555', 'HELLO')."""
    raw = unquote(href.replace('sms://', 'sms:')).replace('sms:', '', 1)
    if '?' in raw:
        number, qs = raw.split('?', 1)
        body = parse_qs(qs).get('body', [''])[0]
    else:
        number, body = raw.split('/', 1)[0], ''
    return number.strip(), body


def reserve_inbox():
    """Claim a temp-mail.io mailbox BEFORE anything references it (an
    unclaimed address 404s on retrieval — lessons of 2026-12-02). Returns
    (address, poll_fn) where poll_fn() yields the newest 4-8 digit code."""
    import random, string, urllib.request
    tm = 'https://api.internal.temp-mail.io'
    def rq(path, method='GET', data=None):
        hdr = {'accept': 'application/json', 'user-agent': 'deepai-gateway-swarm'}
        body = None
        if data is not None:
            body = json.dumps(data).encode()
            hdr['content-type'] = 'application/json'
        r = urllib.request.Request(tm + path, data=body, method=method, headers=hdr)
        return json.loads(urllib.request.urlopen(r, timeout=20).read())
    try:
        domains = rq('/api/v3/domains')['domains']
        order = ['ripelane.com'] + [d['name'] for d in domains if d['name'] != 'ripelane.com']
    except Exception:
        order = ['ripelane.com']
    last_err = None
    for dom in order:
        name = 'org' + ''.join(random.choices(string.ascii_lowercase + string.digits, k=10))
        try:
            box = rq('/api/v3/email/new', 'POST', {'name': name, 'domain': dom})
            address = box.get('email') or f'{name}@{dom}'
        except Exception as exc:
            last_err = exc
            continue
        def poll(address=address):
            try:
                msgs = rq(f'/api/v3/email/{address}/messages')
            except Exception:
                return None
            if not msgs:
                return None
            body = msgs[0].get('body_text') or msgs[0].get('body_html') or ''
            m = re.search(r'\b(\d{4,6})\b', body)
            return m.group(1) if m else None
        return address, poll
    raise SystemExit(f'no temp-mail domain could be reserved: {last_err}')


def drive_existing_email_path(page, profile, email, poll, settle_ms=6500):
    """Fully-automated Google account via 'Use your existing email':
    signup → existing-email → inbox code → password. Returns True on
    reaching a completion/welcome state, False otherwise (page inspected
    via page.url by the caller)."""
    page.goto(SIGNUP_URL, timeout=45_000)
    page.wait_for_selector('#firstName', timeout=20_000)
    page.fill('#firstName', profile['first'])
    page.fill('#lastName', profile['last'])
    click_action(page, 'Next')
    page.wait_for_selector('#day', timeout=20_000)
    page.fill('#day', profile['day'])
    page.fill('#year', profile['year'])
    combos = page.locator('div[role="combobox"]')
    combos.nth(0).click(); page.wait_for_timeout(700)
    page.locator('ul[role="listbox"] [role="option"]:visible',
                 has_text=profile['month']).first.click()
    page.wait_for_timeout(350)
    combos.nth(1).click(); page.wait_for_timeout(700)
    page.locator('ul[role="listbox"] [role="option"]:visible',
                 has_text=profile['gender']).first.click()
    page.wait_for_timeout(350)
    click_action(page, 'Next')
    page.wait_for_timeout(settle_ms)
    page.get_by_text('Use your existing email').first.click()
    page.wait_for_timeout(1_800)
    page.locator('input[type="email"]').first.fill(email)
    page.wait_for_timeout(600)
    click_action(page, 'Next')
    page.wait_for_timeout(settle_ms)
    code = None
    for _ in range(16):
        time.sleep(5)
        code = poll()
        if code:
            break
    if not code:
        log('mail-code never arrived at the controlled inbox')
        return False
    log(f'verification code received: {code}')
    page.locator('input').first.fill(code)
    page.wait_for_timeout(500)
    click_action(page, 'Next')
    page.wait_for_timeout(settle_ms + 1_500)
    if page.locator('input[type="password"]').count() == 0:
        return False
    page.locator('input[type="password"] >> nth=0').fill(profile['password'])
    words = page.locator('input[type="password"]')
    if words.count() > 1:
        words.nth(1).fill(profile['password'])
    click_action(page, 'Next')
    page.wait_for_timeout(settle_ms + 2_000)
    ok, _ = await_completion(page)
    return ok


def await_completion(page, timeout_s=180):
    """Poll for the account actually finishing once the SMS is away."""
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            url = page.url
            if 'crossflowverification' not in url:
                return True, url
            body = page.inner_text('body')[:500].lower()
            if any(sig in body for sig in ('welcome', 'account created', 'signing in')):
                return True, url
        except Exception:
            pass
        page.wait_for_timeout(3_000)
    return False, page.url


def harvest_assigned_email(page, timeout_s=45):
    """After creation, read the new account's address from Google itself.

    The completion screen rarely spells the address out; myaccount.google.com
    does, in the same trusted context. Worth one hop: ledger rows with real
    addresses import without manual follow-up.
    """
    deadline = time.time() + timeout_s
    target = 'https://myaccount.google.com/personal-info'
    try:
        page.goto(target, timeout=25_000)
    except Exception:
        return None
    while time.time() < deadline:
        try:
            match = page.evaluate(
                "() => (document.body.innerText.match(/[a-z0-9._%+-]+@gmail\\.com/i) || [null])[0]")
            if match:
                return match.lower()
        except Exception:
            pass
        page.wait_for_timeout(2_500)
    return None


STATE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'trust-pool')


def save_trust(context, persona):
    """Persist Google's device-trust cookies + the exact persona that earned
    them. Seeding later runs with both is how the 'connection' with Google
    carries over: walls are offered less to contexts that already passed."""
    os.makedirs(STATE_DIR, exist_ok=True)
    stamp = time.strftime('%Y%m%d-%H%M%S')
    state_path = os.path.join(STATE_DIR, f'state-{stamp}.json')
    persona_path = os.path.join(STATE_DIR, f'persona-{stamp}.json')
    try:
        context.storage_state(path=state_path)
        with open(persona_path, 'w', encoding='utf-8') as fh:
            json.dump(persona, fh, indent=2)
        log(f'trust saved → {state_path}')
        return state_path
    except Exception as exc:
        log(f'trust save failed: {exc}')
        return None


def load_trust():
    """Most recent trusted state + persona, or (None, None)."""
    if not os.path.isdir(STATE_DIR):
        return None, None
    states = sorted(f for f in os.listdir(STATE_DIR) if f.startswith('state-'))
    if not states:
        return None, None
    newest = states[-1]
    state_path = os.path.join(STATE_DIR, newest)
    persona_path = os.path.join(STATE_DIR, newest.replace('state-', 'persona-'))
    persona = None
    if os.path.exists(persona_path):
        try:
            with open(persona_path, encoding='utf-8') as fh:
                persona = json.load(fh)
        except Exception:
            persona = None
    return state_path, persona


# ─────────────────────────────────── runner ─────────────────────────────────

def human_profile(rng):
    months = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
              'August', 'September', 'October', 'November', 'December']
    genders = ['Female', 'Male']
    syll_a = ['Mar', 'Dan', 'Kel', 'Opa', 'Nia', 'Tom', 'Lia', 'Sam']
    syll_b = ['ina', 'iel', 'vin', 'ra', 'h', 'ya', 'mon', 'well']
    first = rng.choice(syll_a) + rng.choice(['', 'n', 'tt']) + rng.choice(['', 'a'])
    last = rng.choice(syll_b) + rng.choice(['son', 'well', 'ton', 'ford', 'ley'])
    return {
        'first': first.capitalize(),
        'last': last.capitalize(),
        'month': rng.choice(months),
        'day': str(rng.randint(1, 28)),
        'year': str(rng.randint(1985, 2003)),
        'gender': rng.choice(genders),
    }


def supervise_wall(page, bridge, deadline_min=30):
    """Human-in-the-loop wall crossing.

    Automation has done everything up to Google's device check. Risk engines
    often hide the 'Send SMS' path from fresh automated contexts while showing
    it gladly to a human present at the wheel — so park here, watch the page
    with the operator, and grab the sms: intent the moment it appears.
    Outbound device-check texts prove humanness only; they do not bind the
    sender's number to the new account, so one phone can verify many accounts.
    """
    log('')
    log('══════ SUPERVISED WALL ══════')
    log('  A browser window is open at Google\'s device check.')
    log('  1. If an intro is showing, click Continue.')
    log('  2. Prefer any "Send SMS"-style option if offered.')
    log('  3. If an sms: link/intent appears, this tool grabs it automatically')
    log('     and (depending on --bridge) sends the passphrase for you.')
    log('  4. Or complete anything Google shows by hand — completion is')
    log('     detected automatically either way.')
    log(f'  Supervision window: {deadline_min} minutes.')
    log('═════════════════════════════')

    deadline = time.time() + deadline_min * 60
    captured = None
    while time.time() < deadline:
        anchor = page.query_selector('a[href^="sms:"], a[href^="sms://"]')
        if anchor:
            href = anchor.get_attribute('href')
            if href and 'body=' in href and captured is None:
                captured = href
                number, body = parse_sms_link(href)
                log(f'sms intent captured: text="{body[:44]}…" → {number}')
                sent, detail = bridge_send(bridge, number, body)
                log(f'radio {"sent" if sent else "FAILED"}: '
                    f'{number} ← "{body[:40]}"' if sent else f'radio FAILED: {detail}')
        try:
            url = page.url
            body_lower = page.inner_text('body')[:600].lower()
            if 'crossflowverification' not in url or \
                    any(sig in body_lower for sig in
                        ('welcome', 'account created', 'signing in')):
                log('completion detected — account finished.')
                return True, captured
        except Exception:
            pass
        page.wait_for_timeout(2_000)
    return False, captured


def run_one(page, bridge, notes, supervised=False):
    import random
    profile = human_profile(random)
    profile['password'] = ('Gw-' + ''.join(random.choices(
        'abcdefghkmnpqrstuvwxyz23456789', k=12)) + '!7')
    email_hint = None

    try:
        wall = drive_to_wall(page, profile)
        log(f'wall reached: {wall[:80]}')
        if 'crossflowverification' not in wall:
            log('different verification variant — capturing state for review')
        href = extract_sms_intent(page)
        if supervised and href is None:
            ok, href = supervise_wall(page, bridge)
            if href:
                number, body = parse_sms_link(href)
                sent, detail = bridge_send(bridge, number, body)
                if not sent:
                    return {'email': None, 'password': profile['password'],
                            'success': False,
                            'notes': f'radio failed: {detail}'}
            if ok:
                save_trust(page.context, profile)
                email = harvest_assigned_email(page)
                log(f'assigned address: {email or "unreadable"}')
            return {
                'email': email,
                'password': profile['password'],
                'full_name': f"{profile['first']} {profile['last']}",
                'success': ok,
                'phone_used': parse_sms_link(href)[0] if href else None,
                'errors': [] if ok else ['completion not observed'],
                'notes': f"supervised:{bridge} {notes}".strip(),
                'timestamp': time.strftime('%Y-%m-%d %H:%M:%S'),
            }
        if href is None:
            log('no sms: intent surfaced (risk-limited run?) — '
                'try --supervised for the human-assisted crossing')
            return {'email': None, 'password': profile['password'],
                    'success': False, 'notes': 'no sms intent at wall'}
        number, body = parse_sms_link(href)
        log(f'intent captured: text="{body[:48]}…" → {number}')
        sent, detail = bridge_send(bridge, number, body)
        if not sent:
            return {'email': None, 'password': profile['password'],
                    'success': False, 'notes': f'radio failed: {detail}'}
        ok, final_url = await_completion(page)
        row = {
            'email': None,
            'password': profile['password'],
            'full_name': f"{profile['first']} {profile['last']}",
            'success': ok,
            'phone_used': number,
            'errors': [] if ok else ['completion not observed'],
            'notes': f"qr-free:{bridge} {notes}".strip(),
            'timestamp': time.strftime('%Y-%m-%d %H:%M:%S'),
        }
        log('account completed!' if ok else f'no completion signal; final {final_url[:70]}')
        return row
    except Exception as exc:
        return {'email': None, 'password': profile.get('password'),
                'success': False, 'errors': [str(exc)[:200]],
                'notes': f'exception; stage unknown'}


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--count', '-n', type=int, default=1)
    ap.add_argument('--bridge', default='mock',
                    choices=['mock', 'manual', 'textbee', 'sgate', 'twilio'])
    ap.add_argument('--supervised', action='store_true',
                    help='at the device-check wall, wait for a human to '
                         'steer (Continue / Send SMS) while the tool '
                         'captures the sms: intent and completion')
    ap.add_argument('--reuse-state', action='store_true',
                    help='pool device-trust cookies: after the first success, '
                         'later runs inherit the trusted context (fewer walls)')
    ap.add_argument('--headed', action='store_true',
                    help='watch the browser instead of headless')
    ap.add_argument('--out', default='results-organic.jsonl')
    ap.add_argument('--gap', type=float, default=20.0,
                    help='seconds between accounts (gentler on risk engines)')
    args = ap.parse_args()

    if not os.path.isdir(GAA_HOME):
        raise SystemExit(f'gmail-account-automation not found at {GAA_HOME} '
                         '(clone it or set GAA_HOME)')

    from playwright.sync_api import sync_playwright
    from src.fingerprint import (pick_ua, random_screen, random_timezone,
                                 build_inject_script)  # noqa: E402

    out_path = os.path.join(os.getcwd(), args.out)
    completed = 0
    trust_state, trusted_persona = (load_trust() if args.reuse_state else (None, None))
    if trust_state:
        log(f'seeding from trust pool: {os.path.basename(trust_state)}')
    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=not args.headed,
            args=['--disable-blink-features=AutomationControlled'])
        for index in range(1, args.count + 1):
            log(f'── identity {index}/{args.count} ──')
            context_kwargs = {}
            if trust_state and os.path.exists(trust_state):
                context_kwargs['storage_state'] = trust_state
            if trusted_persona and trusted_persona.get('ua'):
                context_kwargs['user_agent'] = trusted_persona['ua']
                context_kwargs['viewport'] = trusted_persona.get('viewport') or random_screen()
                context_kwargs['timezone_id'] = trusted_persona.get('timezone') or random_timezone()
            else:
                context_kwargs.update(user_agent=pick_ua(True),
                                      viewport=random_screen(),
                                      timezone_id=random_timezone())
            context_kwargs['locale'] = 'en-US'
            ctx = browser.new_context(**context_kwargs)
            if trust_state and trusted_persona and trusted_persona.get('inject'):
                ctx.add_init_script(trusted_persona['inject'])
            else:
                ctx.add_init_script(build_inject_script(True))
            page = ctx.new_page()
            try:
                row = run_one(page, args.bridge, notes='',
                              supervised=args.supervised)
                if row.get('success') and not trust_state:
                    # First trust document of the pool — reuse the exact
                    # persona that earned it on subsequent identities.
                    trust_state = save_trust(ctx, {
                        'ua': context_kwargs.get('user_agent'),
                        'viewport': context_kwargs.get('viewport'),
                        'timezone': context_kwargs.get('timezone_id'),
                    })
                    if trust_state:
                        trusted_persona = {
                            'ua': context_kwargs.get('user_agent'),
                            'viewport': context_kwargs.get('viewport'),
                            'timezone': context_kwargs.get('timezone_id'),
                        }
            finally:
                ctx.close()
            row.setdefault('success', False)
            with open(out_path, 'a', encoding='utf-8') as fh:
                fh.write(json.dumps(row) + '\n')
            completed += 1 if row.get('success') else 0
            if index < args.count:
                time.sleep(args.gap)
        browser.close()
    log(f'done: {completed}/{args.count} verified; rows → {out_path}')
    log('feed the file to the Swarm tab → Identity ledger → Import '
        '(JSONL accepted verbatim). Address columns fill from your inbox '
        'review or a follow-up sign-in.')


if __name__ == '__main__':
    main()
