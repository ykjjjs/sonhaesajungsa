/* 카카오톡 알림 — 고객이 "입금확인 요청"을 누르면 관리자 본인의 카카오톡으로 알린다.
 *
 * 카카오 공식 API 두 가지를 함께 쓴다(관리자 본인 계정에만 보내므로 친구·채널이 필요 없다).
 *   ① 톡캘린더 일정 + 0분 전 알림  : 휴대폰을 울리게 하려는 것(5분 단위라 1~6분 뒤에 온다)
 *   ② 나에게 보내기                : '나와의 채팅'에 기록을 남긴다
 * 앱 키와 토큰은 D1 의 kakao_link 한 줄에만 있고, 어떤 응답에도 돌려주지 않는다.
 * 손해사정사 워커도 같은 표를 읽어(바인딩 HUBDB) 연결 한 번으로 모든 시험의 알림이 온다.
 */
const AUTH = 'https://kauth.kakao.com';
const KAPI = 'https://kapi.kakao.com';
const SITE = 'https://smart-yourtest.com';
export const KAKAO_REDIRECT = SITE + '/api/kakao/callback';
const SCOPES = 'talk_message,talk_calendar';
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' };

const now = () => Math.floor(Date.now() / 1000);
const cut = (s, n) => { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const kst = t => new Date((t + 9 * 3600) * 1000).toISOString().slice(5, 16).replace('T', ' ').replace('-', '/');

async function ensure(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS kakao_link(
    id INTEGER PRIMARY KEY CHECK(id=1), rest_key TEXT, secret TEXT,
    access TEXT, access_until INTEGER, refresh TEXT, refresh_until INTEGER, scope TEXT,
    state TEXT, state_until INTEGER, linked INTEGER,
    cal_at INTEGER, cal_err TEXT, memo_at INTEGER, memo_err TEXT, mail_to TEXT)`).run();
  await db.prepare('INSERT OR IGNORE INTO kakao_link(id) VALUES(1)').run();
}
const row = db => db.prepare('SELECT * FROM kakao_link WHERE id=1').first();
async function set(db, o) {
  const k = Object.keys(o);
  await db.prepare('UPDATE kakao_link SET ' + k.map(x => x + '=?').join(',') + ' WHERE id=1').bind(...k.map(x => o[x])).run();
}

async function call(url, opt) {
  try {
    const r = await fetch(url, Object.assign({ method: 'POST', signal: AbortSignal.timeout(7000) }, opt));
    const d = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, d };
  } catch (e) {
    return { ok: false, status: 0, d: { msg: '카카오 서버에 연결하지 못했습니다.' } };
  }
}
function why(r) {
  const d = r.d || {}, code = d.error_code || d.code || d.error || r.status;
  if (r.status === 403 || d.code === -402 || d.code === -3) return '동의항목이 부족합니다. 카카오 개발자 화면에서 항목을 켜고 다시 연결하세요. (' + code + ')';
  if (r.status === 401) return '연결이 끊겼습니다. 다시 연결하세요. (' + code + ')';
  return cut(d.error_description || d.msg || d.message || ('오류 ' + r.status), 160) + (code ? ' (' + code + ')' : '');
}

async function saveTok(db, d) {
  const o = { access: d.access_token, access_until: now() + (Number(d.expires_in) || 3600) - 120 };
  if (d.refresh_token) { o.refresh = d.refresh_token; o.refresh_until = now() + (Number(d.refresh_token_expires_in) || 5184000); }
  if (d.scope) o.scope = d.scope;
  await set(db, o);
  return o;
}

/* 쓸 수 있는 접근 토큰을 낸다. 만료됐으면 갱신한다. */
async function access(db, r, force) {
  if (!r || !r.rest_key || !r.refresh) return { err: '카카오톡이 아직 연결되지 않았습니다.' };
  if (!force && r.access && r.access_until > now()) return { tok: r.access };
  const b = new URLSearchParams({ grant_type: 'refresh_token', client_id: r.rest_key, refresh_token: r.refresh });
  if (r.secret) b.set('client_secret', r.secret);
  const x = await call(AUTH + '/oauth/token', { headers: FORM, body: b.toString() });
  if (!x.ok || !x.d.access_token) return { err: '카카오 연결을 이어 가지 못했습니다. ' + why(x) };
  return { tok: (await saveTok(db, x.d)).access };
}

function nextSlot() {                              // 5분 단위 시각 가운데 1분 이상 남은 가장 가까운 때
  return Math.ceil((now() + 60) / 300) * 300;
}
const iso = t => new Date(t * 1000).toISOString().replace(/\.\d+Z$/, 'Z');

async function sendCalendar(tok, title, text) {
  const s = nextSlot();
  const ev = {
    title: cut(title, 50), description: cut(text, 1000), reminders: [0],
    time: { start_at: iso(s), end_at: iso(s + 600), time_zone: 'Asia/Seoul', all_day: false, lunar: false },
  };
  const r = await call(KAPI + '/v2/api/calendar/create/event',
    { headers: { ...FORM, Authorization: 'Bearer ' + tok }, body: new URLSearchParams({ event: JSON.stringify(ev) }).toString() });
  return r.ok && r.d.event_id ? { ok: true, at: s } : { ok: false, status: r.status, err: why(r) };
}
async function sendMemo(tok, title, text) {
  const link = { web_url: SITE + '/admin.html', mobile_web_url: SITE + '/admin.html' };
  const t = { object_type: 'text', text: cut(title + '\n' + text, 190), link, button_title: '관리자 화면 열기' };
  const r = await call(KAPI + '/v2/api/talk/memo/default/send',
    { headers: { ...FORM, Authorization: 'Bearer ' + tok }, body: new URLSearchParams({ template_object: JSON.stringify(t) }).toString() });
  return r.ok && r.d.result_code === 0 ? { ok: true } : { ok: false, status: r.status, err: why(r) };
}

/* 알림 한 건. 실패해도 예외를 던지지 않고 까닭을 표에 남긴다. */
export async function kakaoAlert(db, title, text) {
  try {
    await ensure(db);
    const r = await row(db);
    if (!r || !r.refresh) return { linked: false };
    let a = await access(db, r);
    if (a.err) { await set(db, { cal_err: a.err, memo_err: a.err }); return { linked: true, cal: { ok: false, err: a.err }, memo: { ok: false, err: a.err } }; }
    const both = tok => Promise.all([sendCalendar(tok, title, text), sendMemo(tok, title, text)]);
    let [cal, memo] = await both(a.tok);
    if (cal.status === 401 && memo.status === 401) {          // 토큰이 먼저 끊긴 경우 한 번만 갱신해 다시 보낸다
      a = await access(db, r, true);
      if (a.tok) [cal, memo] = await both(a.tok);
    }
    const o = { cal_err: cal.ok ? null : cal.err, memo_err: memo.ok ? null : memo.err };
    if (cal.ok) o.cal_at = now();
    if (memo.ok) o.memo_at = now();
    await set(db, o);
    return { linked: true, cal, memo };
  } catch (e) {
    return { linked: false, err: String((e && e.message) || e) };
  }
}

/* 알림 메일을 한 통 더 받을 주소(카카오톡의 메일 알림을 쓰는 경우). 없으면 빈 글자 */
export async function kakaoMailTo(db) {
  try { await ensure(db); return String((await row(db)).mail_to || ''); } catch (e) { return ''; }
}

const view = r => ({
  ok: true, redirect: KAKAO_REDIRECT, hasKey: !!r.rest_key, hasSecret: !!r.secret,
  linked: !!r.refresh, linkedAt: r.linked || null, refreshUntil: r.refresh_until || null, scope: r.scope || '',
  calAt: r.cal_at || null, calErr: r.cal_err || '', memoAt: r.memo_at || null, memoErr: r.memo_err || '', mailTo: r.mail_to || '',
});

/* 관리자 화면용 — /api/admin/kakao/{status,save,start,test,unlink} */
export async function handleKakaoAdmin(request, env, path, h) {
  let b = {};
  try { b = await request.json(); } catch (e) {}
  if (!b || typeof b !== 'object') b = {};
  if (!(await h.adminOk(env, b.adminToken))) return h.err('관리자 인증이 필요합니다.', 401);
  const db = env.DB;
  await ensure(db);
  if (path === '/status') return h.json(view(await row(db)));
  if (path === '/save') {
    const o = {};
    if (b.restKey !== undefined && String(b.restKey).trim()) {
      const k = String(b.restKey).trim();
      if (!/^[0-9a-zA-Z]{20,64}$/.test(k)) return h.err('REST API 키 모양이 아닙니다. 카카오 개발자 화면의 [플랫폼 키]에서 다시 복사하세요.');
      Object.assign(o, { rest_key: k, access: null, refresh: null, linked: null, scope: null });
    }
    if (b.secret !== undefined && String(b.secret).trim()) o.secret = cut(String(b.secret).trim(), 100);
    if (b.mailTo !== undefined) {
      const m = String(b.mailTo || '').trim();
      if (m && !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(m)) return h.err('메일 주소를 확인해 주세요.');
      o.mail_to = m || null;
    }
    if (Object.keys(o).length) await set(db, o);
    return h.json(view(await row(db)));
  }
  if (path === '/start') {
    const r = await row(db);
    if (!r.rest_key) return h.err('REST API 키를 먼저 저장하세요.');
    const state = h.randHex(16);
    await set(db, { state, state_until: now() + 600 });
    const q = new URLSearchParams({ client_id: r.rest_key, redirect_uri: KAKAO_REDIRECT, response_type: 'code', scope: SCOPES, state });
    return h.json({ ok: true, url: AUTH + '/oauth/authorize?' + q });
  }
  if (path === '/test') {
    const res = await kakaoAlert(db, '시험 알림 · 스마트 YOU', '카카오톡 알림이 이렇게 옵니다.\n' + kst(now()));
    let mail = null;
    const to = String((await row(db)).mail_to || '');
    if (to) mail = await h.sendEmail(env, to, '[스마트 YOU] 시험 알림', h.adminAlertHtml('시험 알림', [['보낸 때', kst(now())], ['받는 곳', '카카오톡 메일 알림']]));
    return h.json({ ok: true, linked: !!res.linked, cal: res.cal || null, memo: res.memo || null, mail: mail && { ok: mail.ok, err: mail.error || '' }, view: view(await row(db)) });
  }
  if (path === '/unlink') {
    const r = await row(db);
    if (r.refresh) { const a = await access(db, r); if (a.tok) await call(KAPI + '/v1/user/unlink', { headers: { ...FORM, Authorization: 'Bearer ' + a.tok } }); }
    await set(db, { access: null, access_until: null, refresh: null, refresh_until: null, scope: null, linked: null, cal_err: null, memo_err: null });
    return h.json(view(await row(db)));
  }
  return h.err('알 수 없는 요청입니다.', 404);
}

/* 카카오가 돌려보내는 곳 — GET /api/kakao/callback?code&state */
export async function handleKakaoCallback(request, env) {
  const u = new URL(request.url);
  const back = m => new Response(null, { status: 302, headers: { Location: '/admin.html#kakao=' + encodeURIComponent(m), 'Cache-Control': 'no-store' } });
  const db = env.DB;
  await ensure(db);
  const r = await row(db);
  const st = u.searchParams.get('state') || '';
  if (!r.state || !st || st !== r.state || !(r.state_until > now())) return back('연결 시간이 지났습니다. 다시 눌러 주세요.');
  await set(db, { state: null, state_until: null });
  const code = u.searchParams.get('code');
  if (!code) return back(u.searchParams.get('error') === 'access_denied' ? '동의를 취소했습니다.' : '카카오에서 연결을 마치지 못했습니다. ' + cut(u.searchParams.get('error_description') || '', 80));
  const b = new URLSearchParams({ grant_type: 'authorization_code', client_id: r.rest_key, redirect_uri: KAKAO_REDIRECT, code });
  if (r.secret) b.set('client_secret', r.secret);
  const x = await call(AUTH + '/oauth/token', { headers: FORM, body: b.toString() });
  if (!x.ok || !x.d.refresh_token) return back('토큰을 받지 못했습니다. ' + why(x));
  await saveTok(db, x.d);
  await set(db, { linked: now(), cal_err: null, memo_err: null });
  return back('ok');
}
