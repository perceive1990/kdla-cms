/* KDLA Reports and Case Documentation: small progressive enhancements (no inline scripts, CSP-friendly) */
(function () {
  'use strict';

  var root = document.documentElement;
  var csrfMeta = document.querySelector('meta[name="csrf-token"]');
  var csrf = csrfMeta ? csrfMeta.getAttribute('content') : '';

  function saveTheme(fields) {
    if (!csrf || !window.fetch) return;
    fetch('/account/appearance', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'X-CSRF-Token': csrf },
      body: new URLSearchParams(fields).toString(),
    }).catch(function () {});
  }

  // Light / dark toggle in the top bar
  var toggle = document.getElementById('theme-toggle');
  function syncToggleIcon() {
    if (!toggle) return;
    var dark = root.getAttribute('data-bs-theme') === 'dark';
    var icon = toggle.querySelector('i');
    if (icon) icon.className = dark ? 'bi bi-sun' : 'bi bi-moon-stars';
    toggle.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
    toggle.setAttribute('aria-pressed', dark ? 'true' : 'false');
  }
  syncToggleIcon();
  if (toggle) {
    toggle.addEventListener('click', function () {
      var next = root.getAttribute('data-bs-theme') === 'dark' ? 'light' : 'dark';
      root.setAttribute('data-theme-mode', next);
      if (window.kdlaTheme) window.kdlaTheme.apply();
      syncToggleIcon();
      saveTheme({ mode: next });
    });
    if (window.matchMedia) {
      var mq = window.matchMedia('(prefers-color-scheme: dark)');
      var onMq = function () { setTimeout(syncToggleIcon, 0); };
      if (mq.addEventListener) mq.addEventListener('change', onMq);
    }
  }

  // Appearance page: preview choices immediately
  document.querySelectorAll('[data-live]').forEach(function (input) {
    input.addEventListener('change', function () {
      var key = input.getAttribute('data-live');
      if (key === 'mode') {
        root.setAttribute('data-theme-mode', input.value);
        if (window.kdlaTheme) window.kdlaTheme.apply();
        syncToggleIcon();
      }
      if (key === 'accent') root.setAttribute('data-accent', input.value);
      if (key === 'textSize') root.setAttribute('data-text-size', input.value);
    });
  });

  // Filter boxes above long checkbox lists
  document.querySelectorAll('[data-filter-list]').forEach(function (input) {
    var list = document.getElementById(input.getAttribute('data-filter-list'));
    if (!list) return;
    input.addEventListener('input', function () {
      var t = input.value.trim().toLowerCase();
      list.querySelectorAll('[data-filter-item]').forEach(function (row) {
        var box = row.querySelector('input');
        var checked = box && box.checked;
        row.style.display = !t || checked || row.textContent.toLowerCase().indexOf(t) !== -1 ? '' : 'none';
      });
    });
  });

  // Case form: show the outcome fields only when the status is a concluded one
  var outcome = document.getElementById('outcome-section');
  var status = document.getElementById('status');
  if (outcome && status) {
    var prefix = outcome.getAttribute('data-show-when-status');
    var syncOutcome = function () {
      var show = status.value.indexOf(prefix) === 0;
      outcome.hidden = !show;
      outcome.querySelectorAll('select, input, textarea').forEach(function (el) { el.disabled = !show; });
    };
    status.addEventListener('change', syncOutcome);
    syncOutcome();
  }

  // Consultation room form: the case is needed only for a case consultation
  var roomCase = document.getElementById('room-case');
  var kinds = document.querySelectorAll('[data-room-kind]');
  if (roomCase && kinds.length) {
    var syncRoom = function () {
      var picked = document.querySelector('[data-room-kind]:checked');
      var isCase = !picked || picked.value === 'case';
      roomCase.hidden = !isCase;
      roomCase.querySelectorAll('select').forEach(function (el) { el.disabled = !isCase; });
    };
    kinds.forEach(function (el) { el.addEventListener('change', syncRoom); });
    syncRoom();
  }

  // Activity report form: choosing a planned activity fills in the fields that are still empty
  var planPick = document.querySelector('select[data-fill-from-plan]');
  if (planPick) {
    var fills = { heading: 'heading', activityNumber: 'number', activityType: 'type', district: 'district', location: 'venue', projectId: 'project' };
    planPick.addEventListener('change', function () {
      var opt = planPick.options[planPick.selectedIndex];
      Object.keys(fills).forEach(function (id) {
        var field = document.getElementById(id);
        var value = opt ? opt.getAttribute('data-' + fills[id]) : '';
        if (field && value && !field.value) field.value = value;
      });
    });
  }

  // Tabs: open the tab that holds the element a link or the address points to (for example #res-... on a logframe)
  var showTabFor = function (id) {
    var el = id ? document.getElementById(id) : null;
    var pane = el ? el.closest('.tab-pane') : null;
    if (!pane || pane.classList.contains('active') || !window.bootstrap) return false;
    var btn = document.querySelector('[data-bs-target="#' + pane.id + '"]');
    if (!btn) return false;
    window.bootstrap.Tab.getOrCreateInstance(btn).show();
    setTimeout(function () { el.scrollIntoView({ block: 'start' }); }, 180);
    return true;
  };
  if (location.hash.length > 1) showTabFor(decodeURIComponent(location.hash.slice(1)));
  window.addEventListener('hashchange', function () {
    if (location.hash.length > 1) showTabFor(decodeURIComponent(location.hash.slice(1)));
  });
  document.addEventListener('click', function (e) {
    var link = e.target.closest ? e.target.closest('a[href^="#"]') : null;
    if (link && link.getAttribute('href').length > 1 && showTabFor(link.getAttribute('href').slice(1))) {
      e.preventDefault();
      history.replaceState(null, '', link.getAttribute('href'));
    }
  });

  // Drawing activities from the logframe: changing a row's fields ticks the row, and ticked rows stand out
  // Payment acquittal: ticking a cost shows its column; naming an other cost renames its column.
  // Report form: tick everyone on the invite list of the chosen work plan activity.
  document.querySelectorAll('[data-tick-invited]').forEach(function (btn) {
    var list = document.getElementById(btn.getAttribute('data-tick-invited') + '-list');
    var pick = document.querySelector('select[name="workplanItem"]');
    var note = document.querySelector('[data-tick-invited-note]');
    if (!list || !pick) return;
    function invited() {
      var o = pick.options[pick.selectedIndex];
      return o ? (o.getAttribute('data-invited') || '').split(' ').filter(Boolean) : [];
    }
    function refresh() { btn.hidden = invited().length === 0; if (note) note.textContent = ''; }
    pick.addEventListener('change', refresh);
    refresh();
    btn.addEventListener('click', function () {
      var ids = invited(); var n = 0; var missing = 0;
      ids.forEach(function (id) {
        var box = list.querySelector('input[type="checkbox"][value="' + id.replace(/[^\w-]/g, '') + '"]');
        if (box) { if (!box.checked) { box.checked = true; n += 1; } } else missing += 1;
      });
      if (note) note.textContent = n + ' ticked from the invite list' + (missing ? ', ' + missing + ' not found' : '') + '.';
    });
  });
  document.querySelectorAll('[data-cost-toggle]').forEach(function (box) {
    var key = box.getAttribute('data-cost-toggle');
    box.addEventListener('change', function () {
      document.querySelectorAll('[data-cost-col="' + key + '"]').forEach(function (el) { el.hidden = !box.checked; });
    });
  });
  document.querySelectorAll('[data-cost-label]').forEach(function (input) {
    var key = input.getAttribute('data-cost-label');
    input.addEventListener('input', function () {
      var name = input.value.trim() || ('Other ' + key.slice(-1));
      document.querySelectorAll('[data-cost-name="' + key + '"]').forEach(function (el) { el.textContent = name; });
      document.querySelectorAll('[data-tick-all="' + key + '"]').forEach(function (b) { b.setAttribute('data-tick-label', name.toLowerCase()); b.textContent = 'Tick all ' + name.toLowerCase(); });
      var box = document.getElementById('cost_' + key);
      if (box && input.value.trim() && !box.checked) { box.checked = true; box.dispatchEvent(new Event('change')); }
    });
  });

  // "Tick all" buttons: tick every enabled box of the given name in the same form (only those a filter box
  // leaves shown); click again to untick.
  document.querySelectorAll('[data-tick-all]').forEach(function (btn) {
    var form = btn.closest('form');
    if (!form) return;
    var name = btn.getAttribute('data-tick-all');
    var boxes = function () {
      return Array.prototype.filter.call(form.querySelectorAll('input[type="checkbox"]'), function (b) {
        var row = b.closest('[data-filter-item]');
        return b.name === name && !b.disabled && !(row && row.style.display === 'none');
      });
    };
    var label = function () {
      var list = boxes();
      var all = list.length > 0 && list.every(function (b) { return b.checked; });
      var what = btn.getAttribute('data-tick-label');
      btn.textContent = (all ? 'Untick all' : 'Tick all') + (what ? ' ' + what : '');
    };
    btn.hidden = false;
    btn.addEventListener('click', function () {
      var list = boxes();
      var tick = !list.every(function (b) { return b.checked; });
      list.forEach(function (b) { b.checked = tick; b.dispatchEvent(new Event('change', { bubbles: true })); });
      label();
    });
    form.addEventListener('change', function (e) { if (e.target && e.target.name === name) label(); });
    label();
  });

  document.querySelectorAll('[data-autotick]').forEach(function (list) {
    var mark = function (row) {
      var box = row.querySelector('input[type="checkbox"]');
      row.classList.toggle('is-picked', Boolean(box && box.checked));
    };
    list.classList.add('js-pick');
    list.querySelectorAll('[data-row]').forEach(mark);
    list.addEventListener('change', function (e) {
      var row = e.target.closest('[data-row]');
      if (!row) return;
      var box = row.querySelector('input[type="checkbox"]');
      if (box && e.target !== box) box.checked = true;
      mark(row);
    });
  });

  // Planned activity form: choosing a logframe activity fills in an empty title
  var lfPick = document.querySelector('select[data-fill-title]');
  if (lfPick) {
    lfPick.addEventListener('change', function () {
      var opt = lfPick.options[lfPick.selectedIndex];
      var title = document.getElementById('title');
      var text = opt ? opt.getAttribute('data-title') : '';
      if (title && text && !title.value) title.value = text;
    });
  }

  // Attendance register: add more rows
  var addRows = document.getElementById('add-rows');
  var bulk = document.getElementById('bulk-table');
  if (addRows && bulk) {
    addRows.classList.remove('d-none');
    addRows.addEventListener('click', function () {
      var body = bulk.querySelector('tbody');
      var rows = body.querySelectorAll('[data-row]');
      var template = rows[rows.length - 1];
      for (var n = 0; n < 10; n += 1) {
        var index = body.querySelectorAll('[data-row]').length;
        var clone = template.cloneNode(true);
        clone.querySelectorAll('input, select').forEach(function (el) {
          el.name = el.name.replace(/rows\[\d+\]/, 'rows[' + index + ']');
          el.classList.remove('is-invalid');
          if (el.tagName === 'INPUT') el.value = '';
          if (el.tagName === 'SELECT') el.selectedIndex = 0;
          var label = el.getAttribute('aria-label');
          if (label) el.setAttribute('aria-label', label.replace(/row \d+/, 'row ' + (index + 1)));
        });
        var num = clone.querySelector('[data-row-num]');
        if (num) num.textContent = String(index + 1);
        body.appendChild(clone);
      }
      if (body.querySelectorAll('[data-row]').length >= 200) addRows.disabled = true;
    });
  }

  // Confirm before destructive actions
  // A button that asks first (for example "Remove photo" beside "Save caption" in one form).
  document.querySelectorAll('[data-confirm-click]').forEach(function (btn) {
    btn.addEventListener('click', function (e) {
      if (!window.confirm(btn.getAttribute('data-confirm-click'))) e.preventDefault();
    });
  });
  document.querySelectorAll('form[data-confirm]').forEach(function (form) {
    form.addEventListener('submit', function (e) {
      if (!window.confirm(form.getAttribute('data-confirm'))) e.preventDefault();
    });
  });

  // Auto-submit filter selects
  document.querySelectorAll('[data-autosubmit]').forEach(function (el) {
    el.addEventListener('change', function () { el.form.submit(); });
  });

  // Print buttons
  document.querySelectorAll('[data-print]').forEach(function (btn) {
    btn.addEventListener('click', function () { window.print(); });
  });
  // Lists split into pages: reload with every matching record (?print=1), then print.
  document.querySelectorAll('[data-print-all]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var url = new URL(window.location.href);
      if (url.searchParams.get('print') === '1') { window.print(); return; }
      url.searchParams.delete('page');
      url.searchParams.set('print', '1');
      window.location.href = url.toString();
    });
  });
  if (new URLSearchParams(window.location.search).get('print') === '1') {
    window.addEventListener('load', function () { setTimeout(function () { window.print(); }, 300); });
  }

  // Formatted text boxes (activity reports): fonts, sizes, bold, lists, alignment.
  if (window.Quill) {
    var toolbar = [
      [{ font: [] }, { size: ['small', false, 'large', 'huge'] }],
      [{ header: [2, 3, false] }],
      ['bold', 'italic', 'underline', 'strike'],
      [{ list: 'ordered' }, { list: 'bullet' }, { indent: '-1' }, { indent: '+1' }],
      [{ align: [] }],
      ['link', 'clean'],
    ];
    document.querySelectorAll('textarea[data-rich]').forEach(function (source) {
      var box = document.createElement('div');
      box.className = 'rich-editor';
      box.innerHTML = source.value; // already cleaned by the server
      source.insertAdjacentElement('afterend', box);
      source.hidden = true;
      var editor = new window.Quill(box, { theme: 'snow', modules: { toolbar: toolbar } });
      var label = document.getElementById(source.id + '-label');
      if (label) {
        editor.root.setAttribute('aria-labelledby', label.id);
        label.addEventListener('click', function () { editor.focus(); });
      }
      source.form.addEventListener('submit', function () {
        source.value = editor.getText().trim() ? editor.root.innerHTML : '';
      });
    });
  }

  // Copy buttons: data-copy="id of the element whose text is copied"
  document.querySelectorAll('[data-copy]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var source = document.getElementById(btn.getAttribute('data-copy'));
      if (!source || !navigator.clipboard) return;
      navigator.clipboard.writeText(source.textContent.trim()).then(function () {
        var label = btn.innerHTML;
        btn.textContent = 'Copied';
        setTimeout(function () { btn.innerHTML = label; }, 2000);
      });
    });
  });

  // Prevent double submits
  document.querySelectorAll('form[method="post"]').forEach(function (form) {
    form.addEventListener('submit', function (e) {
      var btn = form.querySelector('button[type="submit"]:not([data-keep])');
      if (btn) setTimeout(function () { if (!e.defaultPrevented) btn.disabled = true; }, 0);
    });
  });

  // Live chat
  var chat = document.getElementById('chat');
  if (chat) {
    var feed = chat.getAttribute('data-feed');
    var last = chat.getAttribute('data-last') || '';
    var form = document.getElementById('chat-form');
    var box = document.getElementById('content');
    var empty = document.getElementById('chat-empty');

    var scrollDown = function () { chat.scrollTop = chat.scrollHeight; };
    scrollDown();

    var render = function (m) {
      if (document.getElementById('m-' + m.id)) return;
      if (empty) { empty.remove(); empty = null; }
      var wrap = document.createElement('div');
      wrap.className = 'msg' + (m.mine ? ' mine' : '');
      wrap.id = 'm-' + m.id;
      var meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = (m.mine ? 'You' : m.sender) + ' · ' + m.when;
      var bubble = document.createElement('div');
      bubble.className = 'bubble';
      bubble.textContent = m.content;
      wrap.appendChild(meta); wrap.appendChild(bubble);
      chat.appendChild(wrap);
    };

    var poll = function () {
      fetch(feed + '?after=' + encodeURIComponent(last), { headers: { Accept: 'application/json' }, credentials: 'same-origin' })
        .then(function (r) {
          if (r.status === 401) { window.location.href = '/login?expired=1'; return []; }
          return r.ok ? r.json() : [];
        })
        .then(function (list) {
          if (!list.length) return;
          var nearBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 80;
          list.forEach(render);
          last = list[list.length - 1].createdAt;
          if (nearBottom) scrollDown();
        })
        .catch(function () {});
    };
    setInterval(function () { if (!document.hidden) poll(); }, 5000);

    if (form && window.fetch) {
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        var text = box.value.trim();
        if (!text) return;
        var btn = form.querySelector('button[type="submit"]');
        btn.disabled = true;
        fetch(form.action, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams(new FormData(form)).toString(),
        }).then(function (r) {
          if (!r.ok) throw new Error('send failed');
          box.value = '';
          poll();
          setTimeout(scrollDown, 300);
        }).catch(function () {
          form.submit();
        }).finally(function () { btn.disabled = false; box.focus(); });
      });
      box.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) form.requestSubmit();
      });
    }
  }
})();

