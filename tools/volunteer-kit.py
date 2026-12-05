#!/usr/bin/env python3
"""
volunteer-kit.py — one-command identity donation for swarm volunteers.

Usage (from the volunteer page):
    python volunteer-kit.py --gateway http://192.168.1.20:19300

What it does:
  1. clones/refreshes gmail-account-automation into ~/.swarm-volunteer/
  2. prepares a venv with playwright (first run only)
  3. claims a temp-mail.io inbox, runs the signup up to Send SMS
  4. OPENS THE BROWSER HEADED and waits for your two taps
     (blue Send SMS → your messaging app's prefilled send)
  5. prints a JSON row; you paste it back on the volunteer page

Nothing is paid; one outgoing SMS from your own plan.
"""
import argparse, json, os, subprocess, sys, time, random, re, string, urllib.request, venv

HOME_KIT = os.path.expanduser('~/.swarm-volunteer')
GAA = os.path.join(HOME_KIT, 'gmail-account-automation')
VENV = os.path.join(HOME_KIT, 'venv')
TM = 'https://api.internal.temp-mail.io'


def log(m):
    print(f'[volunteer] {m}', flush=True)


def sh(cmd, **kw):
    subprocess.run(cmd, check=True, shell=isinstance(cmd, str), **kw)


def ensure_kit():
    os.makedirs(HOME_KIT, exist_ok=True)
    if not os.path.isdir(GAA):
        log('cloning automation framework…')
        sh(['git', 'clone', '-q', '--depth', '1',
            'https://github.com/jocasta-debug/gmail-account-automation', GAA])
    pip = os.path.join(VENV, 'bin', 'pip')
    py = os.path.join(VENV, 'bin', 'python')
    if not os.path.exists(py):
        log('building virtualenv (first run)…')
        venv.create(VENV, with_pip=True)
        sh([pip, 'install', '-q', '--upgrade', 'pip'])
    # ensure deps quietly
    sh([pip, 'install', '-q', 'playwright', 'requests'], stdout=subprocess.DEVNULL,
       stderr=subprocess.DEVNULL)
    chk = subprocess.run([py, '-c', 'from playwright.sync_api import sync_playwright'],
                         capture_output=True)
    if chk.returncode != 0:
        log('installing Chromium for Playwright (first run, ~130MB)…')
        sh([os.path.join(VENV, 'bin', 'playwright'), 'install', 'chromium'])
    return py


def tm(path, method='GET', data=None):
    hdr = {'accept': 'application/json', 'user-agent': 'swarm-volunteer'}
    body = None
    if data is not None:
        body = json.dumps(data).encode()
        hdr['content-type'] = 'application/json'
    r = urllib.request.Request(TM + path, data=body, method=method, headers=hdr)
    return json.loads(urllib.request.urlopen(r, timeout=20).read())


def claim_inbox():
    domains = tm('/api/v3/domains')['domains']
    order = ['ripelane.com'] + [d['name'] for d in domains if d['name'] != 'ripelane.com']
    for dom in order:
        name = 'vol' + ''.join(random.choices(string.ascii_lowercase + string.digits, k=9))
        try:
            box = tm('/api/v3/email/new', 'POST', {'name': name, 'domain': dom})
            return box.get('email') or f'{name}@{dom}'
        except Exception as exc:
            log(f'inbox try {dom}: {exc}')
    raise SystemExit('could not reserve an inbox; try later')


