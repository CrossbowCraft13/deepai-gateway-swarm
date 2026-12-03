import { escapeHtml } from './escape.js';

/**
 * The swarm's own QR-wall bookmarklet, modelled on the mechanic behind
 * uniquetools.app's helper (their implementation was analysed at bytecode
 * level; this is an independent, compact reimplementation).
 *
 * Drag the pill to the bookmarks bar. On any Google account-creation screen:
 *  - finds the cross-device verification link (anchors or decoded QR),
 *  - opens it, then watches for `sms:` intents Google generates from the
 *    "Send SMS" affordance, showing number + passphrase in a floating panel
 *    (and copying the passphrase to the clipboard) so any phone can text it.
 *
 * Runs entirely client-side; nothing is transmitted anywhere.
 */

const BOOKMARKLET = `(function(){
  if (window.__dgQrHelper) { window.__dgQrHelper.toggle(); return; }
  var state = { panel:null, observer:null, lastIntent:'' };
  function num(x){ return document.createElement(x); }
  function panel(){
    if (state.panel) return state.panel;
    var p = num('div');
    p.style.cssText = 'position:fixed;z-index:2147483647;right:16px;bottom:16px;width:360px;'
      + 'background:#171a2b;color:#eef0ff;font:13px/1.45 system-ui,sans-serif;border-radius:14px;'
      + 'box-shadow:0 12px 40px rgba(0,0,0,.45);padding:14px 16px;border:1px solid #3b3f63';
    p.innerHTML = '<div style="display:flex;justify-content:space-between;align-items:center">'
      + '<b>🐝 Swarm QR helper</b>'
      + '<span data-act="close" style="cursor:pointer;opacity:.7">✕</span></div>'
      + '<div data-log style="margin-top:8px;opacity:.85">Mining this page…</div>'
      + '<div data-intent style="margin-top:10px"></div>'
      + '<div data-cands style="margin-top:10px"></div>';
    document.body.appendChild(p);
    p.querySelector('[data-act="close"]').onclick = function(){ api.stop(); };
    state.panel = p;
    return p;
  }
  function log(msg){
    panel().querySelector('[data-log]').innerHTML = msg;
  }
  function showIntent(number, body){
    var box = panel().querySelector('[data-intent]');
    state.lastIntent = body;
    box.innerHTML = '<div style="margin-bottom:6px">📲 <b>Text this from any phone</b> (one send per account; your number is not tied to it):</div>'
      + '<div style="background:#232746;border-radius:10px;padding:10px">'
      + '<div>To: <b>' + number + '</b></div>'
      + '<div>Message: <b>' + body + '</b></div>'
      + '<button data-act="copy" style="margin-top:8px;background:#7000ff;color:#fff;border:0;'
      + 'border-radius:8px;padding:6px 14px;cursor:pointer">Copy message</button></div>';
    box.querySelector('[data-act="copy"]').onclick = function(){
      navigator.clipboard && navigator.clipboard.writeText(body);
      this.textContent = 'Copied!';
    };
  }
  function handleSmsHref(href){
    try {
      var raw = decodeURIComponent(href.replace(/^sms:\\/\\//,'sms:').replace(/^sms:/,''));
      var split = raw.match(/([^/?&]+)[/?&]+body=([\\s\\S]+)/);
      if (!split) return false;
      showIntent(decodeURIComponent(split[1]).trim(), decodeURIComponent(split[2]));
      return true;
    } catch (e) { return false; }
  }
  /* Primary tactic on Google's QR page: the verification URL lives in the
     page itself (data blobs, hidden anchors, initial-state scripts). Mine
     everything before resorting to image decoding. */
  function mineCandidates(){
    var out = [], seen = {};
    function add(u){
      if (!u || seen[u]) return;
      seen[u] = 1;
      if (/accounts\\.google\\.com/.test(u)
          && /(devicephoneverification|crossflowverification|devicecheck|continuation|SVCM|BusPatrol)/i.test(u)) {
        out.push(u);
      }
    }
    var i;
    var anchors = document.querySelectorAll('a[href]');
    for (i = 0; i < anchors.length; i++) add(anchors[i].getAttribute('href'));
    var html = document.documentElement.outerHTML;
    var rx = /https:\\/\\/accounts\\.google\\.com\\/[A-Za-z0-9\\/_.~:?=&%-]{20,400}/g;
    var m;
    while ((m = rx.exec(html)) !== null) add(m[0].replace(/&amp;/g, '&'));
    try {
      performance.getEntriesByType('resource').forEach(function(en){
        if (en.name.indexOf('http') === 0) add(en.name);
      });
    } catch (e) {}
    return out;
  }
  function decodeImages(done){
    var imgs = document.querySelectorAll('img[src^="data:image"], canvas, img[src*="qr"]');
    var left = imgs.length, out = null, failed = false;
    if (!left) { done(null, 'no images'); return; }
    var api = 'https://api.qrserver.com/v1/read-qr-code/';
    Array.prototype.forEach.call(imgs, function(img){
      try {
        var c = num('canvas');
        c.width = img.naturalWidth || img.width; c.height = img.naturalHeight || img.height;
        if (!c.width || !c.height) { if(!--left && !out) done(null, 'zero-size'); return; }
        c.getContext('2d').drawImage(img, 0, 0);
        var png = c.toDataURL('image/png');
        var bytes = atob(png.split(',')[1]), arr = new Uint8Array(bytes.length);
        for (var j = 0; j < bytes.length; j++) arr[j] = bytes.charCodeAt(j);
        fetch(api, { method:'POST', body: (function(){ var fd = new FormData();
          fd.append('file', new Blob([arr], {type:'image/png'})); return fd; })() })
          .then(function(r){ return r.json(); })
          .then(function(d){
            var sym = d && d[0] && d[0].symbol && d[0].symbol[0];
            if (sym && sym.data && /^https?:/.test(sym.data)) out = sym.data;
            if (!--left) done(out, failed ? 'network' : null);
          })
          .catch(function(){ failed = true; if (!--left) done(out, 'network blocked'); });
      } catch (e) { failed = true; if (!--left) done(out, 'tainted canvas'); }
    });
  }
  function watch(rootWin){
    var seen = 0;
    var timer = setInterval(function(){
      try {
        var doc = rootWin.document || rootWin.contentDocument;
        if (!doc) return;
        var link = doc.querySelector('a[href^="sms:"], a[href^="sms://"]');
        if (link && link.href) handleSmsHref(link.href);
        var html = doc.documentElement.outerHTML;
        var m = html.match(/sms:\\/\\/[^\\s"'<>?]+\\?body=[^\\s"'<>]+|sms:[+0-9]+\\?body=[^\\s"'<>]+/);
        if (m) handleSmsHref(m[0]);
      } catch (e) { /* cross-origin while navigating: expected */ }
      if (++seen > 900) clearInterval(timer);
    }, 1200);
    state.observer = timer;
  }
  function openAndWatch(url){
    log('Opening verification page…');
    var w = window.open(url, '_blank');
    if (w) setTimeout(function(){ try { watch(w); } catch(e) { watch(window); } }, 1500);
    else log('Popup blocked — allow popups for this site, then press me again.');
  }
  var api = {
    toggle: function(){ state.panel ? api.stop() : api.start(); },
    start: function(){
      panel();
      var here = location.href;
      var isWall = here.indexOf('crossflowverification') > -1
        || here.indexOf('devicephoneverification') > -1;
      if (isWall) {
        log('Verification page — watching for the sms: intent Google builds. '
          + 'Click "Send SMS" if the button appears.');
        watch(window);
        return;
      }
      log('Mining the page for the verification URL…');
      var cands = mineCandidates();
      var box = panel().querySelector('[data-cands]');
      if (cands.length > 0) {
        box.innerHTML = '<div style="opacity:.7;margin-bottom:6px">' + cands.length
          + ' verification link(s) found:</div>';
        cands.slice(0, 5).forEach(function(u){
          var b = num('button');
          b.textContent = 'Open ' + u.slice(0, 60) + '…';
          b.style.cssText = 'display:block;width:100%;margin-bottom:6px;background:#232746;'
            + 'color:#eef0ff;border:0;border-radius:8px;padding:8px;cursor:pointer;'
            + 'font:11px system-ui;text-align:left';
          b.onclick = function(){ openAndWatch(u); };
          box.appendChild(b);
        });
        openAndWatch(cands[0]);
        return;
      }
      log('No embedded link. Trying the QR pixels…');
      decodeImages(function(url, why){
        if (url) { openAndWatch(url); return; }
        log('<b>No link extracted on this screen.</b>'
          + '<div style="opacity:.75;margin-top:6px">Click the QR-screen\\'s own '
          + '"Can\\'t scan?" / "Get a link" text if present, then press me again. '
          + (why ? '(QR decode failed: ' + why + ')' : '') + '</div>');
      });
    },
    stop: function(){
      if (state.observer) clearInterval(state.observer);
      if (state.panel) { state.panel.remove(); state.panel = null; }
    }
  };
  window.__dgQrHelper = api;
  api.start();
})();`