// ---------- Installable phone app ----------
(function () {
  if ('serviceWorker' in navigator && window.isSecureContext) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js').catch(function () { /* the site works without it */ });
    });
  }

  var installed = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  var panel = document.getElementById('install-panel');
  var note = document.getElementById('installed-note');
  if (installed && note) note.hidden = false;

  // Chrome and Edge (Android, Windows, Mac, Linux) offer installation through this event; every
  // "Install app" button and the install panel show only then. Safari on iPhone and Mac uses its own menus.
  var deferred = null;
  function offer(on) {
    document.querySelectorAll('[data-install-app], [data-install-offer]').forEach(function (el) {
      if (el.closest('#install-panel')) return;
      el.hidden = !on;
    });
    if (panel) panel.hidden = !on;
  }
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    deferred = e;
    if (!installed) offer(true);
  });
  window.addEventListener('appinstalled', function () {
    deferred = null;
    offer(false);
    if (note) note.hidden = false;
  });
  document.addEventListener('click', function (e) {
    var btn = e.target.closest('[data-install-app]');
    if (!btn || !deferred) return;
    deferred.prompt();
    deferred.userChoice.finally(function () { deferred = null; offer(false); });
  });
})();

// ---------- Offline drafts: keep the drafts page fresh, and clear drafts at log out ----------
(function () {
  var meta = document.querySelector('meta[name="kdla-user"]');
  var me = meta ? meta.getAttribute('content') : '';
  var flag;
  try { flag = localStorage.getItem('kdla-offline-drafts') || ''; } catch (e) { flag = ''; }
  var on = me && flag === me;
  if (on && navigator.onLine && 'serviceWorker' in navigator && !document.querySelector('[data-drafts]')) {
    var last;
    try { last = Number(localStorage.getItem('kdla-drafts-kept') || 0); } catch (e) { last = 0; }
    if (Date.now() - last > 3600000) {
      navigator.serviceWorker.ready.then(function (reg) {
        if (reg.active) reg.active.postMessage({ type: 'drafts-on' });
        try { localStorage.setItem('kdla-drafts-kept', String(Date.now())); } catch (e) { /* ignore */ }
      });
    }
  }

  function draftsOf(user) {
    return new Promise(function (resolve) {
      if (!window.indexedDB) { resolve([]); return; }
      var req;
      try { req = indexedDB.open('kdla-drafts', 1); } catch (e) { resolve([]); return; }
      req.onupgradeneeded = function () { req.result.createObjectStore('drafts', { keyPath: 'id' }); };
      req.onerror = function () { resolve([]); };
      req.onsuccess = function () {
        var db = req.result;
        var get = db.transaction('drafts', 'readonly').objectStore('drafts').getAll();
        get.onsuccess = function () { resolve((get.result || []).filter(function (d) { return d.userId === user; })); };
        get.onerror = function () { resolve([]); };
      };
    });
  }
  function wipe(ids) {
    return new Promise(function (resolve) {
      var req;
      try { req = indexedDB.open('kdla-drafts', 1); } catch (e) { resolve(); return; }
      req.onerror = function () { resolve(); };
      req.onsuccess = function () {
        var t = req.result.transaction('drafts', 'readwrite');
        ids.forEach(function (id) { t.objectStore('drafts').delete(id); });
        t.oncomplete = resolve; t.onerror = resolve;
      };
    });
  }

  document.addEventListener('submit', function (e) {
    var form = e.target;
    if (!form.matches || !form.matches('form[action="/logout"]') || !me || form.getAttribute('data-cleared')) return;
    e.preventDefault();
    draftsOf(me).then(function (rows) {
      if (rows.length && !form.getAttribute('data-confirmed')) {
        var main = document.getElementById('main');
        var box = document.getElementById('drafts-logout');
        if (!box && main) {
          box = document.createElement('div');
          box.id = 'drafts-logout';
          box.className = 'alert alert-warning d-flex flex-wrap align-items-center gap-2';
          box.setAttribute('role', 'alert');
          var msg = document.createElement('span');
          msg.textContent = 'You have ' + rows.length + ' unsent offline draft' + (rows.length === 1 ? '' : 's') + ' on this computer. Logging out deletes ' + (rows.length === 1 ? 'it' : 'them') + '.';
          var open = document.createElement('a'); open.className = 'btn btn-sm btn-primary'; open.href = '/drafts'; open.textContent = 'Send them first';
          var go = document.createElement('button'); go.type = 'button'; go.className = 'btn btn-sm btn-outline-danger'; go.textContent = 'Log out and delete them';
          go.addEventListener('click', function () { form.setAttribute('data-confirmed', '1'); form.requestSubmit(); });
          box.appendChild(msg); box.appendChild(open); box.appendChild(go);
          main.insertBefore(box, main.firstChild);
          window.scrollTo(0, 0);
        }
        return;
      }
      wipe(rows.map(function (d) { return d.id; })).then(function () {
        if ('serviceWorker' in navigator && navigator.serviceWorker.controller) navigator.serviceWorker.controller.postMessage({ type: 'drafts-off' });
        try { localStorage.removeItem('kdla-drafts-kept'); } catch (err) { /* ignore */ }
        form.setAttribute('data-cleared', '1');
        form.submit();
      });
    });
  });
}());

