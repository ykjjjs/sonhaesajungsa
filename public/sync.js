/* 스마트 YOU — 기기끼리 이어 보기
   같은 계정으로 로그인한 휴대폰과 노트북이 공부한 곳과 작업한 내용을 똑같이 기억하게 한다.
   · 바뀐 것만 서버에 올리고, 화면을 열거나 다시 돌아왔을 때 다른 기기에서 한 것을 받아 온다.
   · 두 기기에서 따로 고쳤으면 '마지막으로 맞춘 모습'과 견주어 양쪽에서 바뀐 것을 모두 살린다.
   · 인터넷이 끊겨도 이 기기에 먼저 남고, 이어지면 올린다.
   공인중개사·주택관리사보·소방시설관리사·관계랩이 함께 쓰고, 손해사정사 저장소에는 같은 파일의 사본이 있다. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api; else root.SYSync = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const plain = v => !!v && typeof v === 'object' && !Array.isArray(v);
  /* 열쇠 순서가 달라도 같은 내용이면 같은 글이 되게 적는다 */
  const canon = v => JSON.stringify(v, (k, x) => (plain(x) ? Object.keys(x).sort().reduce((o, i) => { o[i] = x[i]; return o; }, {}) : x));
  const eq = (a, b) => a === b || canon(a) === canon(b);
  const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const bare = v => v == null || v === '' || v === 0 || v === false || (Array.isArray(v) ? !v.length : plain(v) && !Object.keys(v).length);
  const idOf = x => (plain(x) && x.id != null ? 'i' + x.id : 'j' + canon(x));
  const hash = s => { let h = 5381; for (const c of String(s || '').trim().toLowerCase()) h = (h * 33 ^ c.charCodeAt(0)) >>> 0; return h.toString(36); };

  /* 세 모습 합치기 — b: 마지막으로 맞춘 모습, l: 이 기기, r: 서버.
     한쪽만 바꿨으면 그쪽을, 둘 다 바꿨으면 칸마다 따져 살린다. 지운 것과 고친 것이 부딪치면 고친 쪽을 남긴다.
     rule(자리, b, l, r) 이 값을 돌려주면 그 값을 쓴다. */
  function merge3(b, l, r, rule, at, had) {
    at = at || []; if (!at.length) had = b !== undefined;      // had: 견줄 기준이 있었나
    /* 더하는 칸은 두 기기의 수가 우연히 같아도 각자 푼 것이다 — 통째로 같을 때만 같은 것으로 본다 */
    if (eq(l, r) && !(rule && rule.sum && at.length && had && !eq(l, b))) return l;
    if (b !== undefined) { if (eq(l, b)) return r; if (eq(r, b)) return l; }
    if (rule) { const x = rule(at, b, l, r); if (x !== undefined) return x; }
    if (l === undefined) return r;
    if (r === undefined) return l;
    if (b === undefined) { if (bare(l)) return r; if (bare(r)) return l; }
    if (Array.isArray(l) && Array.isArray(r)) return list(b, l, r, idOf, rule, at, had);
    if (plain(l) && plain(r)) {
      const B = plain(b) ? b : {}, out = {};
      for (const k of new Set(Object.keys(r).concat(Object.keys(l)))) { const v = merge3(B[k], l[k], r[k], rule, at.concat(k), had); if (v !== undefined) out[k] = v; }
      return out;
    }
    return l;
  }
  /* 목록 합치기 — id 로 같은 것을 가린다. 서버 순서를 따르고 이 기기에서 새로 넣은 것을 뒤에 붙인다 */
  function list(b, l, r, id, rule, at, had) {
    const map = a => new Map((Array.isArray(a) ? a : []).map(x => [id(x), x])), B = map(b), L = map(l), R = map(r), out = [];
    for (const [k, x] of R) {
      if (L.has(k)) out.push(merge3(B.get(k), L.get(k), x, rule, (at || []).concat(k), had));
      else if (!B.has(k) || !eq(B.get(k), x)) out.push(x);
    }
    for (const [k, x] of L) if (!R.has(k) && (!B.has(k) || !eq(B.get(k), x))) out.push(x);
    return out;
  }
  /* 시험 풀이 기록의 규칙 — 날마다 푼 수는 더하고, 문항 기록은 나중에 푼 쪽을 남긴다 */
  const num = v => +v || 0;
  const add = (b, l, r, keys) => { const o = Object.assign({}, r, l); keys.forEach(k => { o[k] = Math.max(0, num(l[k]) + num(r[k]) - num((b || {})[k])); }); return o; };
  /* 하루 칸 — 안에 과목·교시별 수가 또 들어 있어도 모두 더한다 */
  const sum = (b, l, r) => {
    if (plain(l) || plain(r)) { const o = {}; for (const k of new Set(Object.keys(r || {}).concat(Object.keys(l || {})))) o[k] = sum((b || {})[k], (l || {})[k], (r || {})[k]); return o; }
    return typeof l === 'number' || typeof r === 'number' ? Math.max(0, num(l) + num(r) - num(b)) : l === undefined ? r : l;
  };
  function examRule(at, b, l, r) {
    if (at.length === 1 && at[0] === 'last') return l === undefined ? r : l;
    if (!plain(l) || !plain(r)) return undefined;
    if (at.length === 2 && at[0] === 'day') return sum(b, l, r);
    if (at.length === 2 && at[0] === 'seen') return num(l.at) >= num(r.at) ? l : r;
    if (at.length === 3 && at[0] === 'history') return add(b, l, r, ['correct', 'wrong']);
    return undefined;
  }
  examRule.sum = true;
  /* 쓰던 글이 두 기기에서 다르게 바뀌었으면 어느 쪽도 버리지 않고 이어 붙인다 */
  const bothText = (l, r) => (l.includes(r) ? l : r.includes(l) ? r : `${l}\n\n[다른 기기에서 쓴 글]\n${r}`);

  async function post(url, body, keep) {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: !!keep && new TextEncoder().encode(body).length < 60000 });
    const d = await r.json().catch(() => ({}));
    if (!r.ok && r.status !== 409) { const e = new Error(d.error || `서버 오류 (${r.status})`); e.status = r.status; throw e; }
    return Object.assign(d, { ok: r.ok });
  }

  /* 한 칸을 서버와 맞춘다.
     o.name 칸 이름 · o.url 서버 주소 · o.token() · o.email()
     o.read() 지금 내용(새로 만든 사본) · o.write(v, {first}) 합친 내용을 이 기기에 적용
     o.rule 합치는 규칙 · o.fix(합친 것, b, l, r) 뒷손질 · o.pack/unpack 올릴 글로 바꾸기 · o.same(기준, 서버) 거짓이면 서버의 것이 새로 시작한 것이라 기준 없이 합친다 · o.idle() 지금 화면을 바꿔도 되는가
     o.every 켜 둔 화면에서 다른 기기의 것을 살피는 사이(기본 삼십 초) · o.light(내용, 기준) 살피러 갔을 때는 올리지 않아도 될 만큼 작은 차이인가 · o.mem 마지막으로 맞춘 모습을 기억만 하고 저장하지 않는다(서버에서 통째로 읽는 기록) · o.call 서버와 주고받기를 바꿔 끼운다 */
  function box(o) {
    const KEY = 'sy:' + o.name, ls = o.mem ? null : (o.storage || localStorage), who = () => hash(o.email ? o.email() : '');
    let meta = null, run = null, lost, more = '', timer = 0, fails = 0, lastPull = 0, dead = false, on = false, wired = false;
    const api = { state: 'idle', at: 0, err: '' };
    const say = (s, e) => { api.state = s; api.err = e || ''; if (o.onState) o.onState(api); };
    const load = k => { try { return JSON.parse(ls.getItem(k) || 'null'); } catch (e) { return null; } };
    const keepMeta = () => { if (!ls) return; try { ls.setItem(KEY, JSON.stringify(meta)); } catch (e) { try { ls.removeItem(KEY); } catch (e2) {} } };
    const call = o.call || ((kind, b, keep) => post(o.url + '/box/' + kind, JSON.stringify(Object.assign({ token: o.token(), box: o.name }, b)), keep));
    const pack = o.pack || (v => JSON.stringify(v)), unpack = o.unpack || (v => JSON.parse(v));

    /* 이 기기에 남은 것이 다른 계정의 것이면 따로 치워 두고, 이 계정이 두고 간 것을 꺼낸다 */
    function own() {
      if (o.mem) { meta = meta || { rev: 0 }; return; }
      const me = who(); meta = load(KEY);
      if (meta && meta.who !== me) {
        if (o.swap === false) meta = null;
        else {
          try { ls.setItem(KEY + '@' + meta.who, JSON.stringify({ meta, v: o.read() })); } catch (e) {}
          const back = load(KEY + '@' + me); try { ls.removeItem(KEY + '@' + me); } catch (e) {}
          o.write(back ? back.v : o.blank(), { swap: true, first: true }); meta = back ? back.meta : null;
        }
      }
      if (meta && o.match && !o.match(meta.rev)) meta = { who: me, rev: 0 };      // 적힌 기준이 지금 내용의 기준이 아니다 — 지우지 말고 합친다
      if (!meta) meta = { who: me, rev: 0 };
      keepMeta();
    }
    async function once(pull, keep) {
      if (!o.mem && o.shared) { const m = load(KEY); if (m && m.who === meta.who) meta = m; }      // 같은 브라우저의 다른 창이 먼저 맞췄을 수 있다
      const first = !lastPull;
      let far = null;
      if (pull || !meta.rev) { const g = await call('get', { rev: meta.rev }, keep); lastPull = Date.now(); if (g.rev !== meta.rev) far = g; }
      for (let i = 0; i < 6; i++) {
        if (far && !far.rev) { meta.rev = 0; delete meta.base; keepMeta(); }      // 서버에 아직 없다 — 이 기기의 것을 올린다
        else if (far) {
          const v = await unpack(far.v);
          if (o.idle && !o.idle()) { later(3000, 'pull'); return; }
          const l = o.read(), b = lost !== undefined && eq(v, lost) ? lost : meta.base !== undefined && o.same && !o.same(meta.base, v) ? undefined : meta.base;
          lost = undefined;
          let m = merge3(b, o.align && b === undefined ? o.align(l, v) : l, v, o.rule);
          if (o.fix) m = o.fix(m, b, l, v);
          if (!eq(m, l)) o.write(clone(m), { first, far: true });                 // 내용을 먼저 적고 기준을 나중에 적는다 — 사이에 꺼져도 잃지 않는다
          meta.rev = far.rev; meta.base = clone(v); keepMeta(); if (o.synced) o.synced(meta.rev);
        }
        far = null;
        const l = o.read();
        if (meta.base !== undefined ? eq(l, meta.base) || (pull && o.light && o.light(l, meta.base)) : bare(l) || (o.empty && o.empty(l))) { api.at = Date.now(); say('ok'); return; }
        /* 올라갔는데 대답만 못 받은 것을 적어 둔다 — 다음에 서버의 것이 그대로 그것이면 두 번 더하지 않는다 */
        const r = await call('put', { base: meta.rev || 0, v: await pack(l) }, keep).catch(e => { if (!e || !e.status) lost = l; throw e; });
        if (r.ok) { meta.rev = r.rev; meta.base = l; keepMeta(); if (o.synced) o.synced(meta.rev); } else far = r;
      }
      throw new Error('다른 기기와 동시에 고치고 있습니다');
    }
    function later(ms, kind) { if (kind === 'pull') more = 'pull'; clearTimeout(timer); timer = setTimeout(() => sync(more === 'pull'), ms); }
    /* 한 번에 하나만 돈다. 도는 중에 또 부르면 끝난 뒤 한 번 더 돈다 */
    function sync(pull, keep) {
      if (dead || (o.token && !o.token())) return Promise.resolve();
      if (!meta) own();
      if (run) { more = pull || more === 'pull' ? 'pull' : 'push'; return run.then(() => (more ? sync(more === 'pull') : undefined)); }
      clearTimeout(timer); more = ''; say('busy');
      run = once(pull, keep).then(() => { fails = 0; if (api.state === 'busy') say('wait'); }, e => {
        if (e && e.status === 401) { dead = true; say('auth', e.message); return; }
        if (e && e.stop) { say(e.stop, e.message); return; }
        fails++; say('wait', (e && e.message) || ''); later(Math.min(300000, 8000 * 2 ** Math.min(fails, 5)), 'pull');
        if (o.onFail) o.onFail(e);
      }).then(() => { run = null; });
      return run;
    }
    Object.assign(api, {
      sync, own,
      touch() { if (on) later(o.wait || 2500); },
      /* 서버에서 막 읽은 모습을 기준으로 삼는다(mem) */
      seed(rev, v) { meta = { rev: rev || 0, base: v == null ? undefined : clone(v) }; lastPull = Date.now(); },
      start() {
        if (on) return sync(true);
        on = true; if (!meta) own();
        if (wired) return sync(true);
        wired = true; let act = Date.now();
        const back = () => { act = Date.now(); if (Date.now() - lastPull > 3000) sync(true); };
        const wake = () => { if (document.visibilityState === 'visible') back(); else sync(false, true); };
        document.addEventListener('visibilitychange', () => on && wake());
        addEventListener('focus', () => on && back());
        addEventListener('pageshow', e => { if (on && e.persisted) back(); });
        addEventListener('online', () => { if (on) { fails = 0; sync(true); } });
        addEventListener('pagehide', () => { if (on && meta && meta.base !== undefined && !eq(o.read(), meta.base)) sync(false, true); });
        ['pointerdown', 'keydown'].forEach(t => addEventListener(t, () => { act = Date.now(); }, { passive: true, capture: true }));
        setInterval(() => {                                       // 켜 둔 화면 — 바뀐 것은 곧 올리고, 다른 기기에서 한 것은 삼십 초마다 살핀다
          if (!on || run || document.visibilityState !== 'visible') return;
          if (o.watch && o.watch()) later(o.wait || 2500);
          if (api.state === 'ok' && Date.now() - lastPull > (o.every || 30000) && Date.now() - act < 600000) sync(true);
        }, 2000);
        return Date.now() - lastPull < 3000 ? Promise.resolve() : sync(true);
      },
      stop() { on = false; dead = false; clearTimeout(timer); meta = null; lastPull = 0; say('idle'); },
      revive() { dead = false; },
      /* 서버의 것을 읽지 않고 이 기기의 것으로 덮는다 */
      over(rev) { if (!meta) own(); meta.rev = rev || 0; meta.base = null; keepMeta(); return sync(false); },
    });
    Object.defineProperties(api, { rev: { get: () => (meta ? meta.rev : 0) }, running: { get: () => !!run } });
    return api;
  }

  /* 기기에 낱낱이 적어 두는 기록(교재에서 읽은 절, 보강 표시, 2차 답안)을 한 칸으로 묶어 맞춘다.
     keys: {이름: {k: 저장 칸, d: 빈 값}} · onChange(바뀐 이름들, {first}) 화면 고치기 */
  function keys(o) {
    const names = Object.keys(o.keys), ls = localStorage, raw = () => names.map(n => ls.getItem(o.keys[n].k)).join('\u0001');
    let seen = raw();
    const read = () => { const v = {}; for (const n of names) { let x = null; try { x = JSON.parse(ls.getItem(o.keys[n].k) || 'null'); } catch (e) {} v[n] = x == null ? clone(o.keys[n].d) : x; } return v; };
    const b = box(Object.assign({
      read, shared: true, idle: () => !typing(), blank: () => { const v = {}; names.forEach(n => { v[n] = clone(o.keys[n].d); }); return v; },
      empty: v => names.every(n => bare(v[n])),
      write(v, how) {
        const was = read(), diff = names.filter(n => !eq(v[n], was[n]));
        for (const n of diff) { if (v[n] == null) ls.removeItem(o.keys[n].k); else ls.setItem(o.keys[n].k, JSON.stringify(v[n])); }
        seen = raw(); if (diff.length) o.onChange(diff, how || {});
      },
      watch: () => { const now = raw(); if (now === seen) return false; seen = now; return true; },
    }, o));
    addEventListener('storage', e => { if (names.some(n => o.keys[n].k === e.key)) o.onChange(names.filter(n => o.keys[n].k === e.key), { tab: true }); });
    return b;
  }
  /* 시험 풀이 기록 — 서버의 /load · /save 를 그대로 쓰되, 두 기기가 서로 덮지 않게 한다 */
  const noLast = v => { const x = Object.assign({}, v); delete x.last; return x; };
  const exam = o => box(Object.assign({
    light: (l, b) => eq(noLast(l), noLast(b)),      // 보던 자리만 다르면 살필 때마다 서로 덮지 않는다. 풀거나 나갈 때 함께 올라간다
    name: 'exam', mem: true, rule: examRule, wait: 400, every: 90000, pack: v => v, unpack: v => v || {},
    async call(kind, b, keep) {
      const d = await post(o.url + (kind === 'get' ? '/load' : '/save'), JSON.stringify(kind === 'get' ? { token: o.token(), rev: b.rev || 0 } : { token: o.token(), state: b.v, base: b.base || 0 }), keep);
      return { ok: d.ok, rev: d.rev || 0, v: d.state };
    },
  }, o));
  /* 마지막에 보던 곳은 통째로 다룬다. 이 기기에서 처음이면 다른 기기에서 보던 곳을 따른다 */
  const lastRule = (at, b, l, r) => (at.length === 1 && at[0] === 'last' ? (b == null ? r : l) : undefined);
  const typing = () => { const a = document.activeElement; return !!(a && a.matches && a.matches('input:not([type=checkbox]):not([type=radio]),textarea')); };
  return { merge3, list, box, keys, exam, lastRule, typing, examRule, bothText, eq, canon, clone, bare, hash };
});
