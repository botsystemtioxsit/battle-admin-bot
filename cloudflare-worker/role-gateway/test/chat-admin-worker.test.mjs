// Админ-бот чатов внутри настоящего Worker: вебхук Telegram → обработка, маршрут /chat-admin для панели, самолечение вебхука в /health.
// Подставные: Google (токен), база (в памяти, пакетная запись с путями и increment), Telegram Bot API.
// Запуск: node cloudflare-worker/role-gateway/test/chat-admin-worker.test.mjs
import crypto from 'node:crypto';
import worker from '../src/index.js';

const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const BOT_TOKEN = '123456:TEST-TOKEN';
const OWNER = '100';
const env = {
  BOT_TOKEN, OWNER_IDS: OWNER, GITHUB_TOKEN: 'ghp_test',
  FIREBASE_SERVICE_ACCOUNT: JSON.stringify({ client_email: 'sa@test.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }),
};
const DB_HOST = 'https://zolotaya-kletka-default-rtdb.firebaseio.com';
const BOT_ID = 7000000001;
const CHAT = -1001234567890, KEY = String(CHAT);

const db = { users: { 100: { role: 'superadmin' }, 200: { role: 'admin' }, 600: { role: 'user' } } };
const dbWrites = [];
function setPath(path, value) {
  const parts = path.split('/');
  let n = db;
  for (let i = 0; i < parts.length - 1; i++) { if (typeof n[parts[i]] !== 'object' || n[parts[i]] === null) n[parts[i]] = {}; n = n[parts[i]]; }
  const last = parts.at(-1);
  if (value === null) delete n[last];
  else if (value && typeof value === 'object' && value['.sv'] && value['.sv'].increment !== undefined) n[last] = (Number(n[last]) || 0) + value['.sv'].increment;
  else n[last] = value;
}
const dbGet = (path) => path.split('/').filter(Boolean).reduce((n, k) => (n && typeof n === 'object' ? n[k] : undefined), db) ?? null;

const tg = []; // вызовы Bot API
const ghDispatches = [];
const ghKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const ghJwk = { ...ghKeys.publicKey.export({ format: 'jwk' }), kid: 'gh1' };
function ghJwt(wf, over = {}) {
  const b = (x) => Buffer.from(x).toString('base64url');
  const n = Math.floor(Date.now() / 1000);
  const h = b(JSON.stringify({ alg: 'RS256', kid: 'gh1' }));
  const p = b(JSON.stringify({ iss: 'https://token.actions.githubusercontent.com', aud: 'ghost-shell-worker', exp: n + 300, iat: n, nbf: n, job_workflow_ref: wf + '@refs/heads/main', ...over }));
  return h + '.' + p + '.' + crypto.sign('sha256', Buffer.from(h + '.' + p), ghKeys.privateKey).toString('base64url');
}
let webhookInfo = { url: 'https://gw.test/telegram-webhook', allowed_updates: ['message', 'callback_query'], pending_update_count: 0 };
const memberStatus = { 100: 'creator', 200: 'administrator', 300: 'member', 400: 'member', 700: 'creator', [BOT_ID]: 'administrator' };
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  const method = (init.method || 'GET').toUpperCase();
  if (url.href.startsWith('https://oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }));
  if (url.origin === DB_HOST) {
    const authed = url.searchParams.get('access_token') === 'tok';
    if (method === 'GET' && !/\.json$/.test(url.pathname)) return new Response('<!doctype html><html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } });   // как настоящий Firebase: без .json отдаёт страницу, а не данные
    const path = decodeURIComponent(url.pathname).replace(/\.json$/, '').replace(/^\//, '');
    if (method === 'GET') return new Response(JSON.stringify(dbGet(path) ?? null));
    if (!authed) return new Response('{"error":"Permission denied"}', { status: 401 });
    if (method === 'PATCH' && path === '') { const u = JSON.parse(init.body); dbWrites.push(u); for (const [p, v] of Object.entries(u)) setPath(p, v); return new Response(init.body); }
    if (method === 'PATCH' && path !== '') { for (const [k, v] of Object.entries(JSON.parse(init.body))) setPath(path + '/' + k, v); return new Response(init.body); }
    if (method === 'PUT') { setPath(path, JSON.parse(init.body)); return new Response(init.body); }
    if (method === 'DELETE') { setPath(path, null); return new Response('null'); }
  }
  if (url.href === 'https://api.github.com/repos/botsystemtioxsit/battle-data-admin-bot/actions/workflows/ca-login.yml/dispatches') { ghDispatches.push(JSON.parse(init.body)); return new Response(null, { status: 204 }); }
  if (url.href === 'https://token.actions.githubusercontent.com/.well-known/jwks') return new Response(JSON.stringify({ keys: [ghJwk] }));
  const m = /^https:\/\/api\.telegram\.org\/bot[^/]+\/(\w+)$/.exec(url.href);
  if (m) {
    const payload = init.body ? JSON.parse(init.body) : {};
    tg.push({ method: m[1], payload });
    if (m[1] === 'getMe') return new Response(JSON.stringify({ ok: true, result: { id: BOT_ID, username: 'my_bot' } }));
    if (m[1] === 'getWebhookInfo') return new Response(JSON.stringify({ ok: true, result: webhookInfo }));
    if (m[1] === 'setWebhook') { webhookInfo = { ...webhookInfo, url: payload.url, allowed_updates: payload.allowed_updates }; return new Response(JSON.stringify({ ok: true, result: true })); }
    if (m[1] === 'getChatMember') { let s = memberStatus[payload.user_id]; if (payload.user_id === 700 && String(payload.chat_id) !== '-1009998887776') s = 'member'; if (payload.user_id === 200 && String(payload.chat_id) === '-1009998887776') s = 'member'; return new Response(JSON.stringify(s ? { ok: true, result: { status: s, can_restrict_members: true, can_delete_messages: true, can_invite_users: true, can_pin_messages: false } } : { ok: false, description: 'user not found' })); }
    if (m[1] === 'getChatMemberCount') return new Response(JSON.stringify({ ok: true, result: 42 }));
    if (m[1] === 'getChat' && payload.chat_id === '@ghostchat') return new Response(JSON.stringify({ ok: true, result: { id: -1007770001112, title: 'Ghost чат', type: 'supergroup' } }));
    if (m[1] === 'getChat' && String(payload.chat_id).startsWith('@')) return new Response(JSON.stringify({ ok: false, description: 'Bad Request: chat not found' }));
    if (m[1] === 'getChat') return new Response(JSON.stringify({ ok: true, result: { id: payload.chat_id, title: 'Наш чат', type: 'supergroup', permissions: { can_send_messages: true } } }));
    if (m[1] === 'sendMessage') return new Response(JSON.stringify({ ok: true, result: { message_id: 1000 + tg.length } }));
    return new Response(JSON.stringify({ ok: true, result: true }));
  }
  return new Response('not faked: ' + method + ' ' + url.href, { status: 599 });
};

let bad = 0;
const t = (name, cond, extra) => { console.log(cond ? 'PASS' : 'FAIL', name, cond ? '' : JSON.stringify(extra)); if (!cond) bad++; };
const secret = crypto.createHmac('sha256', Buffer.from(BOT_TOKEN)).update('telegram-webhook-v1').digest('hex');
async function hook(update, withSecret = true) {
  const res = await worker.fetch(new Request('https://gw.test/telegram-webhook', { method: 'POST', headers: { 'content-type': 'application/json', ...(withSecret ? { 'X-Telegram-Bot-Api-Secret-Token': secret } : {}) }, body: JSON.stringify(update) }), env);
  return res.status;
}
function initData(userId) {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: Number(userId), first_name: 'T' }), query_id: 'q' });
  const check = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  const sec = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  params.set('hash', crypto.createHmac('sha256', sec).update(check).digest('hex'));
  return params.toString();
}
async function panel(body) {
  const res = await worker.fetch(new Request('https://gw.test/chat-admin', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), env);
  return { status: res.status, json: await res.json().catch(() => null) };
}
const sentTexts = () => tg.filter((c) => c.method === 'sendMessage').map((c) => c.payload.text);
const grp = (from, text, extra = {}) => ({ update_id: 1, message: { message_id: 5, chat: { id: CHAT, type: 'supergroup', title: 'Наш чат' }, from: { id: from, first_name: 'U' + from }, date: Math.floor(Date.now() / 1000), text, ...extra } });

// ----- вебхук -----
t('вебхук без секрета отклоняется', (await hook(grp(100, '/admin_on'), false)) === 401);
t('/admin_on от чужого: ответа нет, база не тронута', (await hook(grp(300, '/admin_on'))) === 200 && sentTexts().length === 0 && !db.chatAdmin);
t('/admin_on от владельца: чат включён', (await hook(grp(100, '/admin_on'))) === 200 && db.chatAdmin?.[KEY]?.meta?.enabled === true && sentTexts().at(-1).includes('включены'), db.chatAdmin);
t('при включении вебхук получил chat_member и my_chat_member', webhookInfo.allowed_updates.includes('chat_member') && webhookInfo.allowed_updates.includes('my_chat_member'), webhookInfo);

await hook(grp(300, 'просто текст'));
t('сообщение в включённом чате считается', db.chatAdmin[KEY].daily[new Date().toISOString().slice(0, 10)]?.messages === 1 && db.chatAdmin[KEY].users['300'].messages === 1, db.chatAdmin[KEY]);
t('текст сообщения не сохранён', !JSON.stringify(db.chatAdmin).includes('просто текст'));

const before = sentTexts().length;
await hook(grp(300, '/start'));
t('обычная команда /start в группе идёт старым путём (не перехвачена)', sentTexts().length >= before); // старый обработчик групп ответит или промолчит — главное, что не упало

await hook({ update_id: 2, chat_member: { chat: { id: CHAT, type: 'supergroup', title: 'Наш чат' }, from: { id: 300, first_name: 'Вася' }, date: Math.floor(Date.now() / 1000),
  old_chat_member: { status: 'left', user: { id: 300, first_name: 'Вася' } }, new_chat_member: { status: 'member', user: { id: 300, first_name: 'Вася' } },
  invite_link: { invite_link: 'https://t.me/+TOPSECRET', name: 'Реклама', creator: { id: 100, first_name: 'Владелец' } } } });
const today = new Date().toISOString().slice(0, 10);
t('chat_member: вход по ссылке записан', db.chatAdmin[KEY].daily[today].joins === 1 && db.chatAdmin[KEY].daily[today].how_invite === 1 && Object.values(db.chatAdmin[KEY].links)[0].name === 'Реклама', db.chatAdmin[KEY]);
t('ссылка целиком нигде не хранится', !JSON.stringify(db.chatAdmin).includes('TOPSECRET'));

await hook({ update_id: 3, my_chat_member: { chat: { id: CHAT, type: 'supergroup', title: 'Новое имя' }, from: { id: 100, first_name: 'В' }, date: 1, old_chat_member: { status: 'member', user: { id: BOT_ID } }, new_chat_member: { status: 'kicked', user: { id: BOT_ID } } } });
t('my_chat_member: бот удалён — состояние записано', db.chatAdmin[KEY].meta.botStatus === 'kicked' && db.chatAdmin[KEY].meta.title === 'Новое имя', db.chatAdmin[KEY].meta);

// ----- /health чинит вебхук -----
webhookInfo = { url: 'https://gw.test/telegram-webhook', allowed_updates: ['message', 'callback_query'], pending_update_count: 0 };
const hr = await (await worker.fetch(new Request('https://gw.test/health'), env)).json();
t('/health: наш вебхук без chat_member переустановлен', hr.telegramWebhook?.reapplied === true && webhookInfo.allowed_updates.includes('chat_member'), { hr, webhookInfo });
t('/health: команды администраторов чата выставлены', tg.some((c) => c.method === 'setMyCommands' && c.payload.scope.type === 'all_chat_administrators' && c.payload.commands.some((x) => x.command === 'stats')));

// ----- маршрут панели -----
let r = await panel({ action: 'status' });
t('/chat-admin без личности — 401', r.status === 401, r);
r = await panel({ initData: initData(200), action: 'status' });
t('/chat-admin: админ (не владелец) — 403', r.status === 403, r);
r = await panel({ initData: initData(100), action: 'status', chatId: CHAT });
t('/chat-admin status: вебхук, права бота, число участников', r.status === 200 && r.json.webhook.ours === true && r.json.webhook.chatMemberUpdates === true && r.json.chat.botStatus === 'administrator' && r.json.chat.canRestrict === true && r.json.chat.memberCount === 42, r);
r = await panel({ initData: initData(100), action: 'enable', chatId: CHAT });
t('/chat-admin enable: чат включён из панели', r.json.ok === true && db.chatAdmin[KEY].meta.enabled === true, r);
r = await panel({ initData: initData(100), action: 'set', chatId: CHAT, key: 'links', value: 'on' });
t('/chat-admin set links on', r.json.ok === true && db.chatAdmin[KEY].meta.cfg.links === true, r);
r = await panel({ initData: initData(100), action: 'set', chatId: CHAT, key: 'rules', value: 'Правило 1' });
t('/chat-admin set rules (текст)', r.json.ok === true && db.chatAdmin[KEY].meta.cfg.rules === 'Правило 1', r);
r = await panel({ initData: initData(100), action: 'set', chatId: CHAT, key: '__proto__', value: 'on' });
t('/chat-admin set: чужой ключ — 400', r.status === 400, r);
r = await panel({ initData: initData(100), action: 'mod', mod: 'mute', chatId: CHAT, userId: '400', name: 'Петя', minutes: 15, reason: 'флуд' });
const mute = tg.filter((c) => c.method === 'restrictChatMember').at(-1);
t('/chat-admin mod mute: Telegram получил ограничение на 15 минут', r.json.ok === true && mute && mute.payload.user_id === 400 && Math.abs(mute.payload.until_date - (Date.now() / 1000 + 900)) < 5, { r, mute });
const modEv = Object.values(Object.values(db.chatAdmin[KEY].events).flatMap((d) => Object.values(d))).find((e) => e.t === 'mod' && e.action === 'mute');
t('/chat-admin mod: действие записано от имени «панель» с id владельца', modEv && modEv.id === OWNER && modEv.name === 'панель' && modEv.target.id === '400', modEv);
r = await panel({ initData: initData(100), action: 'mod', mod: 'ban', chatId: CHAT, userId: '../etc' });
t('/chat-admin mod: плохой id — 400', r.status === 400, r);
r = await panel({ initData: initData(100), action: 'mod', mod: 'ban', chatId: CHAT, userId: String(OWNER) });
t('/chat-admin mod: владельца банить нельзя', r.json.ok === false && !tg.some((c) => c.method === 'banChatMember'), r);
// ----- бан везде -----
const GV = '4000000001';
db.users[GV] = { firstName: 'Вася', status: 'active', role: 'user' };
r = await panel({ initData: initData(200), action: 'gban', userId: GV, reason: 'x' });
t('бан везде: админ (не владелец) — 403 и ничего не изменено', r.status === 403 && db.users[GV].status === 'active' && !db.videochat, r);
r = await panel({ initData: initData(100), action: 'gban', userId: GV, name: 'Вася', username: 'vasya', reason: 'реклама казино' });
const gbans = tg.filter((c) => c.method === 'banChatMember' && c.payload.user_id === Number(GV));
t('бан везде: заблокирован во включённом чате', r.json.ok === true && gbans.length === 1 && gbans[0].payload.chat_id === CHAT, { r, gbans });
t('бан везде: в игре статус banned, в ВидеоЧате запрет без срока', db.users[GV].status === 'banned' && db.videochat.bans[GV].until === 0 && db.videochat.bans[GV].reason === 'реклама казино', { u: db.users[GV], vc: db.videochat });
t('бан везде: запись с причиной и кто поставил', db.chatAdmin._global.bans[GV].reason === 'реклама казино' && db.chatAdmin._global.bans[GV].by === OWNER && db.chatAdmin._global.bans[GV].game === 'banned', db.chatAdmin._global);
// вход человека из списка — не впускаем (бот видит chat_member)
tg.length = 0;
await hook({ update_id: 9, chat_member: { chat: { id: CHAT, type: 'supergroup', title: 'Наш чат' }, from: { id: Number(GV), first_name: 'Вася' }, date: Math.floor(Date.now() / 1000),
  old_chat_member: { status: 'left', user: { id: Number(GV), first_name: 'Вася' } }, new_chat_member: { status: 'member', user: { id: Number(GV), first_name: 'Вася' } } } });
t('вход человека из «бана везде»: бот банит и ничего не приветствует', tg.some((c) => c.method === 'banChatMember' && c.payload.user_id === Number(GV)) && !tg.some((c) => c.method === 'sendMessage'), tg);
r = await panel({ initData: initData(100), action: 'gban', userId: '200' });
t('бан везде: админа проекта нельзя', r.json.ok === false && db.users['200'].role === 'admin' && db.users['200'].status !== 'banned', r);
r = await panel({ initData: initData(100), action: 'gban', userId: String(OWNER) });
t('бан везде: себя (владельца) нельзя', r.json.ok === false, r);
r = await panel({ initData: initData(100), action: 'gban', userId: '../x' });
t('бан везде: плохой id — 400', r.status === 400, r);
r = await panel({ initData: initData(100), action: 'ungban', userId: GV });
t('разбан везде: игра снова active, ВидеоЧат открыт, запись убрана', r.json.ok === true && db.users[GV].status === 'active' && !(db.videochat.bans || {})[GV] && !(db.chatAdmin._global.bans || {})[GV], { r, u: db.users[GV], vc: db.videochat });
// ----- вход в панель владельца: заявки только от владельца -----
{
  const post = async (uid, rid) => (await worker.fetch(new Request('https://gw.test/login-notify', { method: 'POST', body: JSON.stringify({ telegramId: uid, requestId: rid }) }), env)).json();
  db.users['300'] = { firstName: 'Чужой', role: 'admin', loginRequests: { rA: { status: 'pending', requestedAt: Date.now(), app: 'owner', device: 'Chrome' } } };
  db.users[OWNER] = db.users[OWNER] || { firstName: 'Владелец', role: 'superadmin' };
  db.users[OWNER].loginRequests = { rB: { status: 'pending', requestedAt: Date.now(), app: 'owner', device: 'Chrome' }, rC: { status: 'pending', requestedAt: Date.now(), app: 'admin', device: 'Chrome' } };
  tg.length = 0;
  let o = await post('300', 'rA');
  t('панель владельца: заявка не от владельца — сообщение не уходит', o.sent === false && o.ownerOnly === true && !tg.some((c) => c.method === 'sendMessage'), { o, tg });
  tg.length = 0;
  o = await post(OWNER, 'rB');
  const sent = tg.find((c) => c.method === 'sendMessage');
  t('панель владельца: заявка владельца — сообщение приходит ему, с пометкой «ПАНЕЛЬ ВЛАДЕЛЬЦА»', o.sent === true && sent && String(sent.payload.chat_id) === OWNER && /ПАНЕЛЬ ВЛАДЕЛЬЦА/.test(sent.payload.text), { o, sent });
  tg.length = 0;
  o = await post(OWNER, 'rC');
  t('обычный вход в админ-панель по-прежнему работает', o.sent === true && /АДМИН-ПАНЕЛЬ/.test(tg.find((c) => c.method === 'sendMessage').payload.text), o);
  // /owner в личке: владельцу — кнопка панели, чужому — тишина
  tg.length = 0;
  await hook({ update_id: 5001, message: { message_id: 1, chat: { id: Number(OWNER), type: 'private' }, from: { id: Number(OWNER), first_name: 'В' }, text: '/owner' } });
  const ob = tg.find((c) => c.method === 'sendMessage');
  t('/owner: владельцу приходит кнопка панели владельца', ob && ob.payload.reply_markup.inline_keyboard[0][0].web_app.url.includes('/owner.html'), tg);
  tg.length = 0;
  await hook({ update_id: 5002, message: { message_id: 2, chat: { id: 300, type: 'private' }, from: { id: 300, first_name: 'Ч' }, text: '/owner' } });
  t('/owner: не владельцу — полная тишина', !tg.some((c) => c.method === 'sendMessage'), tg);

  // /chats в личке: любому — кнопка страницы владельцев чатов
  tg.length = 0;
  await hook({ update_id: 5003, message: { message_id: 3, chat: { id: 300, type: 'private' }, from: { id: 300, first_name: 'Ч' }, text: '/chats' } });
  const cb2 = tg.find((c) => c.method === 'sendMessage');
  t('/chats: любому приходит кнопка «Мои чаты»', cb2 && cb2.payload.reply_markup.inline_keyboard[0][0].web_app.url.includes('/chats.html'), tg);
}
// ----- бан по расписанию -----
{
  const SB = '4000000002', SB2 = '4000000003';
  db.users[SB] = { firstName: 'Петя', status: 'active', role: 'user' };
  const inFuture = Date.now() + 3600_000;
  let rr = await panel({ initData: initData(200), action: 'sched-add', userId: SB, at: inFuture });
  t('бан по расписанию: админ (не владелец) — 403, ничего не записано', rr.status === 403 && !(db.chatAdmin._global || {}).schedBans, rr);
  rr = await panel({ initData: initData(100), action: 'sched-add', userId: SB, at: inFuture, name: 'Петя', reason: 'не читал правила' });
  t('бан по расписанию: назначен, в игре пока всё в порядке', rr.json.ok === true && db.chatAdmin._global.schedBans[SB].at === Math.round(inFuture) && db.users[SB].status === 'active', rr);
  rr = await panel({ initData: initData(100), action: 'sched-add', userId: SB2, at: Date.now() - 3600_000 });
  t('бан по расписанию: время в прошлом отклонено', rr.json.ok === false && !(db.chatAdmin._global.schedBans || {})[SB2], rr);
  rr = await panel({ initData: initData(100), action: 'sched-add', userId: String(OWNER), at: inFuture });
  t('бан по расписанию: владельца нельзя', rr.json.ok === false, rr);
  rr = await panel({ initData: initData(100), action: 'sched-add', userId: '../x', at: inFuture });
  t('бан по расписанию: плохой id — 400', rr.status === 400, rr);
  rr = await panel({ initData: initData(100), action: 'sched-list' });
  t('бан по расписанию: виден в списке', rr.json.ok === true && rr.json.list.length === 1 && rr.json.list[0].id === SB && rr.json.list[0].reason === 'не читал правила', rr);
  rr = await panel({ initData: initData(100), action: 'sched-cancel', userId: SB });
  t('бан по расписанию: отмена убирает запись', rr.json.ok === true && !(db.chatAdmin._global.schedBans || {})[SB], rr);
  rr = await panel({ initData: initData(100), action: 'sched-cancel', userId: SB });
  t('бан по расписанию: повторная отмена — понятный отказ', rr.json.ok === false, rr);
  // время пришло: cron выполняет «бан везде» и убирает запись
  await panel({ initData: initData(100), action: 'sched-add', userId: SB, at: Date.now() + 1500, name: 'Петя', reason: 'не читал правила' });
  await panel({ initData: initData(100), action: 'enable', chatId: CHAT });
  let w2; tg.length = 0;
  await worker.scheduled({ cron: '* * * * *' }, env, { waitUntil: (p) => { w2 = p; } }); if (w2) await w2;
  t('бан по расписанию: раньше срока cron ничего не делает', db.users[SB].status === 'active' && !!db.chatAdmin._global.schedBans[SB], db.chatAdmin._global);
  await new Promise((res) => setTimeout(res, 1700));
  await worker.scheduled({ cron: '* * * * *' }, env, { waitUntil: (p) => { w2 = p; } }); if (w2) await w2;
  t('бан по расписанию: в срок — бан везде выполнен, запись снята', db.users[SB].status === 'banned' && !(db.chatAdmin._global.schedBans || {})[SB] && tg.some((c) => c.method === 'banChatMember' && c.payload.user_id === Number(SB)), { u: db.users[SB], g: db.chatAdmin._global });
  t('бан по расписанию: итог записан в журнал расписания', Object.values(db.chatAdmin._global.schedLog || {}).some((x) => x.id === SB && x.ok === true), db.chatAdmin._global.schedLog);
  await panel({ initData: initData(100), action: 'ungban', userId: SB });
}
r = await panel({ initData: initData(100), action: 'disable', chatId: CHAT });
t('/chat-admin disable', r.json.ok === true && db.chatAdmin[KEY].meta.enabled === false, r);
r = await panel({ initData: initData(100), action: 'enable', chatId: '../../users' });
t('/chat-admin: плохой chatId — 400', r.status === 400, r);


// ----- проверка «я не бот»: вебхук и cron -----
{
  await panel({ initData: initData(100), action: 'enable', chatId: CHAT });
  db.chatAdmin[KEY].meta.cfg = { captcha: true, welcome: true };
  db.chatAdmin[KEY].pending = undefined; delete db.chatAdmin[KEY].pending;
  tg.length = 0;
  const NEW = 800000001;
  const joinUpd = (id, n) => ({ update_id: n, chat_member: { chat: { id: CHAT, type: 'supergroup', title: 'Наш чат' }, from: { id, first_name: 'Новичок' }, date: Math.floor(Date.now() / 1000),
    old_chat_member: { status: 'left', user: { id, first_name: 'Новичок' } }, new_chat_member: { status: 'member', user: { id, first_name: 'Новичок' } } } });
  await hook(joinUpd(NEW, 20));
  const btn = tg.find((c) => c.method === 'sendMessage' && c.payload.reply_markup);
  t('вебхук: вход новичка → ограничение и кнопка «Я не бот»', tg.some((c) => c.method === 'restrictChatMember' && c.payload.user_id === NEW) && btn && btn.payload.reply_markup.inline_keyboard[0][0].callback_data === 'cap:' + NEW, tg.map((c) => c.method));
  t('вебхук: запись «ждём» в базе', db.chatAdmin[KEY].pending[NEW] && db.chatAdmin[KEY].pending[NEW].until > Date.now(), db.chatAdmin[KEY].pending);
  tg.length = 0;
  const st = await hook({ update_id: 21, callback_query: { id: 'cb1', from: { id: NEW, first_name: 'Новичок' }, data: 'cap:' + NEW, message: { message_id: 55, chat: { id: CHAT, type: 'supergroup', title: 'Наш чат' } } } });
  t('вебхук: нажатие кнопки доходит до проверки (не до входа по заявке)', st === 200 && tg.some((c) => c.method === 'restrictChatMember' && c.payload.user_id === NEW && c.payload.permissions.can_send_messages === true) && !db.chatAdmin[KEY].pending?.[NEW] && db.chatAdmin[KEY].users[NEW].verifiedAt > 0, { tg: tg.map((c) => c.method), p: db.chatAdmin[KEY].pending });
  t('вебхук: после проверки — приветствие и ответ на нажатие', sentTexts().length >= 1 && tg.some((c) => c.method === 'answerCallbackQuery' && c.payload.text.includes('Готово')), tg.map((c) => c.method));
  // не нажал: cron
  const SLOW = 800000002;
  await hook(joinUpd(SLOW, 22));
  db.chatAdmin[KEY].pending[SLOW].until = Date.now() - 1000;
  tg.length = 0;
  let waited = null;
  await worker.scheduled({ cron: '* * * * *' }, env, { waitUntil: (p) => { waited = p; } });
  await waited;
  t('cron (scheduled): не нажавший выгнан — бан и сразу разбан', tg.some((c) => c.method === 'banChatMember' && c.payload.user_id === SLOW) && tg.some((c) => c.method === 'unbanChatMember' && c.payload.user_id === SLOW && c.payload.only_if_banned === true), tg.map((c) => c.method + ':' + (c.payload.user_id || '')));
  t('cron: счётчик «не прошёл»', db.chatAdmin[KEY].daily[new Date().toISOString().slice(0, 10)].captcha_fail === 1, db.chatAdmin[KEY].daily);
  t('cron: все записанные пути безопасны', dbWrites.every((u) => Object.keys(u).every((k) => /^chatAdmin(\/[A-Za-z0-9_-]{1,64}){0,8}$/.test(k))), dbWrites.flatMap((u) => Object.keys(u)).filter((k) => !/^chatAdmin(\/[A-Za-z0-9_-]{1,64}){0,8}$/.test(k)));
  // чужая кнопка cap: из чата, где проверка не включена, ничего не ломает
  tg.length = 0;
  const st2 = await hook({ update_id: 23, callback_query: { id: 'cb2', from: { id: 1, first_name: 'X' }, data: 'cap:1', message: { message_id: 1, chat: { id: -100999, type: 'supergroup' } } } });
  t('вебхук: кнопка из чужого чата — спокойный ответ, без записи', st2 === 200 && tg.some((c) => c.method === 'answerCallbackQuery'), tg.map((c) => c.method));
}


// ----- чужие владельцы и права по приложениям (v5.43) -----
{
  const CHAT2 = -1009998887776, KEY2 = String(CHAT2);
  const post = async (path, body) => { const res = await worker.fetch(new Request('https://gw.test' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), env); return { status: res.status, json: await res.json().catch(() => null) }; };
  const grp2 = (from, text) => ({ update_id: 900, message: { message_id: 7, chat: { id: CHAT2, type: 'supergroup', title: 'Чужой чат' }, from: { id: from, first_name: 'U' + from }, date: Math.floor(Date.now() / 1000), text, entities: text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.split(' ')[0].length }] : undefined } });
  await hook(grp2(700, '/admin_on'));
  t('чужой владелец: создатель чата включил бота сам', db.chatAdmin?.[KEY2]?.meta?.enabled === true && db.chatAdmin._owners?.['700']?.[KEY2] && db.chatAdmin._global?.tenants?.[KEY2] && !db.chatAdmin._global?.chats?.[KEY2], db.chatAdmin?._global);
  let r = await post('/my-access', { initData: initData(700) });
  t('/my-access: у создателя чата — только свой чат, приложений нет', r.json.ok && r.json.chats.length === 1 && r.json.chats[0].id === KEY2 && !r.json.apps.chats && !r.json.superadmin, r);
  r = await post('/my-access', { initData: initData(200) });
  t('/my-access: администратор Telegram-чата сразу видит этот чат (сверка с Telegram)', r.json.ok && r.json.chats.some((c) => c.id === '-1001234567890' && c.mgr === true) && !r.json.chats.some((c) => c.id === KEY2), r);
  r = await post('/my-access', { initData: initData(100) });
  t('/my-access: владелец проекта — все приложения', r.json.superadmin === true && r.json.apps.chats && r.json.apps.gateway && r.json.apps.launcher, r);
  r = await panel({ initData: initData(700), action: 'set', chatId: CHAT2, key: 'links', value: 'on' });
  t('/chat-admin: создатель меняет настройки своего чата', r.json?.ok === true && db.chatAdmin[KEY2].meta.cfg.links === true, r);
  r = await panel({ initData: initData(700), action: 'set', chatId: CHAT, key: 'links', value: 'off' });
  t('/chat-admin: чужой чат (владельца проекта) — 403', r.status === 403, r);
  r = await panel({ initData: initData(700), action: 'gban', userId: '400' });
  t('/chat-admin: «бан везде» — только владелец проекта', r.status === 403, r);
  r = await panel({ initData: initData(700), action: 'enable', chatId: CHAT });
  t('/chat-admin: подключение по номеру — только владелец проекта', r.status === 403, r);
  r = await panel({ initData: initData(700), action: 'status', chatId: CHAT2 });
  t('/chat-admin: status своего чата доступен', r.status === 200 && r.json.chat, r);

  r = await panel({ initData: initData(700), action: 'keeper-add', chatId: '-1001112223334' });
  t('хранитель видеочата: чужой создатель чата — 403', r.status === 403, r);
  r = await panel({ initData: initData(100), action: 'keeper-add', chatId: 'мусор' });
  t('хранитель видеочата: плохой номер — отказ', r.status === 400, r);
  r = await panel({ initData: initData(100), action: 'keeper-add', chatId: '-1001112223334' });
  t('хранитель видеочата: владелец добавил группу', r.json?.ok === true && r.json.chats.includes('-1001112223334') && db.videochatKeeper?.chats?.['-1001112223334'], r);
  r = await panel({ initData: initData(100), action: 'keeper-off' });
  t('хранитель видеочата: выключен', r.json?.enabled === false && db.videochatKeeper.enabled === false, r);
  r = await panel({ initData: initData(100), action: 'keeper-remove', chatId: '-1001112223334' });
  t('хранитель видеочата: группа убрана', r.json?.ok === true && r.json.chats.length === 0 && !db.videochatKeeper.chats?.['-1001112223334'], r);
  for (const [label, link, want] of [['ссылка t.me/имя', 'https://t.me/ghostchat', '-1007770001112'], ['@имя', '@ghostchat', '-1007770001112'], ['ссылка на сообщение t.me/c/…', 'https://t.me/c/1234567890/55', '-1001234567890']]) {
    r = await panel({ initData: initData(100), action: 'keeper-add', link });
    t('хранитель видеочата: ' + label, r.json?.ok === true && r.json.added?.id === want && r.json.chats.includes(want), r);
    await panel({ initData: initData(100), action: 'keeper-remove', chatId: want });
  }
  r = await panel({ initData: initData(100), action: 'keeper-add', link: 't.me/ghostchat' });
  t('хранитель видеочата: имя группы запоминается', r.json?.titles?.['-1007770001112'] === 'Ghost чат', r);
  await panel({ initData: initData(100), action: 'keeper-remove', chatId: '-1007770001112' });
  r = await panel({ initData: initData(100), action: 'keeper-add', link: 'https://t.me/+AbCdEfGh123' });
  t('хранитель видеочата: приглашение по ссылке — понятный отказ', r.status === 400 && /t\.me\/c/.test(r.json?.error || ''), r);
  r = await panel({ initData: initData(100), action: 'keeper-add', link: 't.me/nosuchgroup' });
  t('хранитель видеочата: чужая/несуществующая группа — отказ', r.status === 400, r);
  r = await panel({ initData: initData(100), action: 'keeper-add', link: 'https://example.com/x' });
  t('хранитель видеочата: не ссылка Telegram — отказ', r.status === 400, r);
  {
    const CID = 'ab'.repeat(16);
    const call = (method, body, q = '') => worker.fetch(new Request('https://gw.test/ca-cloud' + q, method === 'GET' ? { method } : { method, body: JSON.stringify(body) }), env).then(async (x) => ({ status: x.status, json: await x.json().catch(() => null) }));
    let c = await call('GET', null, '?id=' + CID);
    t('облако Chat Accounts: пока пусто', c.json?.ok === true && c.json.data === null, c);
    c = await call('POST', { id: CID, data: JSON.stringify({ v: 1, scripts: [] }) });
    t('облако Chat Accounts: записано', c.json?.ok === true && db.chatAdmin?._global?.caCloud?.[CID]?.data, c);
    c = await call('GET', null, '?id=' + CID);
    t('облако Chat Accounts: читается обратно', c.json?.ok === true && JSON.parse(c.json.data).v === 1 && c.json.at > 0, c);
    c = await call('POST', { id: CID, data: JSON.stringify({ v: 2 }) });
    c = await call('GET', null, '?id=' + CID);
    t('облако Chat Accounts: перезапись', JSON.parse(c.json.data).v === 2, c);
    t('облако Chat Accounts: плохой номер', (await call('GET', null, '?id=../x')).status === 400 && (await call('POST', { id: 'zz', data: '{}' })).status === 400);
    t('облако Chat Accounts: не JSON и слишком большое', (await call('POST', { id: CID, data: 'не json' })).status === 400 && (await call('POST', { id: CID, data: '"' + 'x'.repeat(300001) + '"' })).status === 400);
  }

  // вход аккаунта для «Облака» из панели
  {
    const login = (initDataUser, body) => worker.fetch(new Request('https://gw.test/ca-login', { method: 'POST', body: JSON.stringify({ initData: initData(initDataUser), ...body }) }), env).then(async (x) => ({ status: x.status, json: await x.json().catch(() => null) }));
    const run = (jwt, body) => worker.fetch(new Request('https://gw.test/ca-run', { method: 'POST', headers: jwt ? { Authorization: 'Bearer ' + jwt } : {}, body: JSON.stringify(body) }), env).then(async (x) => ({ status: x.status, json: await x.json().catch(() => null) }));
    const LOGIN_WF = 'botsystemtioxsit/battle-data-admin-bot/.github/workflows/ca-login.yml';
    const CLOUD_WF = 'botsystemtioxsit/launcher/.github/workflows/chat-accounts-cloud.yml';
    t('вход аккаунта: не владельцу отказ', (await login(200, { action: 'start', name: 'acc1' })).status === 403);
    let r2 = await login(100, { action: 'start', name: 'acc1' });
    const REQ = r2.json?.req;
    t('вход аккаунта: владельцу запущено, задача на GitHub вызвана с номером', r2.status === 200 && /^[0-9a-f]{32}$/.test(REQ) && ghDispatches.at(-1)?.inputs?.req === REQ && ghDispatches.at(-1)?.ref === 'main', r2);
    t('вход аккаунта: запись в закрытом узле', db.chatAdmin?._global?.caLogin?.[REQ]?.state === 'new');
    t('вход аккаунта: без токена GitHub отказ', (await run('', { kind: 'login', op: 'poll', req: REQ })).status === 401);
    t('вход аккаунта: токен чужой задачи — отказ', (await run(ghJwt(CLOUD_WF), { kind: 'login', op: 'poll', req: REQ })).status === 401);
    t('вход аккаунта: токен облака не годится для входа и наоборот', (await run(ghJwt(LOGIN_WF), { kind: 'cloud', op: 'accounts' })).status === 401);
    t('вход аккаунта: неизвестный вид', (await run(ghJwt(LOGIN_WF), { kind: 'zzz' })).status === 400);
    t('вход аккаунта: задача передаёт ключ', (await run(ghJwt(LOGIN_WF), { kind: 'login', op: 'key', req: REQ, pk: 'QUJD' })).status === 200 && (await login(100, { action: 'status', req: REQ })).json?.state === 'key');
    t('вход аккаунта: готовый вход принимается и запечатывается', (await (async () => {
      const proof = 'p'.repeat(16); const ph = crypto.createHash('sha256').update(proof).digest('hex');
      await login(100, { action: 'setup', req: REQ, cipher: 'QUJDRA', proofHash: ph });
      const d = await run(ghJwt(LOGIN_WF), { kind: 'login', op: 'done', req: REQ, proof, apiId: 12345, apiHash: 'b'.repeat(32), phone: '+79990001122', session: 'S'.repeat(80), me: 'Я' });
      return d.status;
    })()) === 200 && /^v1\./.test(db.chatAdmin._global.caAccounts.acc1.sealed) && !JSON.stringify(db).includes('S'.repeat(80)));
    r2 = await run(ghJwt(CLOUD_WF), { kind: 'cloud', op: 'accounts' });
    t('вход аккаунта: облако получает расшифрованный вход', r2.status === 200 && r2.json.accounts.length === 1 && r2.json.accounts[0].session === 'S'.repeat(80) && r2.json.accounts[0].apiHash === 'b'.repeat(32), r2);
    r2 = await login(100, { action: 'accounts' });
    t('вход аккаунта: список для панели без секретов', r2.status === 200 && r2.json.accounts[0].name === 'acc1' && !/S{20}/.test(JSON.stringify(r2.json)), r2);
    t('вход аккаунта: удаление', (await login(100, { action: 'remove', name: 'acc1' })).status === 200 && !db.chatAdmin._global.caAccounts?.acc1);
  }
  r = await post('/admin-read', { initData: initData(700), path: 'chatAdmin', shallow: true });
  t('/admin-read: создателю виден только его чат в списке', r.status === 200 && Object.keys(r.json.data).join() === KEY2, r);
  r = await post('/admin-read', { initData: initData(700), path: 'chatAdmin/' + KEY2 + '/daily' });
  t('/admin-read: статистика своего чата читается', r.status === 200, r);
  for (const bad of ['chatAdmin/' + KEY + '/users', 'chatAdmin/_global/bans', 'chatAdmin/_owners', 'accessTokens', 'users', 'mailer', 'gatewayAccounts', 'launcherFeedback']) {
    r = await post('/admin-read', { initData: initData(700), path: bad });
    t('/admin-read: «' + bad + '» создателю чата закрыто', r.status === 403, r);
  }
  r = await post('/admin-read', { initData: initData(700), path: 'chatAdmin', shallow: false });
  t('/admin-read: весь узел chatAdmin целиком не отдаётся', r.status === 403, r);

  // управляющий: доступ к панели одного чата для другого человека
  r = await panel({ initData: initData(700), action: 'grant', chatId: CHAT2, userId: '800' });
  t('grant: создатель чата дал человеку доступ к панели своего чата', r.json?.ok === true && db.chatAdmin._owners?.['800']?.[KEY2]?.mgr === true, r);
  r = await post('/my-access', { initData: initData(800) });
  t('grant: у управляющего в /my-access появился этот чат', r.json.chats.length === 1 && r.json.chats[0].id === KEY2 && r.json.chats[0].mgr === true, r);
  r = await panel({ initData: initData(800), action: 'set', chatId: CHAT2, key: 'links', value: 'on' });
  t('управляющий: настройки своего чата меняет', r.json?.ok === true, r);
  for (const a of ['disable', 'grant', 'revoke', 'managers']) {
    r = await panel({ initData: initData(800), action: a, chatId: CHAT2, userId: '900' });
    t('управляющий: «' + a + '» — только создателю чата', r.status === 403, r);
  }
  r = await panel({ initData: initData(800), action: 'set', chatId: CHAT, key: 'links', value: 'on' });
  t('управляющий: чужие чаты закрыты', r.status === 403, r);
  r = await panel({ initData: initData(700), action: 'managers', chatId: CHAT2 });
  t('managers: создатель видит, кто управляет чатом', r.json?.managers?.some((m) => m.id === '800' && m.mgr === true) && r.json.managers.some((m) => m.id === '700' && m.mgr === false), r);
  r = await panel({ initData: initData(700), action: 'grant', chatId: CHAT, userId: '800' });
  t('grant: в чужом чате (не своём) создатель раздавать не может', r.status === 403, r);
  r = await panel({ initData: initData(100), action: 'revoke', chatId: CHAT2, userId: '700' });
  t('revoke: у создателя чата доступ не забрать', r.json?.ok === false && db.chatAdmin._owners['700'][KEY2], r);
  r = await panel({ initData: initData(700), action: 'revoke', chatId: CHAT2, userId: '800' });
  t('revoke: доступ управляющего снят', r.json?.ok === true && !db.chatAdmin._owners?.['800']?.[KEY2], r);
  r = await panel({ initData: initData(800), action: 'set', chatId: CHAT2, key: 'links', value: 'off' });
  t('после снятия доступа чат опять закрыт', r.status === 403, r);
  r = await panel({ initData: initData(100), action: 'grant', chatId: CHAT, userId: '800' });
  t('grant: владелец проекта может выдать доступ к любому чату', r.json?.ok === true && db.chatAdmin._owners['800'][KEY].mgr === true, r);
  r = await panel({ initData: initData(100), action: 'grant', chatId: CHAT, userId: '100' });
  t('grant: владельцу проекта выдавать не нужно', r.json?.ok === false, r);
  await panel({ initData: initData(100), action: 'revoke', chatId: CHAT, userId: '800' });

  // админ без права
  r = await post('/admin-read', { initData: initData(200), path: 'chatAdmin', shallow: true });
  t('админ без выданного права: чужие чаты не видны (только тот, где он админ в Telegram)', r.status === 200 && !(KEY2 in r.json.data), r);
  r = await post('/admin-read', { initData: initData(200), path: 'gatewayAccounts' });
  t('админ без права «VPN»: аккаунты шлюза закрыты', r.status === 403, r);
  r = await post('/gateway-block', { initData: initData(200), id: 'a'.repeat(24), blocked: true });
  t('админ без права «VPN»: блокировка — 403', r.status === 403, r);

  // выдача права
  r = await post('/app-grants', { initData: initData(200), action: 'set', userId: '200', app: 'chats', value: true });
  t('/app-grants: админ сам себе выдать не может', r.status === 403, r);
  r = await post('/app-grants', { initData: initData(100), action: 'set', userId: '600', app: 'chats', value: true });
  t('/app-grants: обычному игроку (не админ) выдать нельзя', r.status === 400, r);
  r = await post('/app-grants', { initData: initData(100), action: 'set', userId: '200', app: 'nope', value: true });
  t('/app-grants: неизвестное приложение — 400', r.status === 400, r);
  r = await post('/app-grants', { initData: initData(100), action: 'set', userId: '200', app: 'chats', value: true });
  t('/app-grants: Супердоступ выдал админу «Чаты»', r.json?.ok === true && db.appGrants?.['200']?.chats === true, r);
  r = await post('/admin-read', { initData: initData(200), path: 'chatAdmin', shallow: true });
  t('админ с «Чаты»: видит все чаты, но не служебные узлы', r.status === 200 && Object.keys(r.json.data).sort().join() === [KEY, KEY2].sort().join(), r);
  r = await post('/admin-read', { initData: initData(200), path: 'chatAdmin/_global/bans' });
  t('админ с «Чаты»: «бан везде» не читает', r.status === 403, r);
  r = await panel({ initData: initData(200), action: 'set', chatId: CHAT2, key: 'links', value: 'off' });
  t('админ с «Чаты»: настройки любого чата', r.json?.ok === true && db.chatAdmin[KEY2].meta.cfg.links === false, r);
  r = await panel({ initData: initData(200), action: 'gban', userId: '400' });
  t('админ с «Чаты»: «бан везде» всё равно только владельцу', r.status === 403, r);
  r = await post('/app-grants', { initData: initData(100), action: 'list' });
  t('/app-grants list', r.json?.data?.['200']?.chats === true, r);
  r = await post('/app-grants', { initData: initData(100), action: 'set', userId: '200', app: 'chats', value: false });
  r = await post('/admin-read', { initData: initData(200), path: 'chatAdmin/' + KEY2 + '/users' });
  t('право забрали — доступ пропал сразу', db.appGrants?.['200']?.chats === undefined && r.status === 403, r);
  // право на «VPN» — маршрут блокировки пропускает дальше проверки прав
  await post('/app-grants', { initData: initData(100), action: 'set', userId: '200', app: 'gateway', value: true });
  r = await post('/gateway-block', { initData: initData(200), id: 'a'.repeat(24), blocked: true });
  t('админ с «VPN»: блокировка не отвечает 403', r.status !== 403 && r.status !== 401, r);
  // понизили роль — выданное молчит
  db.users[200].role = 'user';
  r = await post('/admin-read', { initData: initData(200), path: 'gatewayAccounts' });
  t('понизили роль — выданные приложения не действуют', r.status === 403, r);
  db.users[200].role = 'admin';
}

console.log(bad ? 'FAILED ' + bad : 'ALL PASS');
process.exit(bad ? 1 : 0);
