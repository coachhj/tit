/* 빵이냐 칼이냐 — 공통 모듈 (DB 연결, 점수 계산, 아이콘) */
(function () {
  'use strict';

  const ROUNDS = 7;          // 한 게임의 판 수 (참가자에게는 숨김)
  const CHOOSE_MS = 20000;   // 선택 제한 시간
  const REVEAL_MS = 4000;    // 결과 공개 후 다음 판까지
  const FILL_GRACE_MS = 4000;// 상대가 응답이 없을 때 대신 채워 주는 여유 시간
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
  function humanCount(room) { return Object.keys((room && room.players) || {}).length; }

  /* ---------------- 아이콘 ---------------- */
  const ICON = {
    bread: `<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M10 30c0-10 10-16 22-16s22 6 22 16c0 3-2 5-4 5v15a4 4 0 0 1-4 4H18a4 4 0 0 1-4-4V35c-2 0-4-2-4-5z" fill="#E8B86B" stroke="#9A6A2A" stroke-width="2.5" stroke-linejoin="round"/><path d="M22 24c2 3 2 6 0 9M32 22c2 3 2 7 0 10M42 24c2 3 2 6 0 9" fill="none" stroke="#B9843A" stroke-width="2.5" stroke-linecap="round"/></svg>`,
    knife: `<svg viewBox="0 0 64 64" aria-hidden="true"><path d="M14 50 L44 14 c4-4 9-2 8 3 c-1 6-8 14-20 22 z" fill="#C9D2DC" stroke="#4E5D6C" stroke-width="2.5" stroke-linejoin="round"/><rect x="5" y="44" width="18" height="9" rx="4.5" transform="rotate(-50 14 48.5)" fill="#4E5D6C"/></svg>`
  };
  const LABEL = { bread: '빵', knife: '칼' };

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function uid() { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4); }

  window.BK = { DB, ROUNDS, CHOOSE_MS, REVEAL_MS, FILL_GRACE_MS, PAY, roundList, tally, currentRound, roundStart, roomSeats, humanCount, pay, ICON, LABEL, esc, uid };
})();