// ---------- Case form: the title is made from the client and the other party ----------
(function () {
  var box = document.querySelector('[data-case-title]');
  if (!box) return;
  var input = box.querySelector('#heading');
  var reset = box.querySelector('[data-title-reset]');
  var auto;
  function names(list) {
    return Array.prototype.map.call(document.querySelectorAll('#' + list + ' input:checked'), function (b) {
      var label = document.querySelector('label[for="' + b.id + '"]');
      return label ? label.textContent.replace(/\s*\([^)]*\)\s*$/, '').trim() : '';
    }).filter(Boolean);
  }
  function join(n) {
    if (n.length <= 1) return n[0] || '';
    if (n.length === 2) return n[0] + ' and ' + n[1];
    return n[0] + ' and ' + (n.length - 1) + ' others';
  }
  function title() {
    var a = join(names('clientIds-list'));
    var b = join(names('defendantIds-list'));
    return (b ? a + ' vs ' + b : a).slice(0, 300);
  }
  function fill() { if (auto) input.value = title(); if (reset) reset.hidden = auto || !title(); }
  ['clientIds-list', 'defendantIds-list'].forEach(function (id) {
    var list = document.getElementById(id);
    if (list) list.addEventListener('change', fill);
  });
  input.addEventListener('input', function () { auto = input.value.trim() === ''; if (reset) reset.hidden = auto || !title(); });
  if (reset) reset.addEventListener('click', function () { auto = true; fill(); input.focus(); });
  // Kept up to date while it is empty or still the generated title; a title typed by hand is left alone.
  auto = !input.value.trim() || input.value === title();
  fill();
}());

