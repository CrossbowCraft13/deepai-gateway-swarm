import { escapeHtml } from './escape.js';

/**
 * Connection helper for factory-made swarm accounts.
 *
 * DeepAI attaches a Google/Apple identity through Django allauth's
 * process=connect endpoint, but only for the *currently signed-in* DeepAI
 * account. This page performs that sign-in itself (the stored credentials are
 * injected into a hidden form post toward the same endpoint the login dialog
 * uses) and then hands the user to the identity chooser. Designed to run
 * inside the isolated swarm-auth window, where the operator's personal
 * DeepAI session cannot interfere.
 */
export function renderConnectPage({ account, identity = null, gatewayOrigin = '' }) {
  const hasCredentials = Boolean(account.email && account.password);
  const connectTargets = [
    { label: 'Google', url: 'https://api.deepai.org/accounts/google/login/?process=connect&next=%2Fdashboard%2Fprofile' },
    { label: 'Apple', url: 'https://api.deepai.org/accounts/apple/login/?process=connect&next=%2Fdashboard%2Fprofile' },
  ];
  const hiddenFields = hasCredentials
    ? `          <input type="hidden" name="username" value="${escapeHtml(account.email)}">
          <input type="hidden" name="password" value="${escapeHtml(account.password)}">`
    : '';
  const identityBlock = identity
    ? `
  <div class="step identity">
    <h2><span class="num">&#9741;</span>Assigned identity for this account</h2>
    <p>The ledger already picked a Google identity for this account. In the chooser in
       step&nbsp;3, pick <strong>this</strong> one (&ldquo;Use another account&rdquo; if an old one is
       preselected) and sign in with these credentials:</p>
    <div class="creds">${escapeHtml(identity.email)}<br>&bull;&bull;&bull;&bull;&bull;&bull;&bull;&bull;
      <details><summary>Show identity password</summary>${escapeHtml(identity.password ?? 'not recorded')}</details>
    </div>
  </div>`
    : '';
  const autoScript = hasCredentials
    ? ''
    : '      void autoBtn;';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Link an identity · DeepAI Gateway</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { font-family: Inter, system-ui, sans-serif; margin: 0; padding: 28px 22px 40px;
         background: #f7f8fa; color: #1d2129; line-height: 1.5; }
  @media (prefers-color-scheme: dark) { body { background: #17182b; color: #eceef4; } }
  .sheet { max-width: 460px; margin: 0 auto; }
  h1 { font-size: 19px; margin: 0 0 6px; }
  .who { font-size: 13px; opacity: .75; margin-bottom: 18px; overflow-wrap: anywhere; }
  .step { background: rgba(128,128,128,.07); border: 1px solid rgba(128,128,128,.18);
          border-radius: 12px; padding: 14px 16px; margin-bottom: 12px; }
  .step h2 { font-size: 14px; margin: 0 0 8px; }
  .step p { font-size: 13px; margin: 0 0 8px; opacity: .85; }
  .num { display: inline-block; width: 20px; height: 20px; border-radius: 50%;
         background: #7000ff; color: #fff; text-align: center; line-height: 20px;
         font-size: 12px; font-weight: 600; margin-right: 6px; }
  button, a.btn { display: inline-block; border: 0; border-radius: 10px; cursor: pointer;
    font: inherit; font-size: 14px; font-weight: 600; padding: 10px 16px; text-decoration: none; }
  .primary { background: #7000ff; color: #fff; }
  .ghost { background: rgba(128,128,128,.14); color: inherit; }
  .row { display: flex; gap: 10px; flex-wrap: wrap; }
  .creds { font-family: ui-monospace, monospace; font-size: 12.5px; background: rgba(128,128,128,.12);
           border-radius: 8px; padding: 10px 12px; overflow-wrap: anywhere; margin: 8px 0 0; }
  .credbtn { background: rgba(112,0,255,.14); color: #7000ff; font-size: 12px; padding: 5px 10px; }
  details { margin-top: 8px; font-size: 12.5px; }
  summary { cursor: pointer; opacity: .8; }
  iframe { display: block; width: 100%; height: 120px; border: 1px dashed rgba(128,128,128,.4);
           border-radius: 8px; margin-top: 10px; background: transparent; }
  .hint { font-size: 12px; opacity: .6; margin-top: 14px; }
  .identity { border-color: rgba(112,0,255,.35); }
</style>
</head>
<body>
<div class="sheet">
  <h1>Link a Google or Apple identity</h1>
  <div class="who">${escapeHtml(account.label || account.email || 'Swarm account')}</div>

  <div class="step">
    <h2><span class="num">1</span>Have the right identity ready</h2>
    <p>This account needs <strong>its own</strong> Google (or Apple) identity — one identity
       can power only one DeepAI account, and yours is reserved for your personal account.
       Need a fresh one? Create it at
       <a href="https://accounts.google.com/signup" target="_blank" rel="noreferrer noopener">accounts.google.com/signup</a>.</p>
    <div class="row">
      <a class="btn ghost" href="https://accounts.google.com/" target="_blank" rel="noreferrer noopener">Open Google sign-in</a>
      <a class="btn ghost" href="https://appleid.apple.com/" target="_blank" rel="noreferrer noopener">Open Apple sign-in</a>
    </div>
  </div>

  <div class="step">
    <h2><span class="num">2</span>Sign this DeepAI account in</h2>
    <p>${hasCredentials
      ? 'One click — the stored credentials below are submitted for you.'
      : 'This account has no stored password; open the login and use the credentials below.'}</p>
    <div class="creds">${escapeHtml(account.email ?? '')}<br>••••••••
      <details><summary>Show password</summary>${escapeHtml(account.password ?? '')}</details>
    </div>
    <div class="row" style="margin-top:10px">
      <button class="btn primary" id="autologin"${hasCredentials ? '' : ' disabled'}>Sign in automatically</button>
      <a class="btn ghost" href="https://deepai.org/" target="_blank" rel="noreferrer noopener">Manual login</a>
    </div>
    <iframe id="frame" title="DeepAI sign-in result" sandbox="allow-forms allow-scripts allow-same-origin"></iframe>
  </div>

${identityBlock}
  <div class="step">
    <h2><span class="num">3</span>Attach the identity</h2>
    <p>Pick the identity from step&nbsp;1 in the chooser (“Use another account” if an old one
       is preselected). Approving closes the loop — the account wakes up in the pool on its own.</p>
    <div class="row">
      ${connectTargets.map((target) => `<a class="btn primary" target="_blank" rel="noreferrer noopener"
         href="${target.url}">Connect ${target.label}</a>`).join('\n      ')}
    </div>
  </div>

  <p class="hint">Leave this window open until step&nbsp;3 finishes, then return to the Swarm tab
     and press “Check now”. Trouble? Press “Check now” anyway later — the gateway re-checks
     accounts by itself, too.</p>
</div>

<form id="loginform" method="POST" action="https://api.deepai.org/daily-time-sync/login/"
      target="frame" style="display:none">
${hiddenFields}
</form>
<script>
  var autoBtn = document.getElementById('autologin');
  var form = document.getElementById('loginform');
  var frame = document.getElementById('frame');
${autoScript}
  autoBtn.addEventListener('click', function () {
    autoBtn.disabled = true;
    autoBtn.textContent = 'Submitting…';
    try { form.submit(); } catch (error) { autoBtn.textContent = 'Form blocked — use Manual login'; return; }
    frame.style.display = 'block';
    setTimeout(function () { autoBtn.textContent = 'Submitted ✓ (frame shows the reply)'; }, 1200);
  });
  window.addEventListener('load', function () {
    try { frame.contentDocument && (frame.style.background = 'transparent'); } catch (error) { /* opaque */ }
  });
</script>
</body>
</html>`;
}
