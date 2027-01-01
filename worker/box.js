/* 스마트 YOU — 기기끼리 이어 보기: 계정마다 이름 붙은 칸 하나에 글 한 덩이를 둔다.
 *  · rev 는 저장할 때마다 1 씩 오른다. 기기는 '내가 본 rev' 를 함께 보내고, 그사이 다른 기기가 고쳤으면
 *    저장하지 않고 409 와 지금 내용을 돌려준다. 합치는 일은 기기가 한다(public/sync.js).
 *  · 관계랩(rel:*) 칸에는 고객 기기에서 잠근 글만 들어온다. 여는 열쇠는 고객의 비밀번호로만 풀리고 서버에는 없다.
 *  · 공인중개사 저장소와 손해사정사 저장소에 같은 파일이 있다. */
const MAX_BOX = 1700000;             // D1 한 줄 한도 2MB 안쪽

/* 통째로 저장하는 풀이 기록의 지문 — 기기가 본 것과 지금 것이 같은지 견준다 */
export async function stamp(s) {
  if (!s) return '';
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return [...d.subarray(0, 8)].map(x => x.toString(16).padStart(2, '0')).join('');
}

let ready = false;
export async function ensureBox(env) {
  if (ready) return;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS user_box (
    email TEXT NOT NULL, box TEXT NOT NULL, v TEXT NOT NULL, rev INTEGER NOT NULL, updated INTEGER NOT NULL,
    PRIMARY KEY (email, box))`).run();
  ready = true;
}
export const readBox = async (env, email, box) => {
  await ensureBox(env);
  return env.DB.prepare('SELECT v, rev FROM user_box WHERE email=? AND box=?').bind(email, box).first();
};
/* base: 기기가 본 rev(0 이면 아직 없음). undefined 면 묻지 않고 덮어쓴다(예전 화면이 보낸 저장) */
export async function writeBox(env, email, box, v, base) {
  await ensureBox(env);
  const t = Math.floor(Date.now() / 1000);
  let r;
  if (base === undefined) {
    r = await env.DB.prepare(`INSERT INTO user_box(email,box,v,rev,updated) VALUES(?,?,?,1,?)
      ON CONFLICT(email,box) DO UPDATE SET v=excluded.v, rev=user_box.rev+1, updated=excluded.updated RETURNING rev`).bind(email, box, v, t).first();
  } else if (!base) {
    r = await env.DB.prepare(`INSERT INTO user_box(email,box,v,rev,updated) VALUES(?,?,?,1,?)
      ON CONFLICT(email,box) DO NOTHING RETURNING rev`).bind(email, box, v, t).first();
  } else {
    r = await env.DB.prepare('UPDATE user_box SET v=?, rev=rev+1, updated=? WHERE email=? AND box=? AND rev=? RETURNING rev')
      .bind(v, t, email, box, base).first();
  }
  return r ? r.rev : 0;
}
/* 지운 고객의 칸도 지운다. like: 칸 이름 앞부분(없으면 모두) */
export async function dropBoxes(env, emails, like) {
  await ensureBox(env);
  for (const e of emails) await env.DB.prepare('DELETE FROM user_box WHERE email=? AND box LIKE ?').bind(e, (like || '') + '%').run();
}

export async function handleBox(env, path, body, h, names) {
  const s = body.token ? await env.DB.prepare('SELECT u.email FROM sessions s JOIN users u ON u.email=s.email WHERE s.token=?')
    .bind(String(body.token)).first() : null;
  if (!s) return h.err('세션이 만료되었습니다. 다시 로그인해 주세요.', 401);
  const box = String(body.box || '');
  if (!names.includes(box)) return h.err('알 수 없는 저장 칸입니다.');
  if (path === '/box/get') {
    const r = await readBox(env, s.email, box);
    if (!r) return h.json({ rev: 0 });
    return h.json(r.rev === body.rev ? { rev: r.rev } : { rev: r.rev, v: r.v });
  }
  if (path === '/box/put') {
    const v = body.v, base = Number.isInteger(body.base) && body.base >= 0 ? body.base : -1;
    if (typeof v !== 'string' || base < 0) return h.err('저장할 내용이 올바르지 않습니다.');
    if (new TextEncoder().encode(v).length > MAX_BOX) return h.err('저장 용량을 초과했습니다.', 413);
    const rev = await writeBox(env, s.email, box, v, base);
    if (rev) return h.json({ rev });
    const now = await readBox(env, s.email, box);
    return h.json(now ? { rev: now.rev, v: now.v } : { rev: 0 }, 409);
  }
  return h.err('알 수 없는 요청입니다.', 404);
}
