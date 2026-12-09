// Error reports. When something in the app breaks, this sends what broke to the app's own server, so it can be
// fixed: the error message, where in the app's own code it happened, the screen (with any group link blanked),
// the app's version (kept under oops.v by the page) and which kind of phone. Nothing typed, no names, no group
// links, no ids: long ids, numbers and email addresses are blanked before anything is sent. A lost connection
// isn't an error and isn't sent. At most 5 a page, each error once. Loaded first, so it sees everything after
// it. The address to send to is the script tag's data-to.
(function () {
  var me = document.currentScript, to = me && me.getAttribute('data-to'), where = 'i', page = '', sent = 0, seen = {};
  /* ios:cut */
  if (/^(localhost|127\.0\.0\.1)(:|$)/.test(location.host)) return;
  where = location.protocol === 'app:' ? 'i' : /^appassets\./.test(location.host) ? 'a' : 'w';
  page = location.pathname;
  /* ios:end */
  if (!to || !window.fetch) return;
  var NOISE = /Failed to fetch|Load failed|NetworkError|network connection|Internet connection|offline|AbortError|aborted|ResizeObserver loop|^Script error\.?$/i;
  function clean(s, n) {
    return String(s == null ? '' : s).slice(0, n * 4)
      .replace(/(?:https?|app|file):\/\/[^\/\s)]*/g, '')             // the start of addresses
      .replace(/[?#][^\s)'":]*/g, '')                                  // and anything after ? or #
      .replace(/\/([gj])\/[^\/\s):]+/g, '/$1/~')                       // group links and join codes
      .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '~@~')                     // email addresses
      .replace(/[\w-]{12,}/g, function (w) { return /\d/.test(w) ? '~' : w; })   // ids, tokens
      .slice(0, n);
  }
  function quotes(s) { return s.replace(/(["'`])([^"'`\n]{25,}|[^"'`\n]*\s[^"'`\n]*)\1/g, '$1~$1'); }   // quoted text: maybe typed
  function send(message, stack) {
    message = String(message || '').slice(0, 500);
    if (!message || NOISE.test(message) || sent >= 5 || seen[message]) return;
    seen[message] = 1; sent++;
    var v = ''; try { v = localStorage.getItem('oops.v') || ''; } catch (e) {}
    var body = JSON.stringify({
      message: quotes(clean(message, 300).replace(/\d{5,}/g, '#')),
      stack: quotes(clean(stack, 800).replace(/(^|[^:\d])\d{5,}/g, '$1#')), place: clean(page, 80), platform: where, version: v.slice(0, 20)
    });
    try { fetch(to, { method: 'POST', body: body, mode: 'no-cors', keepalive: true, headers: { 'content-type': 'text/plain' } }).catch(function () {}); } catch (e) {}
  }
  window.addEventListener('error', function (e) {
    if (!e.error && !e.lineno) return;                                 // a picture or font that didn't load
    send(e.message, (e.error && e.error.stack) || (e.filename + ':' + e.lineno + ':' + e.colno));
  });
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    send(r && r.message ? (r.name && r.message.indexOf(r.name) < 0 ? r.name + ': ' : '') + r.message : typeof r === 'string' ? r : 'Unhandled rejection', r && r.stack);
  });
})();
