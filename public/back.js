/* 스마트 YOU — 휴대폰의 뒤로 가기(<) 처리.
   화면이 바뀔 때마다 브라우저 방문 기록을 하나씩 남겨, 뒤로 가기를 누르면 앱이 닫히지 않고 바로 앞 화면으로 돌아간다.
   열린 창(안내창·입력창)이 있으면 그 창부터 닫는다. 맨 첫 화면에서는 한 번 더 눌러야 닫힌다.

   각 화면은 SYBack.use({...}) 로 다음을 알려 준다.
     view()    지금 화면을 나타내는 값(JSON). 아직 준비 전이면 null. 로그인·안내처럼 앱에 들어가기 전 화면은 {g:1, …}
     show(v)   그 화면으로 되돌린다. 되돌릴 수 없으면 false
     layers()  열려 있는 창의 수
     close()   맨 위의 창을 닫는다
   화면이 처음 그려진 뒤에는 SYBack.ready() 를 부른다.

   크롬은 사용자가 화면을 누르지 않았는데 만들어진 기록을 뒤로 가기에서 건너뛴다.
   그래서 기록은 사용자가 무언가를 누른 뒤에만 남긴다. */
window.SYBack = window.SYBack || (function () {
  'use strict';
  const list = [];
  let started = false, quiet = 0, until = 0, timer = null, y0 = 0, toastT = null;

  const st = () => (history.state && history.state.sy ? history.state : null);
  const put = (o) => { try { history.replaceState(Object.assign({ sy: 1 }, o), ''); } catch (e) {} };
  const add = (o) => { try { history.pushState(Object.assign({ sy: 1 }, o), ''); } catch (e) {} };
  const val = (f, d) => { try { return f(); } catch (e) { return d; } };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  function now() {
    let v = null;
    for (const a of list) { v = a.view ? val(a.view, null) : null; if (v) break; }
    if (!v) { if (list.some((a) => a.view)) return null; v = { page: 1 }; }
    return { v: v, l: layers() };
  }
  function layers() { return list.reduce((n, a) => n + (a.layers ? Number(val(a.layers, 0)) || 0 : 0), 0); }
  function closeTop() {
    for (const a of list) if (a.layers && Number(val(a.layers, 0)) > 0) { val(a.close); return; }
  }
  function show(v) {
    for (const a of list) {
      if (!a.show) continue;
      const r = val(() => a.show(v), false);
      if (r !== undefined && r !== false) return true;
    }
    return false;
  }

  /* 지금 화면을 기록과 맞춘다 */
  function sync() {
    if (quiet || !started) return;
    const n = now(); if (!n) return;
    const h = st();
    if (!h) { put({ n: n, p: null }); return; }
    if (h.base) return;                                   // 첫 자리는 비워 둔다. 누르는 순간 guard() 가 하나 얹는다
    if (!h.n) { put({ n: n, p: h.p || null }); return; }
    if (same(h.n, n)) return;
    if (h.p && same(h.p, n)) {                            // 화면 안의 단추로 앞 화면에 돌아온 경우 — 기록도 하나 거둔다
      quiet = 1; setTimeout(() => { quiet = 0; }, 700);
      history.back(); return;
    }
    if (h.n.v.g && !n.v.g) { put({ n: n, p: null }); return; }   // 로그인이 끝나 앱으로 들어온 경우
    put({ n: h.n, p: h.p, y: y0 });
    add({ n: n, p: h.n });
  }
  function guard() { const h = st(); if (h && h.base) add({ n: now(), p: null }); }
  function touched(e) {
    if (e && e.isTrusted === false) return;
    y0 = window.scrollY; guard();
    until = Date.now() + 8000;                            // 서버를 다녀와 늦게 바뀌는 화면까지 본다
    setTimeout(sync, 0);
    if (!timer) timer = setInterval(() => { sync(); if (Date.now() > until) { clearInterval(timer); timer = null; } }, 300);
  }

  function settle(h) { const n = now(); if (n && h && !h.base) put({ n: n, p: h.p || null, y: h.y }); }
  function onPop() {
    if (quiet) { quiet = 0; return; }
    until = 0;
    const h = st(); if (!h) return;
    const n = now();
    const want = h.base || !h.n ? null : h.n;
    if (n && n.l > (want ? want.l : 0)) { closeTop(); settle(h); return; }
    if (h.base) { tip(); return; }
    if (!want || !n) return;
    if (same(want.v, n.v) || !!want.v.g !== !!n.v.g || !show(want.v)) { history.back(); return; }   // 달라질 것이 없으면 하나 더 앞으로
    settle(h);
    if (h.y != null) requestAnimationFrame(() => window.scrollTo(0, h.y));
  }

  function tip() {
    let t = document.getElementById('sy-back-tip');
    if (!t) {
      t = document.createElement('div'); t.id = 'sy-back-tip'; t.setAttribute('role', 'status');
      t.style.cssText = 'position:fixed;left:50%;bottom:calc(84px + env(safe-area-inset-bottom));transform:translateX(-50%);z-index:2147483600;'
        + 'background:rgba(20,26,36,.96);color:#fff;border:1px solid rgba(255,255,255,.18);border-radius:999px;padding:12px 20px;'
        + 'font:600 15px/1.35 system-ui,-apple-system,"Malgun Gothic",sans-serif;white-space:nowrap;box-shadow:0 8px 24px rgba(0,0,0,.45);pointer-events:none';
      document.body.appendChild(t);
    }
    t.textContent = '첫 화면입니다. 한 번 더 누르면 닫힙니다';
    t.style.display = 'block';
    clearTimeout(toastT); toastT = setTimeout(() => { t.style.display = 'none'; }, 2600);
  }

  function ready() {
    if (started) { if (Date.now() > until) settle(st()); return; }
    const n = now(); if (!n) return;
    started = true;
    const h = st();
    const nav = val(() => performance.getEntriesByType('navigation')[0].type, '');
    if (h && h.n && nav === 'back_forward' && !same(h.n.v, n.v) && !!h.n.v.g === !!n.v.g) {      // 다른 쪽에서 되돌아왔을 때 보던 자리로
      if (show(h.n.v) && h.y != null) requestAnimationFrame(() => window.scrollTo(0, h.y));
    }
    settle(h);
  }

  /* 앱을 막 연 자리(맨 첫 화면)인지 — 설치한 앱은 이번에 처음 연 쪽이면 첫 자리로 본다 */
  const seen = val(() => { const s = sessionStorage.getItem('sy_seen'); sessionStorage.setItem('sy_seen', '1'); return s; }, '1');
  const app = val(() => matchMedia('(display-mode: standalone)').matches, false);
  if (!st()) put(history.length <= 1 || (app && !seen) ? { base: 1 } : { n: null, p: null });
  window.addEventListener('popstate', onPop);
  document.addEventListener('click', touched, true);
  document.addEventListener('change', touched, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'Escape') touched(e); }, true);

  return { use: (a) => { list.push(a); }, ready: ready, sync: () => setTimeout(sync, 0) };
})();
