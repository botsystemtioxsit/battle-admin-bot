// Маршруты /recorder-report (программа → Worker) и /recorder-link (панель → Worker) внутри настоящего Worker.
// Подставные: Google (токен) и база (в памяти). Запуск: node cloudflare-worker/role-gateway/test/recorder-link-worker.test.mjs
import crypto from 'node:crypto';
import worker from '../src/index.js';

const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const BOT_TOKEN = '123456:TEST-TOKEN';
const env = {
  BOT_TOKEN, OWNER_IDS: '100',
  FIREBASE_SERVICE_ACCOUNT: JSON.stringify({ client_email: 'sa@test.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }),
};
const DB_HOST = 'https://zolotaya-kletka-default-rtdb.firebaseio.com';
const db = { users: { 100: { role: 'superadmin' }, 200: { role: 'admin' } } };
function setPath(path, value) {
  const parts = path.split('/').filter(Boolean); let n = db;
  for (let i = 0; i < parts.length - 1; i++) { if (typeof n[parts[i]] !== 'object' || n[parts[i]] === null) n[parts[i]] = {}; n = n[parts[i]]; }
  if (value === null) delete n[parts.at(-1)]; else n[parts.at(-1)] = value;
}
const dbGet = (path) => path.split('/').filter(Boolean).reduce((n, k) => (n && typeof n === 'object' ? n[k] : undefined), db) ?? null;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url); const method = (init.method || 'GET').toUpperCase();
  if (url.href.startsWith('https://oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }));
  if (url.origin === DB_HOST) {
    const path = decodeURIComponent(url.pathname).replace(/\.json$/, '').replace(/^\//, '');
    if (url.searchParams.get('access_token') !== 'tok') return new Response('{"error":"Permission denied"}', { status: 401 });
    if (method === 'GET') return new Response(JSON.stringify(dbGet(path)));
    if (method === 'PUT') { setPath(path, JSON.parse(init.body)); return new Response(init.body); }
    if (method === 'DELETE') { setPath(path, null); return new Response('null'); }
  }
  return new Response('not faked: ' + method + ' ' + url.href, { status: 599 });
};

let bad = 0;
const t = (name, cond, extra) => { console.log(cond ? 'PASS' : 'FAIL', name, cond ? '' : JSON.stringify(extra)); if (!cond) bad++; };
function initData(userId) {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: Number(userId), first_name: 'T' }), query_id: 'q' });
  const check = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  const sec = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  params.set('hash', crypto.createHmac('sha256', sec).update(check).digest('hex'));
  return params.toString();
}
async function post(path, body, raw) {
  const res = await worker.fetch(new Request('https://gw.test' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw ?? JSON.stringify(body) }), env);
  return { status: res.status, json: await res.json().catch(() => null) };
}
const link = (who, body) => post('/recorder-link', { initData: initData(who), ...body });

const ID = 'a1b2c3d4e5f60718', SECRET = crypto.randomBytes(24).toString('hex'), KEY = ID + '.' + SECRET;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

let r = await link(200, { action: 'list' });
t('админ не видит отчёты', r.status === 403, r);
r = await post('/recorder-link', { action: 'list' });
t('без личности — 401', r.status === 401, r);
r = await link(100, { action: 'list' });
t('владелец: список пуст', r.status === 200 && r.json.items.length === 0, r);

r = await link(100, { action: 'pair', key: 'не ключ', name: 'x' });
t('плохой ключ не принимается', r.status === 400 && !db.recorders, r);
r = await link(100, { action: 'pair', key: KEY, name: 'Ноутбук\nвладельца' });
t('ключ принят', r.status === 200 && r.json.id === ID, r);
t('в базе только хеш секрета, самого секрета нет', db.recorders[ID].h === sha(SECRET) && !JSON.stringify(db).includes(SECRET), db.recorders);
t('имя очищено от перевода строки', db.recorders[ID].name === 'Ноутбук владельца', db.recorders[ID]);
r = await link(100, { action: 'pair', key: KEY, name: 'ещё раз' });
t('второй раз тот же ключ — отказ', r.status === 400, r);