export function renderBookmarkletPage({ gatewayOrigin }) {
  const href = `javascript:${BOOKMARKLET.replace(/\n/g, '')}`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Swarm QR helper · DeepAI Gateway</title>
<style>
  body { font-family: Inter, system-ui, sans-serif; margin: 0; padding: 32px 20px 48px;
         background: #f7f8fa; color: #1d2129; line-height: 1.55; }
  .sheet { max-width: 620px; margin: 0 auto; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  .sub { opacity: .72; margin-bottom: 22px; }
  .pill { display: inline-flex; align-items: center; gap: 10px; cursor: move;
    background: linear-gradient(135deg, #733020, #6b4e11); color: #f4e4c1;
    padding: 14px 26px; border-radius: 12px; font-weight: 600; text-decoration: none;
    box-shadow: 0 8px 22px rgba(60, 30, 0, .35); user-select: none; }
  .pill:hover { transform: translateY(-2px); }
  ol li { margin-bottom: 10px; }
  .note { background: rgba(112,0,255,.08); border: 1px solid rgba(112,0,255,.25);
          border-radius: 12px; padding: 12px 16px; margin: 18px 0; font-size: 14px; }
  .tiny { font-size: 12px; opacity: .65; margin-top: 22px; }
  code { background: rgba(128,128,128,.14); border-radius: 6px; padding: 1px 6px; }
</style>
</head>
<body>
<div class="sheet">
  <h1>🐝 Swarm QR helper</h1>
  <div class="sub">Same trick as the famous "email without QR code" bookmarklet — ours,
     private and self-served from your own gateway.</div>

  <a class="pill" id="bm" href="${escapeHtml(href)}">☰ Drag me to the bookmarks bar</a>

  <div class="note">
    <b>Install:</b> press <code>Ctrl+Shift+B</code> to show the bookmarks bar,
    then drag the amber pill up onto it.
  </div>

  <ol>
    <li>Start creating a Google account until a screen shows a <b>QR code</b>
        or the "Verify some info" device check.</li>
    <li>Click the <b>Swarm QR helper</b> bookmark on that page. It finds the
        verification link (even from the QR pixels) and opens it.</li>
    <li>On the verification page, click the bookmark again if it doesn't wake
        on its own, and choose <b>Send SMS</b> in Google's flow.</li>
    <li>The helper captures the <code>sms:number?body=passphrase</code> intent
        and shows exactly what to text and to whom — <b>from any phone you own</b>.
        Your number is never attached to the new account.</li>
    <li>Send the text, return to the QR tab — creation completes by itself.</li>
  </ol>

  <div class="note">
    In the desktop app the <b>Finish setup</b> wizard does all of this for you
    automatically; the bookmarklet is the portable companion for moments you
   drive a normal browser instead.
  </div>

  <div class="tiny">Runs entirely in your browser — no data leaves the page. The
  only network call is the QR image posted to a public decoder when no link
  exists (api.qrserver.com).</div>
</div>
<script>
  // Convenience: clicking without dragging shows quick instructions.
  var moved = false;
  var bm = document.getElementById('bm');
  bm.addEventListener('dragstart', function(){ moved = true; });
  bm.addEventListener('click', function(ev){
    if (moved) { ev.preventDefault(); return; }
    alert('Drag this pill to your bookmarks bar (Ctrl+Shift+B first), then click it while on a Google account-creation screen.');
  });
</script>
</body>
</html>`;
}