// ---------- Notifications page: register this device for alerts about new cases ----------
(function () {
  var root = document.querySelector('[data-push]');
  if (!root) return;
  var state = root.querySelector('[data-push-state]');
  var onBtn = root.querySelector('[data-push-on]');
  var offBtn = root.querySelector('[data-push-off]');
  var csrf = root.getAttribute('data-csrf');
  function show(sel) { var el = root.querySelector(sel); if (el) el.hidden = false; }
  function say(t) { state.textContent = t; }
  var ua = navigator.userAgent;
  var ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    say('Notifications are not available here.');
    show(ios && !standalone ? '[data-push-ios]' : '[data-push-unsupported]');
    return;
  }
  function keyBytes(b64) {
    var pad = '='.repeat((4 - (b64.length % 4)) % 4);
    var raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
    return out;
  }
  function device() {
    var os = /Android/.test(ua) ? 'Android phone' : ios ? 'iPhone or iPad' : /Windows/.test(ua) ? 'Windows computer' : /Mac/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux computer' : 'Device';
    var br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
    return os + (br ? ', ' + br : '') + (standalone ? ' (app)' : '');
  }
  function post(url, body) {
    return fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-csrf-token': csrf }, body: JSON.stringify(body) })
      .then(function (r) { if (!r.ok) throw new Error('refused'); return r.json(); });
  }
  function markThis(sub) {
    root.querySelectorAll('[data-endpoint]').forEach(function (li) {
      var tag = li.querySelector('[data-this-device]');
      if (tag) tag.hidden = !sub || li.getAttribute('data-endpoint') !== sub.endpoint;
    });
  }
  function refresh() {
    navigator.serviceWorker.ready.then(function (reg) { return reg.pushManager.getSubscription(); }).then(function (sub) {
      onBtn.hidden = true; offBtn.hidden = true;
      if (Notification.permission === 'denied') { say('Notifications are blocked on this device.'); show('[data-push-blocked]'); return; }
      if (sub) {
        say('Notifications are on for this device.');
        offBtn.hidden = false;
        // Keep the server's copy in step (it may have been removed, or the browser renewed it).
        post('/account/push/subscribe', { subscription: sub.toJSON(), device: device() }).catch(function () { return null; });
      } else {
        say(ios && !standalone ? 'Open the installed app to turn on notifications on this iPhone or iPad.' : 'Notifications are off for this device.');
        if (ios && !standalone) show('[data-push-ios]'); else onBtn.hidden = false;
      }
      markThis(sub);
    });
  }
  onBtn.addEventListener('click', function () {
    onBtn.disabled = true;
    Notification.requestPermission().then(function (perm) {
      if (perm !== 'granted') { onBtn.disabled = false; refresh(); return null; }
      return navigator.serviceWorker.ready
        .then(function (reg) { return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(root.getAttribute('data-key')) }); })
        .then(function (sub) { return post('/account/push/subscribe', { subscription: sub.toJSON(), device: device() }); })
        .then(function () { window.location.reload(); });
    }).catch(function () { onBtn.disabled = false; say('Notifications could not be turned on. Reload the page and try again.'); });
  });
  offBtn.addEventListener('click', function () {
    offBtn.disabled = true;
    navigator.serviceWorker.ready.then(function (reg) { return reg.pushManager.getSubscription(); }).then(function (sub) {
      if (!sub) return null;
      var endpoint = sub.endpoint;
      return sub.unsubscribe().then(function () { return post('/account/push/unsubscribe', { endpoint: endpoint }); });
    }).then(function () { window.location.reload(); }).catch(function () { offBtn.disabled = false; });
  });
  refresh();
}());

