'use strict';
// Bridge waiting page. Vanilla JS. All API strings are rendered with textContent.
(function () {
  var HOSTS_ALWAYS = ['fyre', 'pyra', 'feng'];
  var HOST_UP_MS = 15 * 60 * 1000;
  var PALETTE = ['#FB7185', '#38BDF8', '#A78BFA', '#2DD4BF', '#A3E635', '#F472B6', '#FB923C', '#818CF8'];

  var $ = function (id) { return document.getElementById(id); };
  var state = { sessions: [], got: false, connected: false, lastAt: 0 };
  var hostSeen = {};

  // ---- helpers ------------------------------------------------------------
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function setText(node, text) { if (node.textContent !== text) node.textContent = text; }
  function projectColor(name) {
    var h = 2166136261, s = String(name || '').toLowerCase();
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return PALETTE[h % PALETTE.length];
  }
  function fmtElapsed(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return s + ' s';
    var m = Math.floor(s / 60);
    if (m < 60) return m + ' min';
    var h = Math.floor(m / 60);
    if (h < 24) return h + ' h ' + String(m % 60).padStart(2, '0') + ' min';
    return Math.floor(h / 24) + ' d ' + (h % 24) + ' h';
  }
  function elapsedSince(iso) { return fmtElapsed(Date.now() - Date.parse(iso)); }
  function who(s) {
    var p = s.project || s.id.slice(0, 8);
    return s.role ? p + ' · ' + s.role : p;
  }
  function shq(str) { return "'" + String(str).replace(/'/g, "'\\''") + "'"; }

  function headline(s) {
    if (s.status === 'needs_permission') {
      var tool = s.need_tool || (/^([^:\s]{1,60}):/.exec(s.detail || '') || [])[1] || '';
      return tool ? 'Permission: ' + tool : 'Permission needed';
    }
    if (s.status === 'needs_input') {
      if (s.need_kind === 'plan') return 'Plan ready for approval';
      if (s.need_kind === 'question') return 'Asked you a question';
      return 'Needs input';
    }
    return 'Finished';
  }

  // ---- keyed reconcile ------------------------------------------------------
  function sync(container, items, build, update) {
    var existing = {};
    Array.prototype.forEach.call(container.children, function (c) { existing[c.getAttribute('data-id')] = c; });
    var prev = null;
    items.forEach(function (it) {
      var node = existing[it.id];
      if (node) delete existing[it.id]; else { node = build(it); node.setAttribute('data-id', it.id); }
      update(node, it);
      var want = prev ? prev.nextSibling : container.firstChild;
      if (node !== want) container.insertBefore(node, want);
      prev = node;
    });
    Object.keys(existing).forEach(function (k) { existing[k].remove(); });
  }

  // ---- copy button ------------------------------------------------------------
  function copyText(text, codeEl) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).then(function () { return 'copied'; }, function () { return legacy(); });
    }
    return Promise.resolve(legacy());
    function legacy() {
      var ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', ''); ta.className = 'offscreen';
      ta.style.position = 'fixed'; ta.style.left = '-1000px'; ta.style.top = '0';
      document.body.appendChild(ta); ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      ta.remove();
      if (ok) return 'copied';
      var r = document.createRange(); r.selectNodeContents(codeEl);
      var sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
      return 'select';
    }
  }

  function buildCopy(cmd) {
    var b = el('button', 'copy');
    b.type = 'button';
    var code = el('code', null, cmd);
    var act = el('span', 'act', 'copy');
    b.appendChild(code); b.appendChild(act);
    b.setAttribute('aria-label', 'Copy command ' + cmd);
    var t;
    b.addEventListener('click', function () {
      copyText(cmd, code).then(function (res) {
        b.setAttribute('data-done', '1');
        act.textContent = res === 'copied' ? 'copied' : 'press Ctrl+C';
        clearTimeout(t);
        t = setTimeout(function () { b.removeAttribute('data-done'); act.textContent = 'copy'; }, 2200);
      });
    });
    return b;
  }

  // ---- dismiss button ----------------------------------------------------------
  // Two clicks: the first arms it, the second (within 4 s) ends the session on the hub.
  // The updated state then arrives over the event stream like any other change.
  function buildDismiss() {
    var b = el('button', 'dismiss', 'dismiss');
    b.type = 'button';
    var t;
    function reset() { clearTimeout(t); b.removeAttribute('data-arm'); b.disabled = false; b.textContent = 'dismiss'; }
    b.addEventListener('click', function () {
      var id = b._sid;
      if (!id) return;
      if (b.getAttribute('data-arm') !== '1') {
        b.setAttribute('data-arm', '1');
        b.textContent = 'dismiss?';
        clearTimeout(t); t = setTimeout(reset, 4000);
        return;
      }
      clearTimeout(t);
      b.disabled = true; b.textContent = 'ending…';
      fetch('/api/sessions/' + encodeURIComponent(id) + '/dismiss', {
        method: 'POST', cache: 'no-store', headers: { 'X-Bridge-Action': 'dismiss' }
      }).then(function (r) {
        if (r.status === 401) unauthorized();
        if (!r.ok) throw new Error('HTTP ' + r.status);
      }).catch(function () {
        b.disabled = false; b.removeAttribute('data-arm'); b.textContent = 'failed';
        t = setTimeout(reset, 4000);
      });
    });
    return b;
  }
  function bindDismiss(b, s) {
    if (b._sid !== s.id) { b._sid = s.id; }
    b.setAttribute('aria-label', 'Dismiss ' + who(s) + ' on ' + s.host + ' (click twice)');
    b.title = 'End this card by hand, e.g. when its terminal was closed. It comes back if the session sends another event.';
  }

  // ---- cards -------------------------------------------------------------------
  function buildCard(s) {
    var a = el('article', 'card');
    var meta = el('div', 'meta');
    var dot = el('i', 'pdot'); dot.setAttribute('aria-hidden', 'true');
    var whoEl = el('span', 'who');
    var idle = el('span', 'idle-tag', 'idle'); idle.hidden = true;
    var pill = el('span', 'pill');
    meta.appendChild(dot); meta.appendChild(whoEl); meta.appendChild(idle); meta.appendChild(pill);
    var h = el('h3', 'headline');
    var d = el('p', 'detail');
    var sub = el('p', 'sub');
    var actions = el('div', 'actions');
    var dis = buildDismiss();
    actions.appendChild(dis);
    a.appendChild(meta); a.appendChild(h); a.appendChild(d); a.appendChild(sub); a.appendChild(actions);
    a._r = { dot: dot, who: whoEl, idle: idle, pill: pill, h: h, d: d, sub: sub, actions: actions, dis: dis, copy: null, cmd: null };
    return a;
  }
  function updateCard(a, s) {
    var r = a._r, blocking = s.status !== 'done';
    a.className = 'card ' + (blocking ? 'blocking' : 'turn');
    r.dot.style.setProperty('--pc', projectColor(s.project || s.id));
    setText(r.who, who(s) + ' · ' + s.host);
    r.who.title = r.who.textContent;
    r.idle.hidden = !(s.status === 'done' && s.idle);
    r.pill.setAttribute('data-since', s.status_since);
    r.pill.setAttribute('data-prefix', blocking ? 'blocking' : 'finished');
    setText(r.pill, (blocking ? 'blocking' : 'finished') + ' · ' + elapsedSince(s.status_since));
    setText(r.h, headline(s));
    setText(r.d, s.detail || '');
    var subText = (s.title && s.title !== s.detail) ? s.title : '';
    if (s.subagents > 0) subText = (subText ? subText + ' · ' : '') + s.subagents + ' subagent' + (s.subagents > 1 ? 's' : '') + ' running';
    setText(r.sub, subText);
    var cmd = (s.label && s.host !== 'fyre') ? 'tmux attach -t ' + shq(s.label) : '';
    if (cmd !== (r.cmd || '')) {
      if (r.copy) { r.copy.remove(); r.copy = null; }
      if (cmd) { r.copy = buildCopy(cmd); r.actions.insertBefore(r.copy, r.dis); }
      r.cmd = cmd;
    }
    bindDismiss(r.dis, s);
  }

  // ---- rows ----------------------------------------------------------------------
  function buildRow() {
    var li = el('li', 'row');
    var dot = el('i', 'pdot'); dot.setAttribute('aria-hidden', 'true');
    var w = el('span', 'who'), host = el('span', 'host'), what = el('span', 'what'), st = el('span', 'state');
    var dis = buildDismiss();
    li.appendChild(dot); li.appendChild(w); li.appendChild(host); li.appendChild(what); li.appendChild(st); li.appendChild(dis);
    li._r = { dot: dot, who: w, host: host, what: what, st: st, dis: dis };
    return li;
  }
  function updateRow(li, s) {
    var r = li._r;
    r.dot.style.setProperty('--pc', projectColor(s.project || s.id));
    setText(r.who, who(s));
    r.who.title = who(s);
    setText(r.host, s.host);
    var what = s.last_prompt || s.title || '';
    var kind = li.getAttribute('data-kind');
    if (kind === 'ended') what = s.end_reason ? 'ended (' + s.end_reason + ')' : 'ended';
    if (s.stale) what = 'stale · no events for 12 h+';
    setText(r.what, what);
    r.what.title = what;
    var since, label;
    if (kind === 'ended') { since = s.ended_at || s.last_event_at; label = 'ended '; }
    else if (s.status === 'ready') { since = s.status_since; label = 'ready '; }
    else { since = s.status_since; label = 'working '; }
    var sub = (kind === 'working' && s.subagents > 0) ? ' · +' + s.subagents + ' agent' + (s.subagents > 1 ? 's' : '') : '';
    r.st.setAttribute('data-since', since);
    r.st.setAttribute('data-prefix', label.trim());
    r.st.setAttribute('data-suffix', kind === 'ended' ? ' ago' : sub);
    setText(r.st, label + elapsedSince(since) + (kind === 'ended' ? ' ago' : sub));
    // Ended rows have nothing to dismiss; stale rows sit in the ended lane but are still open.
    r.dis.hidden = s.status === 'ended';
    bindDismiss(r.dis, s);
  }
  function syncRows(container, items, kind) {
    sync(container, items, function () { var li = buildRow(); li.setAttribute('data-kind', kind); return li; }, updateRow);
  }

  // ---- render ---------------------------------------------------------------------
  function byAsc(key) { return function (a, b) { return Date.parse(a[key]) - Date.parse(b[key]); }; }

  function render() {
    var all = state.sessions;
    var needs = all.filter(function (s) { return !s.stale && (s.status === 'needs_permission' || s.status === 'needs_input'); }).sort(byAsc('status_since'));
    var turn = all.filter(function (s) { return !s.stale && s.status === 'done'; }).sort(byAsc('status_since'));
    var working = all.filter(function (s) { return !s.stale && (s.status === 'working' || s.status === 'ready'); }).sort(byAsc('started_at'));
    var ended = all.filter(function (s) { return s.status === 'ended' || s.stale; })
      .sort(function (a, b) { return Date.parse(b.ended_at || b.last_event_at) - Date.parse(a.ended_at || a.last_event_at); });
    var nWorking = working.filter(function (s) { return s.status === 'working'; }).length;

    setText($('n-blocking'), String(needs.length));
    setText($('n-turn'), String(turn.length));
    setText($('n-working'), String(nWorking));
    document.querySelector('.c-blocking').classList.toggle('on', needs.length > 0);
    document.querySelector('.c-turn').classList.toggle('on', turn.length > 0);
    document.title = (needs.length > 0 ? '(' + needs.length + ') ' : '') + 'Bridge' + (state.connected || !state.got ? '' : ' (offline)');

    $('connecting').hidden = state.got;
    $('allclear').hidden = !(state.got && state.connected && needs.length === 0 && turn.length === 0);

    var lanes = [
      ['needs', needs, true], ['turn', turn, true], ['working', working, false], ['ended', ended, false]
    ];
    lanes.forEach(function (l) {
      var id = l[0], items = l[1];
      $('lane-' + id).hidden = !state.got || items.length === 0;
      setText($('cnt-' + id), String(items.length));
    });
    sync($('needs'), needs, buildCard, updateCard);
    sync($('turn'), turn, buildCard, updateCard);
    syncRows($('working'), working, 'working');
    syncRows($('ended'), ended, 'ended');

    all.forEach(function (s) {
      var t = Date.parse(s.last_event_at);
      if (!hostSeen[s.host] || hostSeen[s.host] < t) hostSeen[s.host] = t;
    });
    renderHosts();
  }

  function renderHosts() {
    var names = HOSTS_ALWAYS.slice();
    Object.keys(hostSeen).sort().forEach(function (h) { if (names.indexOf(h) < 0) names.push(h); });
    var ul = $('hosts');
    sync(ul, names.map(function (n) { return { id: n }; }), function (it) {
      var li = el('li'); var d = el('i', 'hd'); d.setAttribute('aria-hidden', 'true');
      li.appendChild(d); li.appendChild(el('span', 'hn', it.id)); li.appendChild(el('span', 'ha')); return li;
    }, function (li, it) {
      var seen = hostSeen[it.id];
      var up = seen && (Date.now() - seen) < HOST_UP_MS;
      var age = seen ? fmtElapsed(Date.now() - seen) : '';
      li.setAttribute('data-up', up ? '1' : '0');
      // Show the age once a host has been quiet a while, so a host whose hooks broke is noticed.
      setText(li.lastChild, up ? '' : (seen ? age : 'never'));
      li.title = seen ? it.id + ': last heard ' + age + ' ago' : it.id + ': never heard from';
      li.setAttribute('aria-label', it.id + (up ? ' active' : (seen ? ' last heard ' + age + ' ago' : ' never heard from')));
    });
  }

  function tick() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-since]'), function (n) {
      var txt = n.getAttribute('data-prefix') + (n.classList.contains('pill') ? ' · ' : ' ') + elapsedSince(n.getAttribute('data-since')) + (n.getAttribute('data-suffix') || '');
      setText(n, txt);
    });
    if (state.got) renderHosts();
    if (!state.connected && state.got && state.lastAt) {
      setText($('conn-text'), 'disconnected · data ' + fmtElapsed(Date.now() - state.lastAt) + ' old');
    }
  }

  // ---- sign-in (PHASE1.md 1.2, section 9): a 401 sends the browser to sign in ----------
  // If we were sent there less than 30 s ago and are refused again, say so instead of looping.
  var GUARD_KEY = 'bridge.signin.redirectAt', GUARD_MS = 30000;
  var memGuard = null, redirecting = false, signInFailed = false;
  function readGuard() {
    try { var v = Number(window.sessionStorage.getItem(GUARD_KEY)); if (isFinite(v) && v > 0) return v; } catch (e) { /* storage blocked */ }
    return memGuard;
  }
  function writeGuard(now) {
    memGuard = now;
    try { window.sessionStorage.setItem(GUARD_KEY, String(now)); } catch (e) { /* in-memory copy stays */ }
  }
  function loginUrl() {
    var path = window.location.pathname + window.location.search;
    if (path.charAt(0) !== '/' || path.indexOf('//') === 0 || path.indexOf('\\') !== -1) path = '/';
    return '/auth/login?return=' + encodeURIComponent(path);
  }
  function unauthorized() {
    if (redirecting || signInFailed) return;
    var now = Date.now(), last = readGuard();
    if (last && now - last >= 0 && now - last < GUARD_MS) {
      signInFailed = true;
      var b = $('banner');
      b.hidden = false;
      b.textContent = 'Sign-in did not hold. ';
      var a = el('a', null, 'Try again');
      a.href = '/auth/login?return=/list/';
      b.appendChild(a);
      return;
    }
    redirecting = true;
    writeGuard(now);
    window.location.assign(loginUrl());
  }
  function probeMe() {
    fetch('/api/me', { cache: 'no-store' }).then(function (r) {
      if (r.status === 401) unauthorized();
      else if (r.ok) { try { window.sessionStorage.removeItem(GUARD_KEY); } catch (e) { /* ignore */ } memGuard = null; }
    }, function () {});
  }

  // ---- connection -------------------------------------------------------------------
  function setConn(kind, text) {
    $('conn').setAttribute('data-state', kind);
    setText($('conn-text'), text);
  }
  var es = null, retry = 0, retryTimer = null;

  function onDown() {
    state.connected = false;
    setConn('down', 'disconnected · retrying');
    var b = $('banner');
    b.hidden = false;
    if (signInFailed) return;
    b.textContent = 'Lost contact with the hub. Showing the last known state' + (state.got ? '' : ' (none yet)') + '. Retrying automatically.';
    render();
    // EventSource does not expose the HTTP status, so ask the hub.
    probeMe();
    fetch('/api/sessions', { cache: 'no-store' }).then(function (r) {
      if (r.status === 401 && !redirecting && !signInFailed) $('banner').textContent = 'The hub needs an access token. Open this page once with ?token=<read token> in the address.';
    }, function () {});
  }

  function connect() {
    clearTimeout(retryTimer);
    if (es) { es.close(); es = null; }
    es = new EventSource('/api/events');
    es.addEventListener('open', function () { retry = 0; });
    es.addEventListener('state', function (ev) {
      var data;
      try { data = JSON.parse(ev.data); } catch (e) { return; }
      if (!data || !Array.isArray(data.sessions)) return;
      if (Array.isArray(data.hosts)) {
        data.hosts.forEach(function (h) {
          var t = Date.parse(h && h.last_seen);
          if (h && typeof h.host === 'string' && isFinite(t) && (!hostSeen[h.host] || hostSeen[h.host] < t)) hostSeen[h.host] = t;
        });
      }
      state.sessions = data.sessions; state.got = true; state.connected = true; state.lastAt = Date.now(); retry = 0;
      $('banner').hidden = true;
      setConn('live', 'live');
      render();
    });
    es.addEventListener('error', function () {
      onDown();
      if (es && es.readyState === 2) {
        es.close(); es = null;
        retry = Math.min(retry + 1, 6);
        retryTimer = setTimeout(connect, Math.min(1000 * Math.pow(2, retry - 1), 15000));
      }
    });
  }

  render();
  renderHosts();
  setInterval(tick, 1000);
  connect();
})();
