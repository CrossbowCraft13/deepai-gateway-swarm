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
    p.style.cssText = 'position:fixed;z-index:2147483647;right:16px;bottom:16px;width:380px;'
      + 'background:#171a2b;color:#eef0ff;font:13px/1.45 system-ui,sans-serif;border-radius:14px;'
      + 'box-shadow:0 12px 40px rgba(0,0,0,.45);padding:14px 16px;border:1px solid #3b3f63;'
      + 'max-height:80vh;overflow:auto';
    p.innerHTML = '<div style="display:flex;justify-content:space-between;align-items:center">'
      + '<b>\ud83d\udc1d Swarm QR helper v3</b>'
      + '<span data-act="close" style="cursor:pointer;opacity:.7">\u2715</span></div>'
      + '<div data-log style="margin-top:8px;opacity:.9"></div>'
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
    if (state.lastIntent === body) return;
    state.lastIntent = body;
    box.innerHTML = '<div style="margin-bottom:6px">\ud83d\udcdf <b>Text this from any phone</b>:</div>'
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
    if (!href || state.lastIntent) return false;
    try {
      var raw = decodeURIComponent(String(href).replace(/^sms:\/\//,'sms:').replace(/^sms:/,''));
      var split = raw.match(/([^/?&]+)[/?&]+body=([\s\S]+)/);
      if (!split) return false;
      showIntent(decodeURIComponent(split[1]).trim(), decodeURIComponent(split[2]));
      return true;
    } catch (e) { return false; }
  }
  function harvestDoc(doc, label){
    var found = [];
    function add(u){
      if (!u) return;
      u = String(u).replace(/&amp;/g, '&');
      var mi = u.match(/^intent:\/\/([^#]+)/);
      if (mi) u = 'https://' + mi[1];
      for (var k = 0; k < found.length; k++) if (found[k].u === u) return;
      if (/accounts\.google\.com/.test(u)
        && /(devicephoneverification|crossflowverification)/i.test(u)) {
        found.push({ u: u, via: label });
      }
    }
    var i;
    ['a[href*="devicephoneverification"]','a[href*="DevicePhoneVerification"]',
     'a[href*="phoneVerification"]','[data-url*="devicephoneverification"]',
     '[data-href*="devicephoneverification"]','a[href^="intent:"]'].forEach(function(sel){
      var els = doc.querySelectorAll(sel);
      for (i = 0; i < els.length; i++) {
        add(els[i].href || els[i].getAttribute('data-url') || els[i].getAttribute('data-href'));
      }
    });
    var allLinks = doc.querySelectorAll('a[href]');
    for (i = 0; i < allLinks.length; i++) add(allLinks[i].getAttribute('href'));
    var dataAttrs = doc.querySelectorAll('[data-url],[data-href],[data-link]');
    for (i = 0; i < dataAttrs.length; i++) {
      add(dataAttrs[i].getAttribute('data-url') || dataAttrs[i].getAttribute('data-href')
        || dataAttrs[i].getAttribute('data-link'));
    }
    try {
      var html = doc.documentElement.outerHTML;
      var rx = /https:\/\/accounts\.google\.com\/[A-Za-z0-9\/_.~:?=&%-]*devicephoneverification[A-Za-z0-9\/_.~:?=&%-]*/gi;
      var m;
      while ((m = rx.exec(html)) !== null) add(m[0]);
      var rxI = /intent:\/\/accounts\.google\.com\/[A-Za-z0-9\/_.~:?=&%-]*devicephoneverification[A-Za-z0-9\/_.~:?=&%-]*/gi;
      while ((m = rxI.exec(html)) !== null) add(m[0]);
    } catch (e) {}
    try {
      var scripts = doc.querySelectorAll('script');
      for (i = 0; i < scripts.length; i++) {
        var txt = scripts[i].textContent || '';
        var sm = txt.match(/https:\/\/accounts\.google\.com\/[A-Za-z0-9\/_.~:?=&%-]*devicephoneverification[A-Za-z0-9\/_.~:?=&%-]*/i);
        if (sm) add(sm[0]);
      }
    } catch (e) {}
    return found;
  }
  function decodeImages(done){
    var imgs = document.querySelectorAll('img, canvas');
    var left = imgs.length, out = null, failed = false;
    if (!left) { done(null, 'no images on page'); return; }
    var api = 'https://api.qrserver.com/v1/read-qr-code/';
    Array.prototype.forEach.call(imgs, function(img){
      try {
        var w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
        if (w < 60 || h < 60) { if(!--left && !out) done(null, 'no sized images'); return; }
        var c = num('canvas'); c.width = w; c.height = h;
        c.getContext('2d').drawImage(img, 0, 0);
        var png = c.toDataURL('image/png');
        var bytes = atob(png.split(',')[1]), arr = new Uint8Array(bytes.length);
        for (var j = 0; j < bytes.length; j++) arr[j] = bytes.charCodeAt(j);
        fetch(api, { method:'POST', body: (function(){ var fd = new FormData();
          fd.append('file', new Blob([arr], {type:'image/png'})); return fd; })() })
          .then(function(r){ return r.json(); })
          .then(function(d){
            var sym = d && d[0] && d[0].symbol && d[0].symbol[0];
            if (sym && sym.data && sym.data.indexOf('http') === 0) out = sym.data;
            if (!--left) done(out, failed ? 'network' : null);
          })
          .catch(function(){ failed = true; if (!--left) done(out, 'network blocked'); });
      } catch (e) { failed = true; if (!--left) done(out, 'tainted canvas'); }
    });
  }
  function watch(win){
    var seen = 0;
    var timer = setInterval(function(){
      try {
        var doc = win.document;
        var smsA = doc.querySelector('a[href^="sms:"], a[href^="sms://"]');
        if (smsA && smsA.href) { handleSmsHref(smsA.href); return; }
        var html = doc.documentElement.outerHTML;
        var m = html.match(/sms:\/\/[^\s"'<>?]+\\?body=[^\s"'<>]+|sms:[+0-9()-]+\\?body=[^\s"'<>]+/);
        if (m) handleSmsHref(m[0]);
      } catch (e) { }
      if (++seen > 1200) clearInterval(timer);
    }, 1000);
    state.observer = timer;
  }
  function openAndWatch(url, via){
    log('\u2714 Got the verification URL<br><span style="opacity:.7;font-size:11px">via '
      + via + ' \u2014 opening\u2026</span>');
    var w = window.open(url, '_blank');
    if (w) {
      log('\u2714 Verification page opened in a new tab.<br><b>Click "Send SMS" there.</b> '
        + 'The passphrase appears back in this panel automatically.');
      setTimeout(function(){ try { watch(w); } catch(e) {} }, 1500);
      setTimeout(function(){ try { watch(w); } catch(e) {} }, 4000);
    } else {
      log('Pop-up was blocked!<br><b>Allow pop-ups</b> for this site (icon in the address '
        + 'bar), then click me again \u2014 the link stays on the page.');
    }
  }
  var api = {
    toggle: function(){ state.panel ? api.stop() : api.start(); },
    start: function(){
      panel();
      var here = location.href;
      if (here.toLowerCase().indexOf('devicephoneverification') > -1) {
        log('\u2714 You are ON the verification page.<br><b>Click "Send SMS"</b> \u2014 '
          + 'the passphrase will appear in this panel automatically.');
        watch(window);
        return;
      }
      log('Mining the page for the verification URL\u2026');
      var cands = harvestDoc(document, 'dom-mine');
      if (cands.length > 0) {
        var box = panel().querySelector('[data-cands]');
        box.innerHTML = '<div style="opacity:.75;margin-bottom:6px">'
          + cands.length + ' link(s) found:</div>';
        cands.slice(0, 5).forEach(function(cand){
          var b = num('button');
          b.textContent = 'Open ' + cand.u.slice(0, 64) + '\u2026';
          b.style.cssText = 'display:block;width:100%;margin-bottom:6px;background:#232746;'
            + 'color:#eef0ff;border:0;border-radius:8px;padding:8px;cursor:pointer;'
            + 'font:11px system-ui;text-align:left';
          b.onclick = function(){ openAndWatch(cand.u, cand.via); };
          box.appendChild(b);
        });
        openAndWatch(cands[0].u, cands[0].via);
        return;
      }
      log('No link hidden in the page. Trying every image through the QR decoder\u2026');
      decodeImages(function(url, why){
        if (url) { openAndWatch(url, 'qr-decode'); return; }
        log('<b>This QR screen carries no extractable link.</b>'
          + '<div style="opacity:.85;margin-top:8px">'
          + '<b>Plan B:</b> scan the QR with your phone camera \u2192 the verification page '
          + 'opens <b>on the phone</b> \u2192 complete it there if asked, and/or copy the '
          + 'URL of that page. If Google offers <b>"Try another way"</b>, choose it \u2014 the '
          + '"Send SMS from any phone" route usually lives behind it.</div>'
          + (why ? '<div style="opacity:.55;font-size:11px;margin-top:6px">(decoder: '
            + why + ')</div>' : ''));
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