// ---------- Back and forward one step ----------
// Back goes to the previous page of this app. When there is none (opened from a notification, a link or a
// new window), it goes up instead: to the page named in the breadcrumb, else the dashboard. Forward shows
// only when there is a page to go forward to: after Back, until the person goes somewhere new.
(function () {
  var KEY = 'kdla-can-forward';
  var fwd = document.querySelector('[data-forward]');
  function store(v) { try { if (v) sessionStorage.setItem(KEY, '1'); else sessionStorage.removeItem(KEY); } catch (e) { /* ignore */ } }
  function stored() { try { return sessionStorage.getItem(KEY) === '1'; } catch (e) { return false; } }
  function canForward() {
    if (window.navigation && typeof window.navigation.canGoForward === 'boolean') return window.navigation.canGoForward;
    return stored();
  }
  function refresh() { if (fwd) fwd.hidden = !canForward(); }
  if (fwd) {
    fwd.addEventListener('click', function () { store(false); window.history.forward(); });
    // A link followed or a form sent starts a new path: there is nothing ahead any more.
    document.addEventListener('click', function (e) {
      var a = e.target.closest && e.target.closest('a[href]');
      if (a && !a.target && !e.defaultPrevented && a.origin === window.location.origin) store(false);
    });
    document.addEventListener('submit', function () { store(false); });
    window.addEventListener('pageshow', refresh);
    if (window.navigation && window.navigation.addEventListener) window.navigation.addEventListener('currententrychange', refresh);
    refresh();
  }
  var btn = document.querySelector('[data-back]');
  if (!btn) return;
  function cameFromHere() {
    try { return document.referrer && new URL(document.referrer).origin === window.location.origin && window.history.length > 1; } catch (e) { return false; }
  }
  function upwards() {
    var crumbs = document.querySelectorAll('.crumbs a');
    return crumbs.length ? crumbs[crumbs.length - 1].getAttribute('href') : '/';
  }
  btn.addEventListener('click', function () {
    if (cameFromHere()) { store(true); window.history.back(); } else window.location.href = upwards();
  });
}());
