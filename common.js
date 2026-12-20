/* 빵이냐 칼이냐 — 공통 모듈 (DB 연결, 점수 계산, 아이콘) */
(function () {
  'use strict';

  const ROUNDS = 7;          // 한 게임의 판 수 (참가자에게는 숨김)
  const CHOOSE_MS = 20000;   // 선택 제한 시간
  const REVEAL_MS = 4000;    // 결과 공개 후 다음 판까지
  const FILL_GRACE_MS = 4000;// 상대가 응답이 없을 때 대신 채워 주는 여유 시간
  const MAX_GAMES = 5;
  const PAY = { bread: { bread: 10, knife: 0 }, knife: { bread: 15, knife: 5 } };

  /* ---------------- DB 어댑터 ---------------- */
  function hasFirebase() {
    const c = window.FIREBASE_CONFIG;
    return !!(c && c.databaseURL && /^https:\/\//.test(c.databaseURL) && window.firebase);
  }

  function makeFirebaseDB() {
    const app = firebase.apps.length ? firebase.app() : firebase.initializeApp(window.FIREBASE_CONFIG);
    const db = app.database();
    let offset = 0;
    db.ref('.info/serverTimeOffset').on('value', s => { offset = s.val() || 0; });
    let connected = true;
    const connCbs = [];
    db.ref('.info/connected').on('value', s => { connected = !!s.val(); connCbs.forEach(f => f(connected)); });
    return {
      mode: 'firebase',
      now: () => Date.now() + offset,
      on(path, cb) {
        const ref = db.ref(path);
        const h = s => cb(s.val());
        ref.on('value', h);
        return () => ref.off('value', h);
      },
      get: path => db.ref(path).get().then(s => s.val()),
      set: (path, v) => db.ref(path).set(v),
      update: (path, obj) => db.ref(path).update(obj),
      remove: path => db.ref(path).remove(),
      txn: (path, fn) => db.ref(path).transaction(fn).then(r => ({ committed: r.committed, value: r.snapshot.val() })),
      onConnection(cb) { connCbs.push(cb); cb(connected); }
    };
  }

  function makeLocalDB() {
    const KEY = 'bk_local_db';
    const read = () => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { return {}; } };
    const parts = p => p.split('/').filter(Boolean);
    const getAt = (tree, p) => { let n = tree; for (const k of parts(p)) { if (n == null || typeof n !== 'object') return null; n = n[k]; } return n === undefined ? null : n; };
    const clean = v => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
    function setAt(tree, p, v) {
      const ks = parts(p); let n = tree;
      for (let i = 0; i < ks.length - 1; i++) { if (n[ks[i]] == null || typeof n[ks[i]] !== 'object') n[ks[i]] = {}; n = n[ks[i]]; }
      const last = ks[ks.length - 1];
      if (v === null || v === undefined) delete n[last]; else n[last] = clean(v);
    }
    const listeners = new Set();
    let bc = null; try { bc = new BroadcastChannel('bk_local'); } catch (e) {}
    function notify() {
      const tree = read();
      listeners.forEach(l => {
        const v = getAt(tree, l.path); const s = JSON.stringify(v);
        if (s !== l.last) { l.last = s; l.cb(clean(v)); }
      });
    }
    function write(mut) { const t = read(); mut(t); localStorage.setItem(KEY, JSON.stringify(t)); notify(); if (bc) bc.postMessage(1); }
    window.addEventListener('storage', e => { if (e.key === KEY) notify(); });
    if (bc) bc.onmessage = notify;
    return {
      mode: 'local',
      now: () => Date.now(),
      on(path, cb) {
        const l = { path, cb, last: undefined }; listeners.add(l);
        setTimeout(() => { const v = getAt(read(), path); l.last = JSON.stringify(v); cb(clean(v)); }, 0);
        return () => listeners.delete(l);
      },
      get: path => Promise.resolve(clean(getAt(read(), path))),
      set: (path, v) => { write(t => setAt(t, path, v)); return Promise.resolve(); },
      update: (path, obj) => { write(t => { for (const k in obj) setAt(t, path + '/' + k, obj[k]); }); return Promise.resolve(); },
      remove: path => { write(t => setAt(t, path, null)); return Promise.resolve(); },
      txn(path, fn) {
        let res;
        write(t => {
          const cur = clean(getAt(t, path));
          const nv = fn(cur);
          if (nv === undefined) res = { committed: false, value: cur };
          else { setAt(t, path, nv); res = { committed: true, value: clean(nv) }; }
        });
        return Promise.resolve(res);
      },
      onConnection(cb) { cb(true); }
    };
  }

  const DB = hasFirebase() ? makeFirebaseDB() : makeLocalDB();

  /* ---------------- 게임 계산 ---------------- */
  // 각 판: rounds.r1 = { A:'bread'|'knife', B:..., Aauto, Bauto, done }
  function roundList(game) {
    const rs = (game && game.rounds) || {};
    const out = [];
    for (let i = 1; i <= ROUNDS; i++) out.push(rs['r' + i] || null);
    return out;
  }
  function pay(me, op) { return PAY[me][op]; }
  function tally(game) {
    let A = 0, B = 0, played = 0;
    roundList(game).forEach(r => {
      if (r && r.A && r.B) { A += pay(r.A, r.B); B += pay(r.B, r.A); played++; }
    });
    return { A, B, total: A + B, played, finished: played >= ROUNDS };
  }
  // 현재 진행할 판 번호(1~7), 모두 끝나면 0
  function currentRound(game) {
    const rl = roundList(game);
    for (let i = 0; i < ROUNDS; i++) { const r = rl[i]; if (!r || !r.A || !r.B) return i + 1; }
    return 0;
  }
  // i번째 판의 시작 시각
  function roundStart(game, i, phaseStart) {
    if (i === 1) return (game && game.start) || phaseStart || 0;
    const prev = game && game.rounds && game.rounds['r' + (i - 1)];
    return prev && prev.done ? prev.done + REVEAL_MS : 0;
  }
  function roomSeats(room) {
    const seats = { A: null, B: null };
    const ps = (room && room.players) || {};
    Object.keys(ps).forEach(pid => { const p = ps[pid]; if (p && p.seat) seats[p.seat] = Object.assign({ pid }, p); });
    if (room && room.ai && room.ai.seat && !seats[room.ai.seat]) seats[room.ai.seat] = { pid: 'AI', name: 'AI', ai: true };
    return seats;
  }
  // phase: 'lobby' | 'g1'~'g5'(게임 진행) | 's1'~'s4'(게임 k 뒤 전략) | 'done'
  function parsePhase(ph) {
    const m = /^([gs])(\d)$/.exec(ph || '');
    return m ? { type: m[1], k: +m[2] } : { type: ph || 'lobby', k: 0 };
  }
  function gameName(k) { return k === 1 ? '게임' : k + '차전'; }
  function gameShort(k) { return k === 1 ? '첫 게임' : k + '차'; }
  function humanCount(room) { return Object.keys((room && room.players) || {}).length; }

  /* ---------------- 아이콘 ---------------- */
  const ICON = {
    bread: `<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M8 29C8 16 19 9 32 9s24 7 24 20c0 4-2 6-4 7v16c0 3-2 5-5 5H17c-3 0-5-2-5-5V36c-2-1-4-3-4-7z" fill="#E59A3F" stroke="#7A3E12" stroke-width="2.4" stroke-linejoin="round"/><path d="M12.5 36.5c6 1.6 33 1.6 39 0V52c0 2.5-1.8 4.2-4.2 4.2H16.7c-2.4 0-4.2-1.7-4.2-4.2z" fill="#F7D48C"/><path d="M12.5 36.5c6 1.6 33 1.6 39 0" fill="none" stroke="#9A5418" stroke-width="1.6"/><path d="M15 26c4-8 12-12 20-12M22 31c4-9 13-14 23-13M30 33c4-7 11-11 19-10" fill="none" stroke="#B8651F" stroke-width="2" stroke-linecap="round"/><path d="M17 20c3-4 8-6 12-6" fill="none" stroke="#F6C27A" stroke-width="2.4" stroke-linecap="round"/><g fill="#FFF3D6"><ellipse cx="27" cy="20" rx="1.1" ry=".7"/><ellipse cx="36" cy="18" rx="1.1" ry=".7"/><ellipse cx="42" cy="23" rx="1.1" ry=".7"/><ellipse cx="31" cy="26" rx="1.1" ry=".7"/><ellipse cx="45" cy="17" rx="1" ry=".6"/></g></svg>`,
    knife: `<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M32 3l7 9v29h-14V12z" fill="#BFC3EE"/><path d="M32 3l7 9v29h-7z" fill="#979DE0"/><rect x="18" y="40" width="28" height="6" rx="3" fill="#F7B21B"/><rect x="28" y="46" width="8" height="10" fill="#E8640F"/><rect x="32" y="46" width="4" height="10" fill="#C24A08"/><rect x="21" y="55" width="22" height="6" rx="3" fill="#F7B21B"/></svg>`
  };
  const LABEL = { bread: '빵', knife: '칼' };

  function rulesTable() {
    const row = (a, b) => `<tr><td>${ICON[a]}</td><td>${ICON[b]}</td><td><b>${PAY[a][b]}</b></td><td><b>${PAY[b][a]}</b></td></tr>`;
    return `<table class="hist"><thead><tr><th>내가 준 것</th><th>상대가 준 것</th><th>나</th><th>상대</th></tr></thead>
      <tbody>${row('bread','bread')}${row('bread','knife')}${row('knife','bread')}${row('knife','knife')}</tbody></table>`;
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function uid() { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4); }

  window.BK = { DB, MAX_GAMES, parsePhase, gameName, gameShort, ROUNDS, CHOOSE_MS, REVEAL_MS, FILL_GRACE_MS, PAY, roundList, tally, currentRound, roundStart, roomSeats, humanCount, pay, ICON, LABEL, esc, uid, rulesTable };
})();
