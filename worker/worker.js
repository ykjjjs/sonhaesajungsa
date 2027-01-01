/**
 * 손해사정사 1차 학습 서비스 백엔드 — Cloudflare Worker + D1 + KV
 *
 *   · 이메일/비밀번호 가입·로그인
 *   · 무통장입금 결제 (PG 없음) — 입금자명 4자리 코드 + 금액 매칭으로 자동 승인
 *   · 이용권이 있는 사용자에게만 전체 콘텐츠 전송. 없으면 최근 회차 샘플만
 *   · 풀이 기록(선택·오답 이력·메모·별표)을 계정에 저장 → 어느 기기에서든 이어서
 *
 * 인증·결제 흐름은 스마트YOU(gonginjunggaesa)에서 검증된 것을 그대로 따랐다.
 * ⚠ PBKDF2 반복은 Cloudflare Workers 실환경에서 최대 100,000. 넘기면 가입·로그인이 통째로 실패한다.
 *
 * 정적 파일(public/*)은 ASSETS 바인딩이 서빙하고, 여기서는 /api/* 만 처리한다.
 */
import { handleBox, readBox, writeBox, dropBoxes } from './box.js';
import { kakaoAlert, kakaoMailTo } from './kakao.js';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

/* ── 판매 설정 ────────────────────────────────────────────────
   금액은 공인중개사(5,500원)와 반드시 다르게 둔다.
   같은 안드로이드 공기계로 두 서비스의 입금 알림을 받을 때
   금액이 서비스 구분자 역할을 하기 때문이다. */
const BANK = { bank: '토스뱅크', account: '1001-4387-0102', holder: '연지우', amount: 9900 };
const YEAR = 365 * 24 * 3600;             // 이용 기간 1년
const DOCS = ['exam', 'book', 'exam2'];   // exam=1차 기출, book=전자교재, exam2=2차 기출
const MAX_STATE = 2 * 1024 * 1024;        // 풀이 기록 2MB 상한

const now = () => Math.floor(Date.now() / 1000);
const activePaid = u => !!(u && u.paid_until && u.paid_until > now());

const json = (o, s = 200) => new Response(JSON.stringify(o), {
  status: s, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS },
});
const err = (m, s = 400) => json({ error: m }, s);
const rawJson = str => new Response(str, {
  headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS },
});

const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
function randHex(n = 24) { const a = new Uint8Array(n); crypto.getRandomValues(a); return hex(a.buffer); }

async function pbkdf2(password, saltHex) {
  const enc = new TextEncoder();
  const salt = Uint8Array.from(saltHex.match(/../g).map(h => parseInt(h, 16)));
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' }, key, 256);
  return hex(bits);
}
function timingEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function userByToken(env, token) {
  if (!token) return null;
  const s = await env.DB.prepare('SELECT email FROM sessions WHERE token=?').bind(token).first();
  if (!s) return null;
  return env.DB.prepare('SELECT email, phone, paid, paid_until, created FROM users WHERE email=?')
    .bind(s.email).first();
}
async function adminOk(env, token) {
  if (!token) return false;
  const row = await env.DB.prepare('SELECT created FROM admin_sessions WHERE token=?').bind(token).first();
  if (!row) return false;
  if (now() - row.created > 43200) {      // 12시간
    await env.DB.prepare('DELETE FROM admin_sessions WHERE token=?').bind(token).run();
    return false;
  }
  return true;
}

/* 승인 — 관리자 수동승인과 입금 웹훅 자동승인이 함께 쓴다.
   이미 이용권이 살아 있으면 남은 기간에 1년을 얹는다(연장). */
/* ===== 승인·거절 알림 =====================================================
   Resend 로 보낸다(secret RESEND_API_KEY). 키가 없으면 조용히 건너뛴다.
   고객 알림은 승인·거절, 관리자 알림은 입금 확인 요청과 자동 입금 감지. */
const CONTACT_EMAIL = 'smartyourtest@gmail.com';
const SITE = 'https://smart-yourtest.com/sonsa/';
const EXAM = '손해사정사';

function ymd(sec) {
  const d = new Date(sec * 1000);
  return d.getFullYear() + '.' + String(d.getMonth() + 1).padStart(2, '0')
       + '.' + String(d.getDate()).padStart(2, '0');
}

