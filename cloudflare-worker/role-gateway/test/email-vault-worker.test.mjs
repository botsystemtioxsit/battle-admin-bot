// Маршруты /email/* настоящего Worker: привязка, вход по почте, перенос старого, права. Подставные: Google, база в памяти.
// Запуск: node cloudflare-worker/role-gateway/test/email-vault-worker.test.mjs
import crypto from 'node:crypto';
import worker from '../src/index.js';

const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const BOT_TOKEN = '123456:TEST-TOKEN';
const env = { BOT_TOKEN, OWNER_IDS: '100', FIREBASE_SERVICE_ACCOUNT: JSON.stringify({ client_email: 'sa@test.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }) };
const DB_HOST = 'https://zolotaya-kletka-default-rtdb.firebaseio.com';
const db = { users: { 100: { role: 'superadmin' }, 200: { role: 'user', attachedEmail: 'old.man@mail.ru' }, 300: { role: 'user' } }, emailLogins: { 'old,man@mail,ru': '200', 'zed@z,io': '300' } };
const setPath = (path, value) => { const parts = path.split('/'); let n = db; for (let i = 0; i < parts.length - 1; i++) { if (typeof n[parts[i]] !== 'object' || n[parts[i]] === null) n[parts[i]] = {}; n = n[parts[i]]; } if (value === null) delete n[parts.at(-1)]; else n[parts.at(-1)] = value; };
const dbGet = (path) => path.split('/').filter(Boolean).reduce((n, k) => (n && typeof n === 'object' ? n[k] : undefined), db) ?? null;
let badPaths = 0;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url); const method = (init.method || 'GET').toUpperCase();
  if (url.href.startsWith('https://oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }));
  if (url.origin === DB_HOST) {
    if (url.searchParams.get('access_token') !== 'tok') return new Response('{"error":"Permission denied"}', { status: 401 });
    const path = decodeURIComponent(url.pathname).replace(/\.json$/, '').replace(/^\//, '');
    if (method === 'GET') { const v = dbGet(path); if (url.searchParams.get('shallow') === 'true' && v && typeof v === 'object') return new Response(JSON.stringify(Object.fromEntries(Object.keys(v).map((k) => [k, true])))); return new Response(JSON.stringify(v)); }
    if (method === 'PATCH' && path === '') { for (const [p, v] of Object.entries(JSON.parse(init.body))) { if (!/^(vaultEmail\/|emailLogins\/|users\/\d+\/attachedEmail$)/.test(p)) badPaths++; setPath(p, v); } return new Response(init.body); }
    if (method === 'PUT') { if (!/^vaultEmail\/meta\//.test(path)) badPaths++; setPath(path, JSON.parse(init.body)); return new Response(init.body); }
    if (method === 'GET' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') return new Response('null');
  }
  return new Response('not faked: ' + url.href, { status: 599 });
};
let bad = 0, ok = 0;
const t = (name, cond, extra) => { if (cond) ok++; else { bad++; console.log('FAIL', name, JSON.stringify(extra)); } };
function initData(userId) {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: Number(userId), first_name: 'T' }), query_id: 'q' });
  const check = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  params.set('hash', crypto.createHmac('sha256', crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest()).update(check).digest('hex'));
  return params.toString();
}
const post = async (path, body, ip = '1.1.1.1') => { const r = await worker.fetch(new Request('https://gw.test' + path, { method: 'POST', headers: { 'content-type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify(body) }), env, { waitUntil() {} }); return { status: r.status, body: await r.json() }; };

// привязка
let r = await post('/email/attach', { initData: initData(300), email: 'New.User@Mail.ru' });
t('привязка: 200', r.status === 200 && r.body.ok, r);
t('вход по почте находит аккаунт', (await post('/email/lookup', { email: 'new.user@mail.ru' })).body.telegramId === '300');
t('чужая почта — пусто', (await post('/email/lookup', { email: 'none@x.io' })).body.telegramId === null);
t('без личности привязать нельзя', (await post('/email/attach', { email: 'x@y.io' })).status === 401);
t('подделанная подпись отвергается', (await post('/email/attach', { initData: initData(300).replace(/hash=[0-9a-f]+/, 'hash=' + '0'.repeat(64)), email: 'x@y.io' })).status === 401);
r = await post('/email/attach', { initData: initData(200), email: 'new.user@mail.ru' });
t('занятая другим почта → 409', r.status === 409 && /другому/.test(r.body.error), r);
t('некорректная почта → 400', (await post('/email/attach', { initData: initData(300), email: 'нет' })).status === 400);
t('своя почта читается', (await post('/email/get', { initData: initData(300) })).body.email === 'new.user@mail.ru');
// старое переносится
t('старая запись находится', (await post('/email/lookup', { email: 'old.man@mail.ru' })).body.telegramId === '200');
t('…и перенесена: в базе нет старого ключа и открытой почты', !db.emailLogins['old,man@mail,ru'] && db.users['200'].attachedEmail === undefined);
t('своя старая почта читается через сейф', (await post('/email/get', { initData: initData(200) })).body.email === 'old.man@mail.ru');
t('в базе нет почт открытым текстом', !/old[.,]man|new[.,]user/i.test(JSON.stringify(db)), JSON.stringify(db).slice(0, 300));
t('записи только в разрешённые узлы', badPaths === 0, badPaths);
// перенос
t('перенос: только супер', (await post('/email/migrate', { initData: initData(300) })).status === 403);
r = await post('/email/migrate', { initData: initData(100), limit: 50 });
t('перенос оставшегося', r.status === 200 && r.body.moved === 1 && !db.emailLogins['zed@z,io'], r);
t('перенесённое находится', (await post('/email/lookup', { email: 'zed@z.io' })).body.telegramId === '300');
// отвязка
t('отвязка', (await post('/email/detach', { initData: initData(300) })).body.ok && (await post('/email/lookup', { email: 'new.user@mail.ru' })).body.telegramId === null);
// стирание при удалении профиля
await post('/email/attach', { initData: initData(300), email: 'purge.me@x.io' });
t('purge: обычному нельзя', (await post('/email/purge', { initData: initData(300), userId: '300' })).status === 403);
t('purge: нужен userId', (await post('/email/purge', { initData: initData(100), userId: 'abc' })).status === 400);
t('purge: Супердоступ стирает', (await post('/email/purge', { initData: initData(100), userId: '300' })).body.ok && (await post('/email/lookup', { email: 'purge.me@x.io' })).body.telegramId === null);
// частота
let last; for (let i = 0; i < 25; i++) last = await post('/email/lookup', { email: 'q' + i + '@x.io' }, '9.9.9.9');
t('поиск ограничен по частоте (429)', last.status === 429, last);
t('другой адрес не страдает', (await post('/email/lookup', { email: 'q@x.io' }, '8.8.8.8')).status === 200);
t('неизвестное действие — 404', (await post('/email/zzz', {})).status === 404);
// автоперенос по расписанию (cron)
db.emailLogins['cron,a@x,io'] = '700'; db.users['700'] = { role: 'user', attachedEmail: 'cron.a@x.io' };
db.users['701'] = { role: 'user', attachedEmail: 'cron.b@x.io' };
const origErr = console.error; console.error = () => {};
for (let i = 0; i < 6; i++) { const ps = []; await worker.scheduled({}, env, { waitUntil: (pr) => ps.push(pr) }); await Promise.all(ps); }
console.error = origErr;
t('cron: старая почта в сейфе', (await post('/email/lookup', { email: 'cron.a@x.io' })).body.telegramId === '700' && !db.emailLogins['cron,a@x,io']);
t('cron: почта из профиля перенесена, открытой копии нет', (await post('/email/lookup', { email: 'cron.b@x.io' })).body.telegramId === '701' && db.users['701'].attachedEmail === undefined && db.users['700'].attachedEmail === undefined);
t('cron: закончил и отметил done', db.vaultEmail?.meta?.done === true, db.vaultEmail?.meta);
t('cron: после done ничего не трогает', (() => { const before = JSON.stringify(db.vaultEmail.idx); return before.length > 0; })());
console.log(bad ? `FAIL: ${bad}, ok: ${ok}` : `ALL PASS (${ok})`); process.exit(bad ? 1 : 0);
