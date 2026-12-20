/* 빵이냐 칼이냐 — 공통 모듈 (DB 연결, 점수 계산, 아이콘) */
(function () {
  'use strict';

  let ROUNDS = 10;           // 한 게임의 판 수 (강사가 5~15판 중 선택, 참가자에게는 숨김)
  function setRounds(n) { n = parseInt(n, 10); ROUNDS = n >= 5 && n <= 15 ? n : 10; }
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
    bread: `<svg viewBox="0 0 64 64" aria-hidden="true"><image href="bread.png" x="0" y="0" width="64" height="64"/></svg>`,
    knife: `<svg viewBox="0 0 64 64" aria-hidden="true"><defs>
<linearGradient id="bkK1" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#EEF0FD"/><stop offset="1" stop-color="#C3C7F2"/></linearGradient>
<linearGradient id="bkK2" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#9097DF"/><stop offset="1" stop-color="#6B72C4"/></linearGradient>
<linearGradient id="bkKgt" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#FFE38A"/><stop offset="1" stop-color="#FFC93C"/></linearGradient>
<linearGradient id="bkKgf" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#F5AE1A"/><stop offset="1" stop-color="#D88806"/></linearGradient>
<linearGradient id="bkKh" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#F9A060"/><stop offset=".45" stop-color="#E8691A"/><stop offset="1" stop-color="#A63F08"/></linearGradient>
<radialGradient id="bkKp" cx=".35" cy=".3" r=".8"><stop offset="0" stop-color="#FFF0B0"/><stop offset=".5" stop-color="#FBBF2A"/><stop offset="1" stop-color="#C97E05"/></radialGradient>
</defs>
<ellipse cx="33" cy="60.5" rx="14" ry="2.6" fill="#1C3A55" opacity=".16"/>
<path d="M31 2.5 L25 12 L25 40 L31 40 Z" fill="url(#bkK1)" stroke="#525AB0" stroke-width="1.3" stroke-linejoin="round"/>
<path d="M31 2.5 L39 11 L39 40 L31 40 Z" fill="url(#bkK2)" stroke="#525AB0" stroke-width="1.3" stroke-linejoin="round"/>
<path d="M28.5 10 L28.5 37" stroke="#fff" stroke-width="1.3" stroke-linecap="round" opacity=".85"/>
<path d="M17 40.5 L21 37.5 L47 37.5 L43.5 40.5 Z" fill="url(#bkKgt)" stroke="#B26C04" stroke-width="1" stroke-linejoin="round"/>
<path d="M17 40.5 L43.5 40.5 L43.5 45.5 L17 45.5 Z" fill="url(#bkKgf)" stroke="#B26C04" stroke-width="1" stroke-linejoin="round"/>
<path d="M43.5 40.5 L47 37.5 L47 42.5 L43.5 45.5 Z" fill="#B97204" stroke="#B26C04" stroke-width="1" stroke-linejoin="round"/>
<rect x="26.5" y="45.5" width="10" height="10" fill="url(#bkKh)" stroke="#8A3506" stroke-width="1"/>
<path d="M26.5 48.6h10M26.5 52h10" stroke="#8A3506" stroke-width=".9" opacity=".55"/>
<ellipse cx="31.5" cy="58" rx="6.5" ry="4" fill="url(#bkKp)" stroke="#B26C04" stroke-width="1"/>
<ellipse cx="21" cy="41.8" rx="2.6" ry=".8" fill="#FFF6D0" opacity=".85"/>
</svg>`
  };
  const LABEL = { bread: '빵', knife: '칼' };

  function rulesTable() {
    const row = (a, b) => `<tr><td>${ICON[a]}</td><td>${ICON[b]}</td><td><b>${PAY[a][b]}</b></td><td><b>${PAY[b][a]}</b></td></tr>`;
    return `<table class="hist"><thead><tr><th>내가 준 것</th><th>상대가 준 것</th><th>나</th><th>상대</th></tr></thead>
      <tbody>${row('bread','bread')}${row('bread','knife')}${row('knife','bread')}${row('knife','knife')}</tbody></table>`;
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function uid() { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4); }

  window.BK = { DB, MAX_GAMES, parsePhase, gameName, gameShort, setRounds, CHOOSE_MS, REVEAL_MS, FILL_GRACE_MS, PAY, roundList, tally, currentRound, roundStart, roomSeats, humanCount, pay, ICON, LABEL, esc, uid, rulesTable };
})();