def poll_code(addr, minutes=4):
    deadline = time.time() + minutes * 60
    while time.time() < deadline:
        try:
            msgs = tm(f'/api/v3/email/{addr}/messages')
        except Exception:
            msgs = []
        if msgs:
            body = msgs[0].get('body_text') or msgs[0].get('body_html') or ''
            m = re.search(r'\b(\d{4,6})\b', body)
            if m:
                return m.group(1)
        time.sleep(5)
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--gateway', required=True, help='e.g. http://192.168.1.20:19300')
    ap.add_argument('--headed', action='store_true', default=True)
    args = ap.parse_args()

    py = ensure_kit()
    sys.path.insert(0, GAA)

    from playwright.sync_api import sync_playwright
    from src.fingerprint import pick_ua, random_screen, random_timezone, build_inject_script

    email = claim_inbox()
    log(f'inbox: {email}')
    firsts, lasts = ['Robin', 'Casey', 'Dana', 'Luca'], ['Marsh', 'Vale', 'Stone', 'Reeve']
    first, last = random.choice(firsts), random.choice(lasts)
    password = 'Kite-' + ''.join(random.choices('abcdefghkmnpqrstuvwxyz3456789', k=9)) + '!5'
    month = random.choice(['February', 'May', 'August', 'November'])

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=False,
                                    args=['--disable-blink-features=AutomationControlled'])
        ctx = browser.new_context(user_agent=pick_ua(False), viewport=random_screen(),
                                  timezone_id=random_timezone(), locale='en-US')
        ctx.add_init_script(build_inject_script(False))
        page = ctx.new_page()
        page.goto('https://accounts.google.com/signup/v2/createaccount'
                  '?flowName=GlifWebSignIn&flowEntry=SignUp', timeout=45_000)
        page.wait_for_selector('#firstName', timeout=20_000)
        page.fill('#firstName', first)
        page.fill('#lastName', last)
        page.locator('button:has-text("Next"), div[role="button"]:has-text("Next")').first.click()
        page.wait_for_selector('#day', timeout=20_000)
        page.fill('#day', str(random.randint(3, 27)))
        page.fill('#year', str(random.randint(1985, 2002)))
        combos = page.locator('div[role="combobox"]')
        combos.nth(0).click(); page.wait_for_timeout(700)
        page.locator('ul[role="listbox"] [role="option"]:visible', has_text=month).first.click()
        page.wait_for_timeout(350)
        combos.nth(1).click(); page.wait_for_timeout(700)
        page.locator('ul[role="listbox"] [role="option"]:visible',
                     has_text=random.choice(['Female', 'Male'])).first.click()
        page.wait_for_timeout(350)
        page.locator('button:has-text("Next"), div[role="button"]:has-text("Next")').first.click()
        page.wait_for_timeout(4_800)
        page.get_by_text('Use your existing email').first.click()
        page.wait_for_timeout(1_700)
        page.locator('input[type="email"]').first.fill(email)
        page.locator('button:has-text("Next"), div[role="button"]:has-text("Next")').first.click()
        page.wait_for_timeout(6_500)
        log('waiting for the e-mail code…')
        code = poll_code(email)
        if not code:
            log('no code arrived — run me again later')
            browser.close(); sys.exit(2)
        log(f'code {code} received; submitting')
        page.locator('input').first.fill(code)
        page.locator('button:has-text("Next"), div[role="button"]:has-text("Next")').first.click()
        page.wait_for_timeout(7_500)
        if page.locator('input[type="password"]').count() == 0:
            log('unexpected page — screenshot saved'); page.screenshot(path='volunteer-state.png')
            browser.close(); sys.exit(3)
        page.locator('input[type="password"] >> nth=0').fill(password)
        pc = page.locator('input[type="password"]')
        if pc.count() > 1:
            pc.nth(1).fill(password)
        page.locator('button:has-text("Next"), div[role="button"]:has-text("Next")').first.click()
        page.wait_for_timeout(8_000)

        if 'could not create' in page.inner_text('body').lower():
            log('IP quota for today is used up on YOUR network — thank you anyway, try tomorrow.')
            browser.close(); sys.exit(4)

        # The device check / Send SMS moment: HAND IT TO THE HUMAN.
        log('')
        log('════════════ YOUR TWO TAPS ════════════')
        log(' 1. In the browser: press the blue "Send SMS" (or Continue).')
        log(' 2. Your phone messaging app opens prefilled — press send.')
        log('Watching automatically; this window updates when done…')
        log('════════════════════════════════════════')
        sms = None
        deadline = time.time() + 420
        while time.time() < deadline and not sms:
            for pg in ([page] + [pg for pg in browser.contexts[0].pages if pg is not page]):
                try:
                    html = pg.evaluate('() => document.documentElement.outerHTML')
                    m = re.search(r'sms:(?://)?[+0-9()\-]{6,18}\?body=[^\s"\'<>]+', html)
                    if m:
                        sms = m.group(0); break
                except Exception:
                    pass
            if page.inner_text('body')[:400].lower().find('welcome') > -1:
                break
            time.sleep(2)
        row = {
            'email': None, 'password': password,
            'full_name': f'{first} {last}', 'success': bool(sms or 'welcome' in
                                                            page.inner_text('body')[:400].lower()),
            'phone_used': None, 'errors': [],
            'notes': 'volunteer donation', 'timestamp': time.strftime('%Y-%m-%d %H:%M:%S'),
        }
        log('RESULT JSON — paste this on the volunteer page:')
        print(json.dumps(row), flush=True)
        time.sleep(20)
        browser.close()


if __name__ == '__main__':
    main()
