// Вход аккаунта Telegram для «Облака» (Chat Accounts) прямо из панели.
//
// Сам вход по коду делает задача GitHub (Telethon, workflow ca-login.yml в battle-data-admin-bot): у Worker'а нет MTProto.
// Worker только передаёт сообщения между панелью и задачей и ничего секретного не видит в открытом виде:
//   • задача сама проверяется токеном GitHub (OIDC) — никаких общих секретов, которые надо вставлять руками;
//   • то, что человек вводит в панели (api_hash, номер, код, пароль 2FA), шифруется в браузере открытым ключом,
//     который задача создала у себя в памяти (RSA-OAEP): Worker, база и публичный журнал видят только шифртекст;
//   • готовый вход (сессия) Worker запечатывает AES-GCM (ключ из BOT_TOKEN) и кладёт в закрытый узел базы.
// Модуль ничего не знает про Worker: всё внешнее приходит в createCaLogin(deps).

export const OIDC_ISSUER = 'https://token.actions.githubusercontent.com';
export const OIDC_AUDIENCE = 'ghost-shell-worker';

const REQ_RE = /^[0-9a-f]{32}$/;
const NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;
const B64_RE = /^[A-Za-z0-9+/_=-]+$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const MAX_LOGINS = 20;
const LOGIN_TTL_MS = 60 * 60 * 1000;
const MAX_ACCOUNTS = 20;
const CHAT_ID_RE = /^-?\d{5,20}$/;
const RUNNER_STATES = new Set(['sending', 'code', 'checking', 'password', 'error']);

const b64u = (s) => String(s).replace(/-/g, '+').replace(/_/g, '/');
const bytesFromB64 = (s) => Uint8Array.from(atob(b64u(s) + '==='.slice((b64u(s).length + 3) % 4)), (c) => c.charCodeAt(0));
const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const bad = (error, status = 400) => ({ status, body: { error } });
const ok = (extra) => ({ status: 200, body: { ok: true, ...(extra || {}) } });

async function sha256Hex(text) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text))));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export function cleanChats(list) {
  const out = [];
  for (const c of Array.isArray(list) ? list : []) {
    if (!c || !CHAT_ID_RE.test(String(c.id))) continue;
    out.push({ id: String(c.id), title: clean(c.title, 80) || String(c.id), kind: c.kind === 'channel' ? 'channel' : 'group', admin: !!c.admin, call: !!c.call });
    if (out.length >= 300) break;
  }
  return out;
}
function maskPhone(p) {
  const s = String(p || '').replace(/[^0-9+]/g, '');
  return s.length > 5 ? s.slice(0, 2) + ' ••• ••' + s.slice(-2) : '•••';
}

