// scuffed_perms/perms.js: the staff pages - /scuffed_perms/ (Scuffed role lists) and /announcements/ (each
// world's spawn announcements). ADMINS ONLY. Each page has only its own panels; the script skips the rest.
//
// Signing in is the same player account as the games and chat (games-social.js runs on this page too, so the
// profile, friends and notifications dock work here as well). "Admin" means admin or above on the moderation
// panel (/moderation.html): admin, developer, or the baloneys master login.
//
// The page never touches GitHub itself. It asks the scuffed-perms Worker (scuffed_perms/worker/), which checks
// the caller's staff level with Supabase on EVERY request and refuses anyone below admin, then reads or commits
// the lists with its own GitHub token. Hiding the editor below is only convenience; the Worker is the lock.
//
// One save = one commit with every changed list and a rebuilt all.txt (built by the Worker). If someone else
// changed a list you edited since you opened the page, the save stops and asks you to reload.
(function () {
  'use strict';

  var WORKER = 'https://scuffed-perms.seanboyle20126.workers.dev';
  var RAW_BUNDLE = 'https://kanaris-beans.com/scuffed_perms/roles/all.txt';   // what the world downloads
  var REPO_DIR = 'https://github.com/Scuffed-VRChat/baloneys.github.io/tree/main/scuffed_perms/roles';
  var MOD_TOKEN_KEY = 'balcade-mod-token';   // same key /moderation.html uses for the master session (this tab only)
  var MAIN = document.querySelector('main');
  var MIN_LEVEL = Number(MAIN && MAIN.getAttribute('data-min-level')) || 3;   // 2 moderator, 3 admin
  var ROLE_WORD = MIN_LEVEL >= 3 ? 'admin' : 'moderator';
  var JOB = (MAIN && MAIN.getAttribute('data-job')) || 'edit roles';
  var LEVEL_NAMES = { 2: 'Moderator', 3: 'Admin', 4: 'Developer', 5: 'Master' };

  // Friendly names, in the order the world checks them (top wins). Unknown files show after these.
  var KNOWN = [
    ['devs.txt', 'Dev'], ['com lead', 'Com Lead'], ['mod.txt', 'Mod'], ['testers.txt', 'Tester'],
    ['groupowners.txt', 'Group Owner'], ['djs.txt', 'Event DJ'], ['premiums.txt', 'Prem']
  ];

  var client = null;     // the Supabase client games-social.js signed in with
  var modToken = null;
  var me = null;         // { level, actor } once let in
  var roles = [];        // { file, label, sha, entries: [{text, comment}], added: {}, removed: {}, note }
  var busy = false;
  var canSave = true;    // false until the perms server has its GitHub token (view only)

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function status(id, text, kind) { var s = $(id); if (!s) return; s.textContent = text || ''; s.className = 'perms-status' + (kind ? ' is-' + kind : ''); }
  function lower(s) { return String(s).toLowerCase(); }
  function show(id, on) { var e = $(id); if (e) e.classList.toggle('hidden', !on); }
  function on(id, ev, fn) { var e = $(id); if (e) e.addEventListener(ev, fn); }
  function hasRoles() { return !!$('roleGrid'); }
  function hasAnnouncements() { return !!$('announcePanel'); }
  function readModToken() { try { return sessionStorage.getItem(MOD_TOKEN_KEY); } catch (e) { return null; } }
  function storeModToken(t) { try { if (t) sessionStorage.setItem(MOD_TOKEN_KEY, t); else sessionStorage.removeItem(MOD_TOKEN_KEY); } catch (e) { /* tab-only anyway */ } window.dispatchEvent(new Event('scuffed:staff-session')); }

  /* ---------- the Worker ---------- */

  function accessToken() {
    if (!client) return Promise.resolve('');
    return client.auth.getSession().then(function (r) { return r.data && r.data.session ? r.data.session.access_token : ''; });
  }

  function worker(path, body) {
    return accessToken().then(function (at) {
      var headers = {};
      if (at) headers.Authorization = 'Bearer ' + at;
      if (modToken) headers['X-Mod-Token'] = modToken;
      if (body) headers['Content-Type'] = 'application/json';
      return fetch(WORKER + path, { method: body ? 'POST' : 'GET', headers: headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' });
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (!r.ok) { var e = new Error(data.error || 'The perms server answered ' + r.status); e.status = r.status; throw e; }
        return data;
      });
    }, function (e) {
      if (e && e.status) throw e;
      throw new Error('Couldn\'t reach the perms server. Check your connection and try again.');
    });
  }

  /* ---------- your profile (the games' profile, editor and social menu) ---------- */

  function social() { return window.GameSocial; }
  function myProfile() { return social() && social().me ? social().me() : null; }

  // Your profile row in the access panel: banner, picture, styled name, staff role, level, badges.
  function paintCard() {
    var p = myProfile(), ui = social() && social().ui;
    var card = $('profileCard');
    show('profileCard', !!(p && ui));
    if (!p || !ui) return;
    card.style.background = '';
    $('cardAvatar').textContent = ''; $('cardLevel').textContent = ''; $('cardBadges').textContent = '';
    ui.bannerStyle(card, p);
    $('cardAvatar').appendChild(ui.avatarEl(p, 56));
    var nameBox = $('cardName'); nameBox.textContent = ''; nameBox.appendChild(ui.nameSpan(p));
    var staff = p.role && ui.roleNames ? ui.roleNames[p.role] : '';
    var role = $('cardRole');
    role.textContent = me ? (LEVEL_NAMES[me.level] || 'Staff') + ' · can ' + JOB : staff ? staff + ' · view only' : 'Player';
    role.className = 'perms-me-role' + (me ? ' is-admin' : '');
    $('cardLevel').appendChild(ui.levelBar(p));
    (p.badges || []).forEach(function (id) { $('cardBadges').appendChild(ui.badgeChip(id, true)); });
  }

  // The games' social menu (as in Tetris): profile, friends, points shop, and the games themselves.
  function buildSocialMenu() {
    var menu = $('socMenu');
    if (menu.childNodes.length) return;
    [['Profile', 'Banner, badges, level', function () { social().openProfile(); }],
      ['Friends', 'Requests and messages', function () { social().openFriends(); }],
      ['Points shop', 'Name styles and more', function () { social().openShop(); }],
      ['Play games', 'Tetris, Pong, Chess…', '/tetris']].forEach(function (x) {
      var b = typeof x[2] === 'string' ? el('a', 'soc-menu-card') : el('button', 'soc-menu-card');
      if (typeof x[2] === 'string') b.href = x[2]; else { b.type = 'button'; b.addEventListener('click', x[2]); }
      b.appendChild(el('strong', null, x[0]));
      b.appendChild(el('span', null, x[1]));
      menu.appendChild(b);
    });
  }

  // Name + picture, exactly like the Tetris online panel. With a profile, edits sync to it.
  var editorMounted = false;
  function mountEditor() {
    if (editorMounted || !window.Games || !window.Games.Profile) return;
    editorMounted = true;
    window.Games.Profile.mount($('profileEditor'), function (pr) {
      if (social() && social().localProfileChanged) social().localProfileChanged(pr);
      paintCard();
    });
  }

  // A new visitor makes their site profile here, the same row the games make.
  function createProfile() {
    var btn = $('createProfile');
    btn.disabled = true;
    status('createStatus', 'Creating your profile…');
    var pr = window.Games.Profile.get();
    var uid;
    client.rpc('tetris_me').then(function (r) { return r && !r.error && r.data ? r.data : null; }, function () { return null; }).then(function (id) {
      if (id) return id;
      return client.auth.getSession().then(function (r) { return r.data && r.data.session ? r.data.session.user.id : null; });
    }).then(function (id) {
      if (!id) throw new Error('No sign-in yet. Reload and try again.');
      uid = id;
      return client.from('tetris_profiles').insert({ id: uid, name: (pr.name || 'Player').slice(0, 16), avatar: pr.avatar || null, equipped: { banner: 'dusk' } }).select().single();
    }).then(function (r) {
      if (r.error && !/duplicate/i.test(r.error.message || '')) throw r.error;
      status('createStatus', 'Profile created.', 'good');
      // games-social.js picks the new profile up (the same signal /chat sends).
      window.dispatchEvent(new Event('chat:profile-created'));
      var t0 = Date.now();
      (function wait() {
        if (myProfile()) { btn.disabled = false; checkAccess(); return; }
        if (Date.now() - t0 > 8000) { btn.disabled = false; checkAccess(); return; }
        setTimeout(wait, 200);
      })();
    }).catch(function (e) {
      btn.disabled = false;
      status('createStatus', 'Couldn\'t create your profile: ' + (e.message || e), 'bad');
    });
  }

  /* ---------- access gate ---------- */

  function gate(state, text) {
    // state: checking | create | denied | admin | offline
    // create = this browser has no profile: the account setup is the first and only thing shown.
    var p = myProfile();
    var titles = { checking: 'Checking your access…', denied: (MIN_LEVEL >= 3 ? 'Admins' : 'Moderators') + ' only', admin: 'You’re in', offline: 'Can’t check your access' };
    $('accountTitle').textContent = titles[state] || '';
    $('accountText').textContent = {
      denied: 'Only players with the ' + ROLE_WORD + ' role (or higher) on the moderation panel can ' + JOB + '.',
      admin: me ? 'Signed in as ' + me.actor + ' · ' + (LEVEL_NAMES[me.level] || 'Staff') + '.' : ''
    }[state] || '';
    show('setup', state === 'create');
    show('hero', state !== 'create');
    show('gate', state !== 'create');
    if (hasAnnouncements()) {
      $('gate').classList.toggle('ann-signed', state === 'admin' && !modToken);
      renderAppPreview();
    }
    show('socMenu', !!p && (state === 'admin' || state === 'denied'));
    show('masterPanel', state === 'create' || state === 'denied');
    show('masterLogout', state === 'admin' && !!modToken);
    show('recheckRow', state === 'denied' || state === 'offline' || (state === 'admin' && !!modToken));
    show('recheck', state !== 'admin');
    show('roles', state === 'admin');
    show('worldPanel', state === 'admin');
    show('announcePanel', state === 'admin');
    if (state === 'admin' && hasAnnouncements() && !announce.started) {
      announce.started = true;
      if (location.hash === '#app') chooseWorld('app');
      else loadAnnouncements();
    }
    if (state !== 'admin' && hasRoles()) { $('roleGrid').textContent = ''; show('saveBar', false); }
    if (state === 'create') mountEditor(); else status('createStatus', '');
    if (p) buildSocialMenu();
    paintCard();
    status('gateStatus', text || '', state === 'offline' ? 'bad' : '');
    show('gateStatus', !!text);   // after status(), which resets the class list
  }

  function waitForClient(timeoutMs) {
    return new Promise(function (resolve) {
      var t0 = Date.now();
      (function poll() {
        var c = window.GameSocial && window.GameSocial.client && window.GameSocial.client();
        if (c) return resolve(c);
        if (Date.now() - t0 > timeoutMs) return resolve(null);
        setTimeout(poll, 150);
      })();
    });
  }

  function checkAccess() {
    gate('checking');
    return client.rpc('mod_me', { token: modToken }).then(function (r) {
      if (r.error) throw r.error;
      var level = r.data && r.data.level || 0;
      if (level >= MIN_LEVEL) {
        me = { level: level, actor: r.data.actor };
        gate('admin');
        // Back in with unsaved edits (e.g. after "Check again"): show them rather than reload over them.
        if (!hasRoles()) return;
        if (changedRoles().length) { render(); status('loadStatus', 'Your unsaved changes are still here.'); return; }
        return load();
      }
      me = null;
      if (modToken) { modToken = null; storeModToken(null); }   // an expired master session
      gate(myProfile() ? 'denied' : 'create');
    }).catch(function (e) {
      gate('offline', 'Couldn\'t check your access: ' + (e.message || e));
    });
  }

  /* ---------- role files ---------- */

  function splitLines(text) {
    return String(text || '').replace(/\r/g, '').split('\n').filter(function (l) { return !/^\s*$/.test(l); });
  }

  function makeRole(name, sha, text) {
    var key = lower(name), label = null, rank = KNOWN.length;
    for (var i = 0; i < KNOWN.length; i++) if (KNOWN[i][0] === key) { label = KNOWN[i][1]; rank = i; }
    if (!label) label = name.replace(/\.txt$/i, '');
    return {
      file: name, label: label, rank: rank, sha: sha,
      entries: splitLines(text).map(function (l) { var t = l.trim(); return { text: t, comment: t.charAt(0) === '#' || t.indexOf('//') === 0 }; }),
      added: {}, removed: {}, note: '', noteBad: false
    };
  }

  function names(role) { return role.entries.filter(function (e) { return !e.comment; }).map(function (e) { return e.text; }); }
  function hasName(role, name) { return names(role).some(function (n) { return lower(n) === lower(name); }); }
  function finalNames(role) {
    var out = names(role).filter(function (n) { return !role.removed[lower(n)]; });
    Object.keys(role.added).forEach(function (k) { out.push(role.added[k]); });
    return out;
  }
  function isChanged(role) { return Object.keys(role.added).length > 0 || Object.keys(role.removed).length > 0; }
  function changedRoles() { return roles.filter(isChanged); }

  /* ---------- editing ---------- */

  function problemWith(name) {
    if (!name) return 'Type a display name first.';
    if (name.length > 64) return 'That name is too long (64 characters at most).';
    if (name.indexOf(',') >= 0) return 'Names can\'t contain commas (the world reads a comma as "next name").';
    if (name.charAt(0) === '#' || name.indexOf('//') === 0) return 'Names can\'t start with # or // (the world treats those lines as comments).';
    if (name.indexOf('### FILE:') === 0) return 'That name is reserved.';
    return '';
  }

  function addNames(role, raw) {
    var list = String(raw).split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean);
    var added = 0, skipped = [];
    for (var i = 0; i < list.length; i++) {
      var n = list[i], k = lower(n), problem = problemWith(n);
      if (problem) { role.note = problem; role.noteBad = true; render(); return false; }
      if (role.removed[k]) { delete role.removed[k]; added++; continue; }     // was marked for removal: just keep it
      if (role.added[k] || hasName(role, n)) { skipped.push(n); continue; }
      role.added[k] = n; added++;
    }
    role.note = skipped.length ? 'Already on the list: ' + skipped.join(', ') : '';
    role.noteBad = false;
    render();
    return true;
  }

  function toggleRemove(role, name) {
    var k = lower(name);
    if (role.added[k]) delete role.added[k];
    else if (role.removed[k]) delete role.removed[k];
    else role.removed[k] = true;
    render();
  }

  /* ---------- rendering ---------- */

  function chip(role, name, kind, query) {
    var c = el('span', 'perms-chip' + (kind ? ' is-' + kind : ''));
    c.appendChild(el('span', null, name));
    if (query) c.classList.add(lower(name).indexOf(query) >= 0 ? 'is-hit' : 'is-dim');
    var b = el('button', null, kind === 'removed' ? '↺' : '×');
    b.type = 'button';
    b.title = kind === 'removed' ? 'Keep ' + name : kind === 'added' ? 'Don\'t add ' + name : 'Remove ' + name;
    b.setAttribute('aria-label', b.title);
    b.addEventListener('click', function () { toggleRemove(role, name); });
    c.appendChild(b);
    return c;
  }

  function render() {
    var grid = $('roleGrid');
    grid.textContent = '';
    var query = lower($('search').value.trim());
    roles.forEach(function (role) {
      var card = el('article', 'perms-role' + (isChanged(role) ? ' is-changed' : ''));
      var head = el('div', 'perms-role-head');
      var title = el('div');
      title.appendChild(el('div', 'perms-role-name', role.label));
      title.appendChild(el('div', 'perms-role-file', role.file));
      head.appendChild(title);
      var count = finalNames(role).length;
      head.appendChild(el('div', 'perms-role-count', count + (count === 1 ? ' player' : ' players')));
      card.appendChild(head);

      var chips = el('div', 'perms-chips');
      names(role).forEach(function (n) { chips.appendChild(chip(role, n, role.removed[lower(n)] ? 'removed' : '', query)); });
      Object.keys(role.added).forEach(function (k) { chips.appendChild(chip(role, role.added[k], 'added', query)); });
      if (!chips.childNodes.length) chips.appendChild(el('span', 'perms-empty', 'Nobody yet'));
      card.appendChild(chips);

      var form = el('form', 'perms-row');
      var input = el('input', 'perms-input');
      input.placeholder = 'Add a VRChat display name';
      input.setAttribute('aria-label', 'Add a player to ' + role.label);
      input.setAttribute('data-role-input', role.file);
      input.autocomplete = 'off';
      var add = el('button', 'btn btn-sm btn-primary', 'Add'); add.type = 'submit';
      form.appendChild(input); form.appendChild(add);
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        var keep = input.value;
        var ok = addNames(role, keep);
        var box = document.querySelector('[data-role-input="' + CSS.escape(role.file) + '"]');
        if (box) { if (!ok) box.value = keep; box.focus(); }   // a bad name stays in the box to fix
      });
      card.appendChild(form);
      card.appendChild(el('p', 'perms-status' + (role.note && role.noteBad ? ' is-bad' : ''), role.note || ''));
      if (isChanged(role)) {
        var undo = el('button', 'btn btn-sm btn-outline', 'Undo changes to ' + role.label); undo.type = 'button';
        undo.addEventListener('click', function () { role.added = {}; role.removed = {}; role.note = ''; render(); });
        card.appendChild(undo);
      }
      grid.appendChild(card);
    });
    renderSaveBar();
  }

  function summary() {
    return changedRoles().map(function (role) {
      var parts = [];
      Object.keys(role.added).forEach(function (k) { parts.push('+' + role.added[k]); });
      names(role).forEach(function (n) { if (role.removed[lower(n)]) parts.push('-' + n); });
      return role.label + ' ' + parts.join(' ');
    });
  }

  function renderSaveBar() {
    var changed = changedRoles();
    show('saveBar', changed.length > 0);
    $('saveSummary').textContent = changed.length ? summary().join(' · ') : '';
  }

  /* ---------- load / save ---------- */

  function load(doneMessage) {
    if (busy || !me) return Promise.resolve();
    if (typeof doneMessage !== 'string') doneMessage = '';
    if (!doneMessage && changedRoles().length && !confirm('Reloading throws away your unsaved changes. Reload anyway?')) return Promise.resolve();
    busy = true;
    status('loadStatus', 'Loading the lists…');
    return worker('/lists').then(function (data) {
      roles = (data.files || []).map(function (f) { return makeRole(f.name, f.sha, f.text); });
      canSave = data.canSave !== false;
      show('viewOnly', !canSave);
      roles.sort(function (a, b) { return a.rank - b.rank || (lower(a.file) < lower(b.file) ? -1 : 1); });
      status('loadStatus', doneMessage || 'Loaded ' + roles.length + ' role lists.', 'good');
      render();
    }).catch(function (e) {
      if (e.status === 401 || e.status === 403) { me = null; checkAccess(); return; }
      status('loadStatus', 'Couldn\'t load the lists: ' + e.message, 'bad');
    }).then(function () { busy = false; });
  }

  function save() {
    if (busy || !me) return;
    var changed = changedRoles();
    if (!changed.length) return;
    if (!canSave) {
      status('saveStatus', 'Not saved: saving isn’t switched on yet (the perms server still needs its GitHub token). Your changes are still here.', 'bad');
      return;
    }
    busy = true;
    $('saveBtn').disabled = true;
    status('saveStatus', 'Saving…');
    var changes = {};
    changed.forEach(function (r) { changes[r.file] = { sha: r.sha, names: finalNames(r) }; });
    var what = 'Permissions: ' + changed.map(function (r) { return r.label || r.file; }).join(', ');
    worker('/save', { changes: changes }).then(function (res) {
      busy = false;
      $('saveBtn').disabled = false;
      status('saveStatus', '');
      // follow the commit until kanaris-beans.com serves it (the corner watcher, scuffed_dev/deploy.js)
      if (res.commit && window.ScuffedDeploy) window.ScuffedDeploy.watch({ commit: res.commit, live: res.live, label: what });
      roles.forEach(function (r) { r.added = {}; r.removed = {}; r.note = ''; });
      return load(res.commit
        ? 'Saved (' + res.commit.slice(0, 7) + '). The world picks it up at its next role refresh, usually within 5–10 minutes.'
        : 'Nothing to save: the lists already matched.');
    }).catch(function (e) {
      busy = false;
      $('saveBtn').disabled = false;
      if (e.status === 401 || e.status === 403) { status('saveStatus', 'Not saved: ' + e.message, 'bad'); checkAccess(); return; }
      status('saveStatus', 'Not saved: ' + e.message, 'bad');
      // your changes are still on the page, so a retry sends them again as they are now
      if (window.ScuffedDeploy) window.ScuffedDeploy.saveFailed({ label: what, error: e, retry: save });
    });
  }

  /* ---------- spawn announcements (Scuffed or Straya) ---------- */
  // One file per world (<world>/announcements.txt). Two boxes on the page: the board text, and lobby
  // notifications. A notification is a line starting with [notifier] in the file; the board skips those
  // lines and pops each new one up for the whole lobby once. The page adds/strips the prefix.

  var WORLD_NAMES = { scuffed: 'Scuffed', straya: 'Straya' };
  var NOTIFIER = '[notifier]';
  var announce = { world: 'scuffed', destination: 'scuffed', sha: '', original: null, ready: false,
    busy: false, started: false, stamps: {}, drafts: {} };
  var sendingApp = false;
  // Each notification is saved as "[notifier] @<UTC time> text", e.g. "[notifier] @2026-11-20T08:15:00Z Karaoke in 10!".
  // The world pops it up when the board reads it within 10 minutes of that time. Text you leave alone keeps its time.
  function nowUtc() { return new Date().toISOString().slice(0, 19) + 'Z'; }   // UTC+0, to the second
  function unstamp(note) { var m = /^@(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\s+([\s\S]*)$/.exec(note); return m ? { at: m[1], text: m[2].trim() } : { at: "", text: note }; }

  function isNote(line) { return line.trim().toLowerCase().indexOf(NOTIFIER) === 0; }

  // file text -> { board, notes } for the two boxes
  function splitAnnouncements(text) {
    var board = [], notes = [];
    String(text || '').replace(/\r/g, '').split('\n').forEach(function (line) {
      if (isNote(line)) {
        var n = unstamp(line.trim().slice(NOTIFIER.length).trim());
        if (n.text) { notes.push(n.text); if (n.at) announce.stamps[n.text] = n.at; }
      }
      else board.push(line);
    });
    while (board.length && board[board.length - 1].trim() === '') board.pop();
    return { board: board.join('\n'), notes: notes.join('\n') };
  }

  // the two boxes -> file text: the board text, then one [notifier] line per notification
  function composeAnnouncements() {
    var board = $('announceText').value.replace(/\r/g, '').split('\n').filter(function (l) { return !isNote(l); }).join('\n').replace(/\s+$/, '');
    var notes = $('announceNotes').value.replace(/\r/g, '').split('\n').map(function (n) {
      n = n.trim();
      return isNote(n) ? n.slice(NOTIFIER.length).trim() : n;   // someone typed the prefix anyway
    }).filter(Boolean);
    var lines = board ? [board] : [];
    var now = nowUtc();
    if (notes.length) { if (board) lines.push(''); notes.forEach(function (n) { n = unstamp(n).text; lines.push(NOTIFIER + ' @' + (announce.stamps[n] || now) + ' ' + n); }); }
    return lines.length ? lines.join('\n') + '\n' : '';
  }

  function announceDirty() {
    return !!announce.original && ($('announceText').value !== announce.original.board || $('announceNotes').value !== announce.original.notes);
  }

  function hasAnnouncementDrafts() {
    if (!hasAnnouncements()) return false;
    return announceDirty() || Object.keys(announce.drafts).some(function (world) {
      var d = announce.drafts[world];
      return world !== announce.world && d.original && (d.board !== d.original.board || d.notes !== d.original.notes);
    }) || !!($('annAppTitle').value.trim() || $('annAppText').value.trim());
  }

  function paintWorld() {
    document.querySelectorAll('#announcePanel [data-world]').forEach(function (b) {
      var world = b.getAttribute('data-world');
      b.setAttribute('aria-pressed', String(world === announce.destination));
      b.disabled = announce.busy && world !== 'app' && world !== announce.world;
    });
    show('annWorld', announce.destination !== 'app');
    show('annApp', announce.destination === 'app');
    $('announceSave').textContent = 'Save ' + WORLD_NAMES[announce.world];
    $('announceWorldName').textContent = WORLD_NAMES[announce.world];
    $('announceSave').disabled = announce.busy || !announce.ready;
    $('announceReload').disabled = announce.busy;
    $('announceText').disabled = $('announceNotes').disabled = announce.busy || !announce.original;
  }

  function loadAnnouncements(message) {
    if (announce.busy || !me) return;
    announce.busy = true;
    paintWorld();
    status('announceStatus', 'Loading ' + WORLD_NAMES[announce.world] + '…');
    worker('/announcements?world=' + announce.world).then(function (data) {
      announce.sha = data.sha;
      announce.stamps = {};
      var parts = splitAnnouncements(data.text);
      $('announceText').value = parts.board;
      $('announceNotes').value = parts.notes;
      announce.original = parts;
      announce.ready = true;
      status('announceStatus', message || (data.exists ? '' : 'This world’s board is empty.'), message ? 'good' : '');
    }).catch(function (e) {
      announce.ready = false;
      status('announceStatus', 'Couldn’t load the announcements: ' + e.message, 'bad');
    }).finally(function () { announce.busy = false; paintWorld(); });
  }

  function saveAnnouncements() {
    if (announce.busy || !me || !announce.ready) return;
    if (!announceDirty()) { status('announceStatus', 'Nothing changed.'); return; }
    announce.busy = true;
    paintWorld();
    status('announceStatus', 'Saving…');
    var what = WORLD_NAMES[announce.world] + ' announcements';
    worker('/announcements', { world: announce.world, text: composeAnnouncements(), sha: announce.sha }).then(function (res) {
      announce.busy = false;
      if (res.commit && window.ScuffedDeploy) window.ScuffedDeploy.watch({ commit: res.commit, live: res.live, label: what });
      loadAnnouncements(res.commit ? 'Saved. Allow about 15 minutes for the world to update.' : 'The world already has this text.');
    }).catch(function (e) {
      announce.busy = false;
      paintWorld();
      status('announceStatus', 'Not saved: ' + e.message, 'bad');
      if (e.status === 401 || e.status === 403) { checkAccess(); return; }
      if (window.ScuffedDeploy) window.ScuffedDeploy.saveFailed({ label: what, error: e, retry: saveAnnouncements });
    });
  }

  function chooseWorld(world) {
    if (world === announce.destination || (announce.busy && world !== 'app')) return;
    announce.destination = world;
    if (world === 'app') { paintWorld(); return; }
    if (world !== announce.world) {
      if (announce.original) announce.drafts[announce.world] = {
        board: $('announceText').value, notes: $('announceNotes').value, original: announce.original,
        sha: announce.sha, stamps: announce.stamps, ready: announce.ready
      };
      announce.world = world;
      var draft = announce.drafts[world];
      announce.sha = draft ? draft.sha : '';
      announce.stamps = draft ? draft.stamps : {};
      announce.original = draft ? draft.original : null;
      announce.ready = draft ? draft.ready : false;
      $('announceText').value = draft ? draft.board : '';
      $('announceNotes').value = draft ? draft.notes : '';
      status('announceStatus', '');
    }
    if (!announce.original) loadAnnouncements();
    else paintWorld();
  }

  function appDraft() {
    return { title: $('annAppTitle').value.trim(), text: $('annAppText').value.trim() };
  }

  function renderAppPreview() {
    var draft = appDraft();
    $('annPreviewTitle').textContent = draft.title || 'scuffed_dev announcement';
    $('annPreviewText').textContent = draft.text || 'Your message will appear here.';
    $('annPreviewBy').textContent = me ? '— ' + me.actor : '';
  }

  function reviewAppAnnouncement(e) {
    e.preventDefault();
    if (!me || sendingApp) return;
    var draft = appDraft();
    if (!draft.text) { status('annAppStatus', 'Write the announcement first.', 'bad'); $('annAppText').focus(); return; }
    var dialog = $('annAppConfirm');
    $('annConfirmTitle').textContent = draft.title || 'scuffed_dev announcement';
    $('annConfirmText').textContent = draft.text + '\n\n— ' + me.actor;
    dialog.returnValue = '';
    dialog.showModal();
  }

  function sendAppAnnouncement() {
    if ($('annAppConfirm').returnValue !== 'send' || !me || sendingApp) return;
    var draft = appDraft();
    if (!draft.text) return;
    sendingApp = true;
    $('annAppReview').disabled = $('annAppTitle').disabled = $('annAppText').disabled = true;
    status('annAppStatus', 'Sending…');
    worker('/announcements/app', draft).then(function (result) {
      $('annAppTitle').value = $('annAppText').value = '';
      renderAppPreview();
      var sent = Number(result.sent) || 0;
      status('annAppStatus', 'Published to the staff Inbox. ' + (sent === 1 ? '1 phone alerted.' : sent + ' phones alerted.'), 'good');
      window.dispatchEvent(new Event('scuffed:announcements-sent'));
    }).catch(function (e) {
      status('annAppStatus', 'Not sent: ' + e.message, 'bad');
      if (e.status === 401 || e.status === 403) checkAccess();
    }).finally(function () {
      sendingApp = false;
      $('annAppReview').disabled = $('annAppTitle').disabled = $('annAppText').disabled = false;
    });
  }

  /* ---------- boot ---------- */

  function boot() {
    if ($('bundleUrl')) $('bundleUrl').textContent = RAW_BUNDLE;
    if ($('repoLink')) $('repoLink').href = REPO_DIR;
    on('reload', 'click', function () { load(); });
    on('search', 'input', render);
    on('saveBtn', 'click', save);
    on('discard', 'click', function () {
      if (!confirm('Throw away every unsaved change?')) return;
      roles.forEach(function (r) { r.added = {}; r.removed = {}; r.note = ''; });
      render();
    });
    on('copyUrl', 'click', function () {
      navigator.clipboard.writeText(RAW_BUNDLE).then(function () { $('copyUrl').textContent = 'Copied'; setTimeout(function () { $('copyUrl').textContent = 'Copy'; }, 1500); });
    });
    on('masterLogin', 'submit', function (e) {
      e.preventDefault();
      if (!client) return;
      status('masterStatus', 'Checking…');
      client.rpc('mod_master_login', { username: $('mUser').value, password: $('mPass').value }).then(function (r) {
        $('mPass').value = '';
        if (r.error) return status('masterStatus', r.error.message, 'bad');
        modToken = r.data; storeModToken(modToken);
        status('masterStatus', '');
        checkAccess();
      });
    });
    on('masterLogout', 'click', function () {
      if (changedRoles().length && !confirm('Logging out throws away your unsaved changes. Log out anyway?')) return;
      var t = modToken;
      modToken = null; storeModToken(null);
      (t && client ? client.rpc('mod_logout', { token: t }) : Promise.resolve()).then(checkAccess);
    });
    on('recheck', 'click', checkAccess);
    document.querySelectorAll('#announcePanel [data-world]').forEach(function (b) { b.addEventListener('click', function () { chooseWorld(b.getAttribute('data-world')); }); });
    on('annAppForm', 'submit', reviewAppAnnouncement);
    on('annAppConfirm', 'close', sendAppAnnouncement);
    on('annAppTitle', 'input', renderAppPreview);
    on('annAppText', 'input', renderAppPreview);
    on('announceSave', 'click', saveAnnouncements);
    on('announceReload', 'click', function () { if (!announceDirty() || confirm('Throw away your unsaved announcement changes?')) loadAnnouncements(); });
    on('createProfile', 'click', createProfile);
    window.addEventListener('beforeunload', function (e) { if (changedRoles().length || hasAnnouncementDrafts()) { e.preventDefault(); e.returnValue = ''; } });

    modToken = readModToken();
    gate('checking');
    if (!window.GameSocial || !window.GameSocial.enabled) return gate('offline', 'The site\'s player accounts are switched off on this copy of the site.');
    waitForClient(15000).then(function (c) {
      if (!c) return gate('offline', 'Couldn\'t reach the player account service. Reload to try again.');
      client = c;
      // A player who has a profile is fully signed in once games-social.js says so; give it a moment.
      // If the profile turns up after the fallback check, check again (unless we're already in).
      var checked = false;
      window.GameSocial.ready(function () { checked = true; if (!me) checkAccess(); });
      setTimeout(function () { if (!checked) { checked = true; checkAccess(); } }, 2500);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