async function sendEmail(env, to, subject, html) {
  if (!env.RESEND_API_KEY) return { ok: false, error: 'RESEND_API_KEY 미설정' };
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: '스마트 YOU <noreply@smart-yourtest.com>',
        to: [to], reply_to: CONTACT_EMAIL, subject, html,
      }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, error: (d && (d.message || d.name)) || ('HTTP ' + r.status) };
    return { ok: true, id: (d && d.id) || '' };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/* 관리자에게 보내는 알림 메일. 받을 주소는 secret ADMIN_ALERT_TO 에 둔다
   (콤마로 여러 개). 설정하지 않으면 문의 주소로 보낸다. */
function adminAlertHtml(title, rows) {
  const e = x => String(x == null ? '' : x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const tr = rows.map(([k, v]) =>
    `<tr><td style="padding:6px 14px 6px 0;color:#66788e">${e(k)}</td><td><b>${e(v)}</b></td></tr>`).join('');
  return `<div style="max-width:520px;margin:0 auto;font-family:'Malgun Gothic',Apple SD Gothic Neo,sans-serif;color:#1c2430;line-height:1.7">
      <h2 style="color:#0b57c9">${title}</h2>
      <table style="border-collapse:collapse;margin:14px 0">${tr}</table>
      <p><a href="https://smart-yourtest.com/admin.html">통합 관리자에서 확인 →</a></p>
    </div>`;
}

async function notifyAdmins(env, subject, html) {
  const list = String(env.ADMIN_ALERT_TO || CONTACT_EMAIL)
    .split(',').map(x => x.trim()).filter(Boolean);
  const ask = /입금확인 요청/.test(subject);          // 카카오톡으로는 입금확인 요청만 알린다(연결 정보는 공인중개사 DB 에 한 벌만 둔다)
  if (ask) { const m = await kakaoMailTo(env.HUBDB); if (m && !list.includes(m)) list.push(m); }
  const jobs = [(async () => { for (const to of list) { try { await sendEmail(env, to, subject, html); } catch (e) {} } })()];
  if (ask) jobs.push(kakaoAlert(env.HUBDB, subject.replace(/^\[스마트 YOU\]\s*/, ''), '토스뱅크 입금 내역을 확인하고 승인하세요.'));
  await Promise.allSettled(jobs);
}

function notifyText(kind, email, until, code) {
  if (kind === 'approve') {
    const u = ymd(until);
    return {
      subject: '[스마트 YOU] ' + EXAM + ' 이용권이 승인되었습니다',
      html: `
        <div style="max-width:520px;margin:0 auto;font-family:'Malgun Gothic',Apple SD Gothic Neo,sans-serif;color:#1c2430;line-height:1.7">
          <h2 style="color:#0b57c9">✅ 입금이 확인되어 이용권이 승인되었습니다</h2>
          <p>${EXAM} 시험 대비 <b>스마트 YOU</b> 1년 이용권이 활성화되었습니다.
             1차 기출 600문항, 2차 기출 738문항과 전자교재가 모두 열렸습니다.</p>
          <table style="border-collapse:collapse;margin:14px 0">
            <tr><td style="padding:6px 14px 6px 0;color:#66788e">계정</td><td><b>${email}</b></td></tr>
            <tr><td style="padding:6px 14px 6px 0;color:#66788e">이용 기간</td><td><b>${u}</b> 까지 (1년)</td></tr>
          </table>
          <p><a href="${SITE}" style="display:inline-block;background:#2f6fe0;color:#fff;text-decoration:none;font-weight:700;padding:12px 26px;border-radius:9px">지금 시작하기 →</a></p>
          <p style="color:#66788e;font-size:13px">현금영수증을 신청하셨다면 입금 확인 후 5영업일 이내 발행되며, 홈택스에서 확인하실 수 있습니다.<br>
          문의: <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a></p>
        </div>`,
    };
  }
  return {
    subject: '[스마트 YOU] ' + EXAM + ' 이용권 승인이 거절되었습니다 (입금 미확인)',
    html: `
      <div style="max-width:520px;margin:0 auto;font-family:'Malgun Gothic',Apple SD Gothic Neo,sans-serif;color:#1c2430;line-height:1.7">
        <h2 style="color:#c8332c">입금이 확인되지 않아 승인이 거절되었습니다</h2>
        <p>요청하신 ${EXAM} <b>스마트 YOU</b> 1년 이용권을 승인하지 못했습니다.<br>
           안내해 드린 계좌에서 아래 <b>입금자명</b>과 <b>금액</b>으로 들어온 입금을 찾지 못했습니다.</p>
        <table style="border-collapse:collapse;margin:14px 0">
          <tr><td style="padding:6px 14px 6px 0;color:#66788e">계정</td><td><b>${email}</b></td></tr>
          <tr><td style="padding:6px 14px 6px 0;color:#66788e">입금자명</td><td><b>이름 + ${code || '숫자 4자리'}</b> (예: 홍길동${code || '1234'})</td></tr>
          <tr><td style="padding:6px 14px 6px 0;color:#66788e">금액</td><td><b>${BANK.amount.toLocaleString('ko-KR')}원</b></td></tr>
        </table>
        <p>이미 입금하셨다면 이 메일에 <b>입금하신 날짜 · 입금자명 · 금액</b>을 적어 회신해 주세요.
           확인되는 대로 바로 승인해 드립니다.</p>
        <p style="color:#66788e;font-size:13px">문의: <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a></p>
      </div>`,
  };
}

/* 승인·거절을 고객에게 메일로 알리고, 결과(성공·실패 사유)를 결제 기록에 남겨
   관리자 화면에서 확인할 수 있게 한다. */
async function notifyUser(env, kind, email, until) {
  let code = '';
  try {
    const p = await env.DB.prepare('SELECT code FROM payments WHERE email=?').bind(email).first();
    code = (p && p.code) || '';
  } catch (e) {}
  const t = notifyText(kind, email, until, code);
  const res = await sendEmail(env, email, t.subject, t.html);
  try {
    await env.DB.prepare('UPDATE payments SET mail_kind=?, mail_at=?, mail_ok=?, mail_err=? WHERE email=?')
      .bind(kind, now(), res.ok ? 1 : 0, res.ok ? null : String(res.error || '').slice(0, 200), email).run();
  } catch (e) {}
  return res;
}

/* 관리자 API 응답에 붙이는 마지막 안내 메일 결과 */
async function mailOf(env, email) {
  try {
    return await env.DB.prepare('SELECT mail_kind, mail_at, mail_ok, mail_err FROM payments WHERE email=?')
      .bind(email).first();
  } catch (e) { return null; }
}

async function approveUser(env, email) {
  const u = await env.DB.prepare('SELECT paid_until FROM users WHERE email=?').bind(email).first();
  const base = (u && u.paid_until && u.paid_until > now()) ? u.paid_until : now();
  const until = base + YEAR;
  await env.DB.prepare('UPDATE users SET paid=1, paid_until=? WHERE email=?').bind(until, email).run();
  await env.DB.prepare('UPDATE payments SET status=?, approved=? WHERE email=?')
    .bind('paid', now(), email).run();
  // 승인 안내 메일 (RESEND_API_KEY 가 없으면 조용히 건너뜀)
  try { await notifyUser(env, 'approve', email, until); } catch (e) {}
  return until;
}

/* 이미 쓰고 있는 코드는 피해서 4자리를 뽑는다 */
async function freshCode(env) {
  for (let i = 0; i < 30; i++) {
    const c = String(Math.floor(1000 + Math.random() * 9000));
    const hit = await env.DB.prepare('SELECT code FROM payments WHERE code=?').bind(c).first();
    if (!hit) return c;
  }
  return null;
}

const meShape = u => ({
  email: u.email, phone: u.phone || '',
  paid: activePaid(u) ? 1 : 0,
  paidUntil: u.paid_until || null,
  amount: BANK.amount,
});

const ADMIN_MAX_FAIL = 5;      // 같은 IP 의 관리자 로그인 실패 허용 횟수
const ADMIN_LOCK_SEC = 900;    // 잠금 유지 시간(초)

async function handleApi(request, env, path) {
  let body = {};
  try { body = await request.json(); } catch (e) {}

  /* ── 무료 샘플 (인증 불필요) ───────────────────────────────
     결제 전에도 최근 한 회차는 통째로 풀어 볼 수 있게 한다. */
  if (path === '/sample') {
    const doc = String(body.doc || 'exam');
    if (!DOCS.includes(doc)) return err('알 수 없는 콘텐츠입니다.');
    const raw = await env.KV.get('content:sample_' + doc);
    if (!raw) return err('샘플이 아직 준비되지 않았습니다.', 503);
    return rawJson('{"ok":true,"sample":true,"data":' + raw + '}');
  }

  /* ── 입금 웹훅 (안드로이드 공기계 알림 포워딩 → 자동 승인) ──
     조건: 입금자명의 4자리 코드가 '대기 중' 결제건과 일치 + 금액이 정확히 일치. */
  if (path === '/hook/deposit') {
    if (!env.HOOK_SECRET) return err('서버에 HOOK_SECRET 이 설정되지 않았습니다.', 500);
    if (!timingEqual(String(body.secret || '').trim(), String(env.HOOK_SECRET).trim())) return err('인증 실패.', 401);

    const text = String(body.text || body.raw || '');
    let amount = parseInt(body.amount, 10) || 0;
    if (!amount) {
      const m = text.replace(/,/g, '').match(/(\d{3,7})\s*원/);
      if (m) amount = parseInt(m[1], 10);
    }
    // 콤마를 지우지 않은 원문에서 4자리를 찾는다 → '9,900' 은 걸리지 않는다
    const cands = body.code ? [String(body.code)] : (text.match(/\d{4}/g) || []);

    let matched = null, dup = null;
    for (const c of cands) {
      const p = await env.DB.prepare('SELECT email, code, status FROM payments WHERE code=?').bind(c).first();
      if (!p) continue;
      if (p.status === 'pending') { matched = p; break; }
      if (p.status === 'paid' && !dup) dup = p;
    }

    let status, matchedEmail = null;
    if (matched && amount === BANK.amount) {
      await approveUser(env, matched.email);
      status = 'matched'; matchedEmail = matched.email;
    } else if (matched) status = 'amount_mismatch';
    else if (dup) status = 'duplicate';
    else status = 'unmatched';

    // 관리자에게 감지 결과 메일
    try {
      const label = { matched: '자동승인 완료', amount_mismatch: '금액 불일치',
                      duplicate: '이미 승인된 코드', unmatched: '미매칭 — 수동 확인 필요' }[status];
      await notifyAdmins(env,
        '[스마트 YOU] ' + EXAM + ' 입금감지 · ' + label,
        adminAlertHtml(EXAM + ' 입금감지 — ' + label, [
          ['금액', amount ? amount.toLocaleString('ko-KR') + '원' : '미확인'],
          ['계정', matchedEmail || '-'],
        ]));
    } catch (e) {}

    await env.DB.prepare(
      'INSERT INTO deposits(raw,amount,code,matched_email,status,created) VALUES(?,?,?,?,?,?)')
      .bind(text.slice(0, 300), amount || null,
            (matched || dup || {}).code || cands[0] || null, matchedEmail, status, now()).run();
    return json({ ok: true, status, email: matchedEmail });
  }

  /* ── 회원가입 ── */
  if (path === '/signup') {
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const phone = String(body.phone || '').replace(/[^0-9]/g, '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return err('올바른 이메일 형식이 아닙니다.');
    if (password.length < 6) return err('비밀번호는 6자 이상이어야 합니다.');
    const exists = await env.DB.prepare('SELECT email FROM users WHERE email=?').bind(email).first();
    if (exists) return err('이미 가입된 이메일입니다. 로그인해 주세요.');
    const salt = randHex(16);
    const ph = await pbkdf2(password, salt);
    await env.DB.prepare('INSERT INTO users(email,pass_salt,pass_hash,phone,created) VALUES(?,?,?,?,?)')
      .bind(email, salt, ph, phone || null, now()).run();
    const token = randHex(24);
    await env.DB.prepare('INSERT INTO sessions(token,email,created) VALUES(?,?,?)')
      .bind(token, email, now()).run();
    return json({ email, token, paid: 0, paidUntil: null, amount: BANK.amount });
  }

  /* ── 로그인 ── */
  if (path === '/login') {
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    const u = await env.DB.prepare(
      'SELECT email,pass_salt,pass_hash,phone,paid,paid_until FROM users WHERE email=?').bind(email).first();
    if (!u) return err('가입되지 않은 이메일이거나 비밀번호가 틀립니다.', 401);
    const ph = await pbkdf2(password, u.pass_salt);
    if (!timingEqual(ph, u.pass_hash)) return err('가입되지 않은 이메일이거나 비밀번호가 틀립니다.', 401);
    const token = randHex(24);
    await env.DB.prepare('INSERT INTO sessions(token,email,created) VALUES(?,?,?)')
      .bind(token, email, now()).run();
    return json({ token, ...meShape(u) });
  }

  /* ── 내 정보 (이용권 상태 포함) ── */
  if (path === '/me') {
    const u = await userByToken(env, body.token);
    if (!u) return err('세션이 만료되었습니다. 다시 로그인해 주세요.', 401);
    return json(meShape(u));
  }

  /* ── 결제(무통장) 요청·조회 ── */
  if (path === '/pay/request') {
    const u = await userByToken(env, body.token);
    if (!u) return err('세션이 만료되었습니다.', 401);

    let p = await env.DB.prepare('SELECT * FROM payments WHERE email=?').bind(u.email).first();
    if (!p) {
      const code = await freshCode(env);
      if (!code) return err('코드 발급에 실패했습니다. 잠시 후 다시 시도해 주세요.', 503);
      await env.DB.prepare(
        'INSERT INTO payments(email,code,amount,status,receipt_phone,requested) VALUES(?,?,?,?,?,?)')
        .bind(u.email, code, BANK.amount, 'pending', u.phone || null, now()).run();
      p = { email: u.email, code, amount: BANK.amount, status: 'pending', receipt_phone: u.phone || '' };
    }
    // 이미 승인된 뒤 재결제(연장) 요청이면 새 코드로 다시 대기 상태를 만든다
    if (p.status === 'paid' && body.renew) {
      const code = await freshCode(env);
      if (code) {
        await env.DB.prepare('UPDATE payments SET code=?, status=?, requested=?, approved=NULL WHERE email=?')
          .bind(code, 'pending', now(), u.email).run();
        p.code = code; p.status = 'pending';
      }
    }
    // 입금 완료 알림 + 현금영수증 신청
    if (body.notify) {
      const wantRcpt = body.receipt !== false;
      const phone = !wantRcpt ? null
        : (body.receiptPhone ? String(body.receiptPhone).replace(/[^0-9]/g, '') : (u.phone || null));
      await env.DB.prepare('UPDATE payments SET receipt_phone=?, requested=? WHERE email=?')
        .bind(phone, now(), u.email).run();
      p.receipt_phone = phone || '';
      // 관리자에게 입금 확인 요청 메일
      try {
        await notifyAdmins(env,
          '[스마트 YOU] ' + EXAM + ' 입금확인 요청 · 코드 ' + p.code,
          adminAlertHtml(EXAM + ' 입금확인 요청', [
            ['코드', p.code],
            ['금액', BANK.amount.toLocaleString('ko-KR') + '원'],
            ['계정', u.email],
          ]));
      } catch (e) {}
    }
    return json({
      status: p.status, code: p.code, amount: BANK.amount,
      bank: BANK.bank, account: BANK.account, holder: BANK.holder,
      receipt_phone: p.receipt_phone || u.phone || '',
      paid: activePaid(u) ? 1 : 0, paidUntil: u.paid_until || null,
    });
  }

  /* ── 풀이 기록 저장·불러오기 (KV) ── */
  if (path === '/save') {
    const u = await userByToken(env, body.token);
    if (!u) return err('세션이 만료되었습니다.', 401);
    const s = JSON.stringify(body.state || {});
    if (s.length > MAX_STATE) return err('저장 용량을 초과했습니다.', 413);
    // 기기 여러 대가 서로 덮지 않게 몇 번째 저장인지(rev)를 견준다. 예전에 KV 에 둔 기록은 처음 저장할 때 이리로 옮겨 온다
    const rev = await writeBox(env, u.email, 'exam', s, body.base);
    if (rev) return json({ ok: true, rev });
    const now = await readBox(env, u.email, 'exam');
    return json({ rev: now ? now.rev : 0, state: now ? JSON.parse(now.v) : null }, 409);
  }
  if (path === '/load') {
    const u = await userByToken(env, body.token);
    if (!u) return err('세션이 만료되었습니다.', 401);
    const now = await readBox(env, u.email, 'exam');
    if (now && body.rev === now.rev) return json({ rev: now.rev });      // 기기가 본 뒤로 달라진 것이 없다
    const raw = now ? now.v : await env.KV.get('state:' + u.email);
    return rawJson('{"rev":' + (now ? now.rev : 0) + ',"state":' + (raw || 'null') + '}');
  }

  /* ── 기기끼리 이어 보기 — 교재에서 읽은 절과 2차 답안 ── */
  if (path.startsWith('/box/')) return handleBox(env, path, body, { json, err }, ['book', 'essay']);

  /* ── 전체 콘텐츠 (이용권 필요) ── */
  if (path === '/content') {
    const u = await userByToken(env, body.token);
    if (!u) return err('로그인이 필요합니다.', 401);
    if (!activePaid(u)) return err('이용권 결제 후 이용할 수 있습니다.', 402);
    const doc = String(body.doc || 'exam');
    if (!DOCS.includes(doc)) return err('알 수 없는 콘텐츠입니다.');
    const raw = await env.KV.get('content:' + doc);
    if (!raw) return err('콘텐츠가 아직 준비되지 않았습니다.', 503);
    // raw 는 이미 JSON 문자열 → 재파싱 없이 그대로 감싸 보낸다
    return rawJson('{"ok":true,"data":' + raw + '}');
  }

  /* ── 관리자 ── */
  if (path === '/admin/login') {
    if (!env.ADMIN_PASSWORD) return err('서버에 ADMIN_PASSWORD 가 설정되지 않았습니다.', 500);
    // 공개 주소라 무차별 대입을 막는다. 같은 IP 에서 5회 틀리면 15분 잠근다.
    const fkey = 'adminfail:' + (request.headers.get('CF-Connecting-IP') || 'unknown');
    const fails = parseInt(await env.KV.get(fkey), 10) || 0;
    if (fails >= ADMIN_MAX_FAIL) {
      return err('로그인 시도가 너무 많습니다. 15분 뒤에 다시 시도해 주세요.', 429);
    }
    // 시크릿을 터미널에서 넣을 때 줄바꿈이 딸려 들어가는 일이 있어 양쪽을 다듬어 비교한다
    if (!timingEqual(String(body.password || '').trim(), String(env.ADMIN_PASSWORD).trim())) {
      await env.KV.put(fkey, String(fails + 1), { expirationTtl: ADMIN_LOCK_SEC });
      return err('비밀번호가 틀립니다.', 401);
    }
    await env.KV.delete(fkey);
    const token = randHex(24);
    await env.DB.prepare('INSERT INTO admin_sessions(token,created) VALUES(?,?)').bind(token, now()).run();
    return json({ adminToken: token });
  }
  if (path === '/admin/list') {
    if (!(await adminOk(env, body.adminToken))) return err('관리자 인증이 필요합니다.', 401);
    const { results } = await env.DB.prepare(
      `SELECT p.email, p.code, p.amount, p.status, p.receipt_phone, p.requested, p.approved,
              p.mail_kind, p.mail_at, p.mail_ok, p.mail_err,
              u.paid, u.paid_until, u.phone
       FROM payments p LEFT JOIN users u ON u.email = p.email
       ORDER BY (p.status='pending') DESC, p.requested DESC LIMIT 200`).all();
    return json({ rows: results || [], amount: BANK.amount });
  }
  if (path === '/admin/customers') {
    if (!(await adminOk(env, body.adminToken))) return err('관리자 인증이 필요합니다.', 401);
    const { results } = await env.DB.prepare(
      `SELECT u.email, u.phone, u.paid, u.paid_until, u.created,
              p.code, p.status AS pay_status, p.receipt_phone, p.requested, p.approved
       FROM users u LEFT JOIN payments p ON p.email = u.email
       ORDER BY u.created DESC LIMIT 5000`).all();
    return json({ rows: results || [] });
  }
  if (path === '/admin/deposits') {
    if (!(await adminOk(env, body.adminToken))) return err('관리자 인증이 필요합니다.', 401);
    const { results } = await env.DB.prepare(
      'SELECT id, raw, amount, code, matched_email, status, created FROM deposits ORDER BY created DESC LIMIT 100').all();
    return json({ rows: results || [] });
  }
  if (path === '/admin/approve' || path === '/admin/reject') {
    if (!(await adminOk(env, body.adminToken))) return err('관리자 인증이 필요합니다.', 401);
    const email = String(body.email || '').trim().toLowerCase();
    const u = await env.DB.prepare('SELECT email FROM users WHERE email=?').bind(email).first();
    if (!u) return err('해당 사용자를 찾을 수 없습니다.', 404);
    if (path === '/admin/approve') {
      const until = await approveUser(env, email);
      return json({ ok: true, paidUntil: until, mail: await mailOf(env, email) });
    }
    await env.DB.prepare('UPDATE users SET paid=0, paid_until=NULL WHERE email=?').bind(email).run();
    await env.DB.prepare('UPDATE payments SET status=? WHERE email=?').bind('rejected', email).run();
    try { await notifyUser(env, 'reject', email, 0); } catch (e) {}
    return json({ ok: true, mail: await mailOf(env, email) });
  }

  /* 계정 삭제 — 시험 계정 정리용. 입금 로그(deposits)는 증빙이라 남긴다. */
  if (path === '/admin/delete') {
    if (!(await adminOk(env, body.adminToken))) return err('관리자 인증이 필요합니다.', 401);
    const emails = [...new Set((Array.isArray(body.emails) ? body.emails : [])
      .map(e => String(e || '').trim().toLowerCase()).filter(Boolean))].slice(0, 200);
    if (!emails.length) return err('삭제할 대상이 없습니다.');
    const marks = emails.map(() => '?').join(',');
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM sessions WHERE email IN (${marks})`).bind(...emails),
      env.DB.prepare(`DELETE FROM payments WHERE email IN (${marks})`).bind(...emails),
      env.DB.prepare(`DELETE FROM users    WHERE email IN (${marks})`).bind(...emails),
    ]);
    await dropBoxes(env, emails);
    await Promise.all(emails.map(e => env.KV.delete('state:' + e)));  // 풀이 기록도 함께
    return json({ ok: true, n: emails.length });
  }

  return err('알 수 없는 요청입니다.', 404);
}

export default {
  async fetch(request, env) {
    let url = new URL(request.url);
    /* smart-yourtest.com/sonsa/* 로 들어온 요청은 접두사를 떼고 평소대로 처리한다.
       workers.dev 주소로 들어오면 접두사가 없으므로 이 블록을 그냥 지나간다. */
    let prefixed = false;
    if (url.pathname === '/sonsa') return Response.redirect(url.origin + '/sonsa/', 301);
    if (url.pathname.startsWith('/sonsa/')) {
      prefixed = true;
      url = new URL(url.toString());
      url.pathname = url.pathname.slice(6) || '/';       // '/sonsa' 6글자
      request = new Request(url.toString(), request);
    }
    if (url.pathname.startsWith('/api/')) {
      if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
      if (request.method !== 'POST') return err('POST 요청만 허용됩니다.', 405);
      try {
        return await handleApi(request, env, url.pathname.replace(/^\/api/, ''));
      } catch (e) {
        return err('서버 오류: ' + (e && e.message ? e.message : String(e)), 500);
      }
    }
    if (env.ASSETS) {
      const res = await env.ASSETS.fetch(request);
      /* 정적 자산 쪽은 '/exam2.html' → '/exam2' 처럼 스스로 되돌려보내는 일이 있는데,
         그 주소에는 /sonsa 가 빠져 있어 엉뚱한 곳으로 간다. 접두사를 다시 붙여 준다. */
      if (prefixed && res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('Location');
        if (loc && loc.startsWith('/') && !loc.startsWith('/sonsa/')) {
          const h = new Headers(res.headers);
          h.set('Location', '/sonsa' + loc);
          return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
        }
      }
      return res;
    }
    return new Response('Not found', { status: 404 });
  },
};