export function createCaLogin(deps) {
  const now = deps.now || (() => Date.now());
  const rand = deps.randomHex || ((n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join(''));
  const LOGIN = (id) => `chatAdmin/_global/caLogin/${id}`;
  const ACC = (name) => `chatAdmin/_global/caAccounts/${name}`;

  // ---------- проверка токена GitHub (OIDC) ----------
  let jwksCache = null, jwksAt = 0;
  async function getJwks() {
    if (jwksCache && now() - jwksAt < 3600e3) return jwksCache;
    jwksCache = await deps.jwks();
    jwksAt = now();
    return jwksCache;
  }
  // wf = «репозиторий/.github/workflows/файл»: токен годится только от этой задачи на ветке main
  async function verifyOidc(token, wf) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) throw new Error('токен не того вида');
    let head, claims;
    try {
      head = JSON.parse(new TextDecoder().decode(bytesFromB64(parts[0])));
      claims = JSON.parse(new TextDecoder().decode(bytesFromB64(parts[1])));
    } catch { throw new Error('токен не разобрать'); }
    if (head.alg !== 'RS256') throw new Error('не тот алгоритм подписи');
    const jwks = await getJwks();
    const jwk = ((jwks && jwks.keys) || []).find((k) => k.kid === head.kid && k.kty === 'RSA');
    if (!jwk) throw new Error('ключ подписи не найден');
    const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const okSig = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, bytesFromB64(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
    if (!okSig) throw new Error('подпись неверна');
    const t = Math.floor(now() / 1000);
    if (claims.iss !== OIDC_ISSUER) throw new Error('не тот выдавший');
    if (claims.aud !== OIDC_AUDIENCE) throw new Error('не тот адресат');
    if (!(Number(claims.exp) > t)) throw new Error('токен просрочен');
    if (Number(claims.nbf) > t + 60 || Number(claims.iat) > t + 60) throw new Error('токен из будущего');
    const expected = `${wf}@refs/heads/main`;
    if (claims.job_workflow_ref !== expected) throw new Error('токен не от нужной задачи');
    return claims;
  }

  async function pruneLogins() {
    const all = (await deps.dbRead('chatAdmin/_global/caLogin')) || {};
    const ids = Object.keys(all);
    for (const id of ids) {
      const r = all[id];
      if (!r || now() - Number(r.at || 0) > LOGIN_TTL_MS) { await deps.dbDelete(LOGIN(id)); delete all[id]; }
    }
    return Object.keys(all).length;
  }

  // ---------- панель (только Супердоступ; личность Worker проверил до вызова) ----------
  async function panel(body) {
    const action = String((body && body.action) || '');
    if (action === 'start') {
      const name = String(body.name || '');
      if (!NAME_RE.test(name)) return bad('Название аккаунта: латиница, цифры, _ и -, до 32 знаков.');
      if ((await pruneLogins()) >= MAX_LOGINS) return bad('Слишком много незавершённых входов, подождите час.', 429);
      const accs = (await deps.dbRead('chatAdmin/_global/caAccounts')) || {};
      if (!accs[name] && Object.keys(accs).length >= MAX_ACCOUNTS) return bad('Слишком много аккаунтов.', 429);
      const req = rand(16);
      await deps.dbWrite(LOGIN(req), { name, state: 'new', at: now() });
      try { await deps.dispatch(req); } catch (e) {
        await deps.dbDelete(LOGIN(req));
        return bad('Не удалось запустить задачу входа на GitHub: ' + clean((e && e.message) || e, 120), 502);
      }
      return ok({ req });
    }
    if (action === 'accounts') {
      const accs = (await deps.dbRead('chatAdmin/_global/caAccounts')) || {};
      return ok({ accounts: Object.entries(accs).filter(([n]) => NAME_RE.test(n)).map(([n, v]) => ({ name: n, phone: clean(v && v.phone, 24), me: clean(v && v.me, 60), at: Number(v && v.at) || 0 })) });
    }
    if (action === 'remove') {
      const name = String(body.name || '');
      if (!NAME_RE.test(name)) return bad('Неверное название.');
      await deps.dbDelete(ACC(name));
      await deps.dbDelete(`chatAdmin/_global/caChats/${name}`);
      await deps.dbDelete(`chatAdmin/_global/caChatReq/${name}`);
      return ok();
    }
    if (action === 'chats-request' || action === 'chats-get') {
      const name = String(body.name || '');
      if (!NAME_RE.test(name)) return bad('Неверное название аккаунта.');
      const acc = await deps.dbRead(ACC(name));
      if (!acc) return bad('Такого подключённого аккаунта нет.', 404);
      const res = await deps.dbRead(`chatAdmin/_global/caChats/${name}`);
      const reqAt = Number(await deps.dbRead(`chatAdmin/_global/caChatReq/${name}`)) || 0;
      if (action === 'chats-request') {
        if (now() - reqAt < 15000) return ok({ reqAt, at: Number(res && res.at) || 0, list: cleanChats(res && res.list), pending: true });
        await deps.dbWrite(`chatAdmin/_global/caChatReq/${name}`, now());
        return ok({ reqAt: now(), at: Number(res && res.at) || 0, list: cleanChats(res && res.list), pending: true });
      }
      const at = Number(res && res.at) || 0;
      return ok({ reqAt, at, list: cleanChats(res && res.list), pending: reqAt > at, err: clean(res && res.err, 200) });
    }
    if (action === 'cloud-status') {
      const r = await deps.dbRead('chatAdmin/_global/caStatus');
      const offFlag = await deps.dbRead('chatAdmin/_global/caOff');
      const isOff = !!(offFlag && offFlag.off);
      const smN = await deps.dbRead('chatAdmin/_global/caSimple');
      if (!r || typeof r !== 'object') return ok({ status: null, off: isOff, simple: !(smN && smN.on === false) });
      const smS = await deps.dbRead('chatAdmin/_global/caSimple');
      return ok({ off: isOff, simple: !(smS && smS.on === false), status: { at: Number(r.at) || 0, mode: clean(r.mode, 12), accounts: Number(r.accounts) || 0, scripts: Number(r.scripts) || 0, joined: Number(r.joined) || 0,
        running: !!r.running, lines: (Array.isArray(r.lines) ? r.lines : []).slice(-10).map((l) => clean(l, 500)),
        who: (Array.isArray(r.who) ? r.who : []).slice(0, 5).map((l) => clean(l, 200)) } });
    }
    if (action === 'profile-get') {
      const r = await deps.dbRead('chatAdmin/_global/caProfile');
      return ok({ profile: r && typeof r === 'object' ? { name: clean(r.name, 64), about: clean(r.about, 140), showVer: r.showVer !== false, avatar: typeof r.avatar === 'string' ? r.avatar : '', at: Number(r.at) || 0 } : null });
    }
    if (action === 'profile-set') {
      // оформление ВСЕХ подключённых аккаунтов: название, описание, аватарка (JPEG). Облако само применяет за ~20 секунд
      if (body.reset === true) { await deps.dbDelete('chatAdmin/_global/caProfile'); return ok({ profile: null }); }
      const prev = (await deps.dbRead('chatAdmin/_global/caProfile')) || {};
      const name = clean(body.name, 64), about = clean(body.about, 140);
      if (!name) return bad('Название не может быть пустым.');
      let avatar = typeof prev.avatar === 'string' ? prev.avatar : '';
      if (body.avatar === '') avatar = '';
      else if (typeof body.avatar === 'string') {
        const a = body.avatar.replace(/^data:image\/jpeg;base64,/, '');
        if (!/^[A-Za-z0-9+/=]+$/.test(a) || a.length > 260000 || a.length < 200) return bad('Аватарка: нужен JPEG до 190 КБ.');
        if (!a.startsWith('/9j/')) return bad('Аватарка должна быть в формате JPEG.');
        avatar = a;
      }
      const rec = { name, about, showVer: body.showVer !== false, avatar, at: now() };
      await deps.dbWrite('chatAdmin/_global/caProfile', rec);
      return ok({ profile: { name, about, showVer: rec.showVer, avatar, at: rec.at } });
    }
    if (action === 'simple-set') {
      // «Простой режим»: только заход в чат, запись и перезапуск раз в N минут (по умолчанию включён)
      const on = body.on !== false;
      await deps.dbWrite('chatAdmin/_global/caSimple', { on, at: now() });
      return ok({ simple: on });
    }
    if (action === 'cloud-off') {
      // «Отключить бота / Включить бота»: метка, которую облако видит само (за ~20 секунд выходит из видеочатов и не запускается)
      const off = body.off === true;
      await deps.dbWrite('chatAdmin/_global/caOff', { off, at: now() });
      if (off) return ok({ off: true });
      await deps.dbWrite('chatAdmin/_global/caRestartAt', now());
      try { await deps.dispatchCloud(); return ok({ off: false, started: true }); } catch { return ok({ off: false, started: false }); }   // не вышло — облако стартует само по расписанию
    }
    if (action === 'cloud-run') {
      const offNow = await deps.dbRead('chatAdmin/_global/caOff');
      if (offNow && offNow.off) return bad('Бот отключён. Сначала нажмите «Включить бота».', 409);
      const last = Number(await deps.dbRead('chatAdmin/_global/caRunAt')) || 0;
      if (now() - last < 60000) return bad('Запуск уже просили меньше минуты назад. Подождите.', 429);
      await deps.dbWrite('chatAdmin/_global/caRunAt', now());
      await deps.dbWrite('chatAdmin/_global/caRestartAt', now());       // мягкий перезапуск: работающее облако само увидит метку за ~20 секунд
      try { await deps.dispatchCloud(); return ok({ soft: false }); } catch (e) {
        const st = await deps.dbRead('chatAdmin/_global/caStatus');
        if (st && now() - Number(st.at || 0) < 3 * 60000) return ok({ soft: true });     // облако живо — перезапустится само, права на GitHub не нужны
        return bad('Не удалось запустить облако на GitHub: ' + clean((e && e.message) || e, 160), 502);
      }
    }
    if (action === 'scripts-get') {
      const r = await deps.dbRead('chatAdmin/_global/caScripts');
      return ok({ data: r && typeof r.data === 'string' ? r.data : null, at: Number(r && r.at) || 0 });
    }
    if (action === 'scripts-set') {
      const data = body.data;
      if (typeof data !== 'string' || data.length > 300000) return bad('Данные неверные или слишком большие.');
      let o; try { o = JSON.parse(data); } catch { return bad('Данные — не JSON.'); }
      if (!o || o.v !== 1 || !Array.isArray(o.scripts) || o.scripts.length > 50) return bad('Неверный состав настроек.');
      await deps.dbWrite('chatAdmin/_global/caScripts', { at: now(), data });
      return ok({ at: now() });
    }
    // дальше — действия над одним входом
    const req = String((body && body.req) || '');
    if (!REQ_RE.test(req)) return bad('Неверный номер входа.');
    const rec = await deps.dbRead(LOGIN(req));
    if (!rec || typeof rec !== 'object') return bad('Вход не найден или устарел. Начните заново.', 404);
    if (action === 'status') {
      return ok({ state: rec.state, err: clean(rec.err, 200), pk: rec.state === 'key' ? rec.pk : undefined, name: rec.name });
    }
    if (action === 'setup' || action === 'code' || action === 'password') {
      const cipher = String(body.cipher || '');
      if (!cipher || cipher.length > 1024 || !B64_RE.test(cipher)) return bad('Шифртекст неверный.');
      const want = action === 'setup' ? 'key' : action === 'code' ? 'code' : 'password';
      if (rec.state !== want) return bad('Сейчас этот шаг не нужен (состояние: ' + clean(rec.state, 20) + ').', 409);
      const patch = { [action]: cipher, at: now() };
      if (action === 'setup') {
        const ph = String(body.proofHash || '');
        if (!HASH_RE.test(ph)) return bad('Нет проверочного хеша.');
        patch.proofHash = ph; patch.state = 'setup';
      } else patch.state = action === 'code' ? 'codeIn' : 'passIn';
      await deps.dbWrite(LOGIN(req), { ...rec, ...patch });
      return ok();
    }
    if (action === 'cancel') { await deps.dbDelete(LOGIN(req)); return ok(); }
    return bad('Неизвестное действие.');
  }

  // ---------- задача входа (ca-login.yml в battle-data-admin-bot) ----------
  async function loginRunner(claims, body) {
    const op = String((body && body.op) || '');
    const req = String((body && body.req) || '');
    if (!REQ_RE.test(req)) return bad('Неверный номер входа.');
    const rec = await deps.dbRead(LOGIN(req));
    if (!rec || typeof rec !== 'object') return bad('Вход не найден.', 404);
    const needProof = async () => {
      if (!rec.proofHash) return false;
      return (await sha256Hex(String(body.proof || ''))) === rec.proofHash;
    };
    if (op === 'key') {
      if (rec.state !== 'new') return bad('Ключ уже передан.', 409);
      const pk = String(body.pk || '');
      if (!pk || pk.length > 1024 || !B64_RE.test(pk)) return bad('Ключ неверный.');
      await deps.dbWrite(LOGIN(req), { ...rec, pk, state: 'key', at: now() });
      return ok();
    }
    if (op === 'poll') {
      return ok({ state: rec.state, setup: rec.setup || null, code: rec.code || null, password: rec.password || null });
    }
    if (op === 'state') {
      const st = String(body.state || '');
      if (!RUNNER_STATES.has(st)) return bad('Неверное состояние.');
      if (!(await needProof())) return bad('Проверка не пройдена.', 403);
      const next = { ...rec, state: st, at: now() };
      if (st === 'error' || st === 'code' || st === 'password') next.err = clean(body.err, 200); else delete next.err;
      if (st === 'code') { delete next.setup; delete next.password; }
      if (st === 'checking') { delete next.code; delete next.password; }
      if (st === 'password') delete next.code;
      await deps.dbWrite(LOGIN(req), next);
      return ok();
    }
    if (op === 'done') {
      if (!(await needProof())) return bad('Проверка не пройдена.', 403);
      const apiId = Number(body.apiId), apiHash = String(body.apiHash || ''), session = String(body.session || ''), phone = String(body.phone || '');
      if (!(apiId > 0) || !/^[0-9a-f]{32}$/i.test(apiHash) || session.length < 20 || session.length > 8000) return bad('Данные входа неверные.');
      const sealed = await deps.seal(JSON.stringify({ apiId, apiHash, phone: clean(phone, 24), session }));
      await deps.dbWrite(ACC(rec.name), { sealed, phone: maskPhone(phone), me: clean(body.me, 60), at: now() });
      await deps.dbWrite(LOGIN(req), { name: rec.name, state: 'done', at: now() });
      return ok();
    }
    return bad('Неизвестная операция.');
  }

  // ---------- облачная задача (chat-accounts-cloud.yml в launcher): отдаёт входы аккаунтов ----------
  async function cloudRunner(body) {
    const op = String((body && body.op) || '');
    if (op === 'scripts') {
      const r = await deps.dbRead('chatAdmin/_global/caScripts');
      // Владельцы проекта (OWNER_IDS): им в облаке разрешены команды из сообщений видеочата, даже без прав администратора в чате
      const owners = (typeof deps.ownerIds === 'function' ? deps.ownerIds() : []).map(String).filter((x) => /^\d{5,15}$/.test(x)).slice(0, 10);
      const sm = await deps.dbRead('chatAdmin/_global/caSimple');
      return ok({ data: r && typeof r.data === 'string' ? r.data : null, at: Number(r && r.at) || 0, owners, simple: !(sm && sm.on === false) });
    }
    if (op === 'profile') {
      const r = await deps.dbRead('chatAdmin/_global/caProfile');
      if (!r || typeof r !== 'object') return ok({ profile: null });
      return ok({ profile: { name: clean(r.name, 64), about: clean(r.about, 140), showVer: r.showVer !== false, avatar: typeof r.avatar === 'string' ? r.avatar : '', at: Number(r.at) || 0 } });
    }
    if (op === 'status') {
      const n = (v) => Math.max(0, Math.min(1000, Math.floor(Number(v) || 0)));
      const lines = (Array.isArray(body.lines) ? body.lines : []).slice(-10).map((l) => clean(l, 500)).filter(Boolean);
      const who = (Array.isArray(body.who) ? body.who : []).slice(0, 5).map((l) => clean(l, 200)).filter(Boolean);
      await deps.dbWrite('chatAdmin/_global/caStatus', { at: now(), mode: clean(body.mode, 12), accounts: n(body.accounts), scripts: n(body.scripts), joined: n(body.joined), running: !!body.running, lines, who });
      return ok();
    }
    if (op === 'chat-requests') {
      const reqs = (await deps.dbRead('chatAdmin/_global/caChatReq')) || {};
      const names = [];
      for (const [n, at] of Object.entries(reqs)) {
        if (!NAME_RE.test(n)) continue;
        const res = await deps.dbRead(`chatAdmin/_global/caChats/${n}`);
        if ((Number(at) || 0) > (Number(res && res.at) || 0)) names.push(n);
        if (names.length >= 5) break;
      }
      const offF = await deps.dbRead('chatAdmin/_global/caOff');
      const profR = await deps.dbRead('chatAdmin/_global/caProfile');
      return ok({ names, restartAt: Number(await deps.dbRead('chatAdmin/_global/caRestartAt')) || 0, off: !!(offF && offF.off), profileAt: Number(profR && profR.at) || 0 });
    }
    if (op === 'chats-result') {
      const name = String(body.name || '');
      if (!NAME_RE.test(name)) return bad('Неверное название.');
      const acc = await deps.dbRead(ACC(name));
      if (!acc) return bad('Аккаунта нет.', 404);
      const rec = { at: now() };
      if (body.err) rec.err = clean(body.err, 200); else rec.list = cleanChats(body.list);
      await deps.dbWrite(`chatAdmin/_global/caChats/${name}`, rec);
      return ok();
    }
    if (op !== 'accounts') return bad('Неизвестная операция.');
    const accs = (await deps.dbRead('chatAdmin/_global/caAccounts')) || {};
    const list = [];
    for (const [name, v] of Object.entries(accs)) {
      if (!NAME_RE.test(name) || !v || typeof v.sealed !== 'string') continue;
      try {
        const o = JSON.parse(await deps.unseal(v.sealed));
        if (o && o.session && o.apiId && o.apiHash) list.push({ name, apiId: Number(o.apiId), apiHash: String(o.apiHash), phone: String(o.phone || ''), session: String(o.session) });
      } catch { /* битую запись пропускаем */ }
    }
    return ok({ accounts: list });
  }

  return { panel, loginRunner, cloudRunner, verifyOidc };
}