// отчёты от программы
const rep = (extra = {}) => post('/recorder-report', { id: ID, secret: SECRET, ver: '1.0.3', state: 'запись идёт', lines: ['[12:00] запись включена', '[12:05] всё хорошо'], ...extra });
r = await post('/recorder-report', { id: ID, secret: 'a'.repeat(48), state: 's' });
t('неверный секрет — 401, отчёта нет', r.status === 401 && !db.recorderReports, r);
r = await post('/recorder-report', { id: 'ffffffffffffffff', secret: SECRET, state: 's' });
t('неизвестный номер — тот же 401 (не выдаём, что существует)', r.status === 401 && r.json.error === (await post('/recorder-report', { id: ID, secret: 'a'.repeat(48), state: 's' })).json.error, r);
r = await post('/recorder-report', null, '{не json');
t('битый JSON — 400', r.status === 400, r);
r = await post('/recorder-report', null, JSON.stringify({ id: ID, secret: SECRET, state: 'x'.repeat(30000) }));
t('слишком большой отчёт — 413', r.status === 413, r);
r = await rep();
t('отчёт принят и записан', r.status === 200 && db.recorderReports[ID].state === 'запись идёт' && db.recorderReports[ID].lines.length === 2 && db.recorderReports[ID].ver === '1.0.3', { r, rep: db.recorderReports });
t('в отчёте нет секрета', !JSON.stringify(db.recorderReports).includes(SECRET));
r = await rep({ state: 'второй подряд' });
t('слишком частые отчёты — 429, прежний не затёрт', r.status === 429 && db.recorderReports[ID].state === 'запись идёт', r);
db.recorderReports[ID].at -= 20000;
r = await post('/recorder-report', { id: ID, secret: SECRET });
t('пустой отчёт — 400', r.status === 400, r);
r = await rep({ state: 'с подделкой', lines: ['а\n[12:09] ПОДДЕЛЬНАЯ', '\u202eтекст'] });
t('перевод строки в журнале не рождает вторую строку', r.status === 200 && db.recorderReports[ID].lines.length === 2 && !db.recorderReports[ID].lines.some((l) => l.includes('\n')), db.recorderReports[ID]);

// панель видит отчёт
r = await link(100, { action: 'list' });
const it = r.json.items[0];
t('владелец видит программу: имя, состояние, строки, «на связи»', it && it.name === 'Ноутбук владельца' && it.status === 'online' && it.state === 'с подделкой' && it.lines.length === 2 && it.ver === '1.0.3', r.json);
t('в списке для панели нет хеша ключа', !JSON.stringify(r.json).includes(sha(SECRET)));
db.recorderReports[ID].at = Date.now() - 10 * 60 * 1000;
r = await link(100, { action: 'list' });
t('давно не писала — «нет связи»', r.json.items[0].status === 'offline', r.json);

// лимит программ
for (let i = 0; i < 9; i++) await link(100, { action: 'pair', key: i.toString(16).padStart(16, '0') + '.' + 'b'.repeat(40), name: 'n' + i });
r = await link(100, { action: 'pair', key: '1234567812345678.' + 'c'.repeat(40), name: 'лишняя' });
t('больше десяти программ подключить нельзя', r.status === 400 && Object.keys(db.recorders).length === 10, r);

// отвязать
r = await link(200, { action: 'unpair', id: ID });
t('админ отвязать не может', r.status === 403 && db.recorders[ID], r);
r = await link(100, { action: 'unpair', id: '../x' });
t('плохой номер при отвязке — 400', r.status === 400, r);
r = await link(100, { action: 'unpair', id: ID });
t('отвязана: хеш и отчёт стёрты', r.status === 200 && !db.recorders[ID] && !db.recorderReports[ID], r);
r = await rep();
t('после отвязки старый ключ больше не работает', r.status === 401, r);
r = await link(100, { action: 'что-то' });
t('неизвестное действие — 400', r.status === 400, r);

console.log(bad ? `\nПровалено: ${bad}` : '\nALL PASS');
process.exit(bad ? 1 : 0);
