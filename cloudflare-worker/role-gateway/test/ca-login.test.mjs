// Вход аккаунта для «Облака»: проверка токена GitHub (настоящая RSA-подпись), шифрование ключом задачи,
// состояния входа, запечатывание сессии. Запуск: node cloudflare-worker/role-gateway/test/ca-login.test.mjs
import nodeCrypto from 'node:crypto';
import { createCaLogin, cleanChats, OIDC_ISSUER, OIDC_AUDIENCE } from '../src/ca-login.mjs';

let passed = 0, failed = 0;
const t = (name, cond) => { if (cond) passed++; else { failed++; console.log('FAIL:', name); } };
const B = (x) => Buffer.from(x).toString('base64url');

// подставной GitHub: свой ключ подписи и JWKS
const gh = nodeCrypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = gh.publicKey.export({ format: 'jwk' }); jwk.kid = 'k1';
function jwt(over = {}, key = gh.privateKey, kid = 'k1') {
  const nowS = Math.floor(Date.now() / 1000);
  const claims = { iss: OIDC_ISSUER, aud: OIDC_AUDIENCE, exp: nowS + 300, iat: nowS, nbf: nowS, job_workflow_ref: 'botsystemtioxsit/battle-data-admin-bot/.github/workflows/ca-login.yml@refs/heads/main', ...over };
  const h = B(JSON.stringify({ alg: 'RS256', kid })), p = B(JSON.stringify(claims));
  const sig = nodeCrypto.sign('sha256', Buffer.from(h + '.' + p), key);
  return h + '.' + p + '.' + sig.toString('base64url');
}

const store = {};
const get = (p) => p.split('/').reduce((n, k) => (n == null ? null : n[k] === undefined ? null : n[k]), store);
function set(p, v) { const ps = p.split('/'); let n = store; for (let i = 0; i < ps.length - 1; i++) { if (typeof n[ps[i]] !== 'object' || !n[ps[i]]) n[ps[i]] = {}; n = n[ps[i]]; } if (v === null) delete n[ps.at(-1)]; else n[ps.at(-1)] = JSON.parse(JSON.stringify(v)); }
const dispatched = [];
let cloudFail = false, cloudRuns = 0;
let dispatchFail = false;
const api = createCaLogin({
  dbRead: async (p) => { const v = get(p); return v == null ? null : JSON.parse(JSON.stringify(v)); },
  dbWrite: async (p, v) => set(p, v),
  dbDelete: async (p) => set(p, null),
  ownerIds: () => ['7881642231', 'мусор', '12', '1000000001'],
  seal: async (s) => 'sealed:' + Buffer.from(s).toString('base64'),
  unseal: async (s) => Buffer.from(s.replace(/^sealed:/, ''), 'base64').toString(),
  dispatch: async (req) => { if (dispatchFail) throw new Error('нет прав'); dispatched.push(req); },
  jwks: async () => ({ keys: [jwk] }),
  dispatchCloud: async () => { if (cloudFail) throw new Error('нет прав'); cloudRuns++; },
});
const WF = 'botsystemtioxsit/battle-data-admin-bot/.github/workflows/ca-login.yml';

// --- токен GitHub ---
t('хороший токен принят', !!(await api.verifyOidc(jwt(), WF).catch(() => null)));
t('чужая задача отклонена', await api.verifyOidc(jwt({ job_workflow_ref: 'evil/repo/.github/workflows/x.yml@refs/heads/main' }), WF).then(() => false, () => true));
t('не main отклонён', await api.verifyOidc(jwt({ job_workflow_ref: WF + '@refs/heads/dev' }), WF).then(() => false, () => true));
t('чужой адресат отклонён', await api.verifyOidc(jwt({ aud: 'other' }), WF).then(() => false, () => true));
t('просроченный отклонён', await api.verifyOidc(jwt({ exp: Math.floor(Date.now() / 1000) - 10 }), WF).then(() => false, () => true));
t('чужой выдавший отклонён', await api.verifyOidc(jwt({ iss: 'https://evil' }), WF).then(() => false, () => true));
const other = nodeCrypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
t('подпись другим ключом отклонена', await api.verifyOidc(jwt({}, other.privateKey), WF).then(() => false, () => true));
t('неизвестный kid отклонён', await api.verifyOidc(jwt({}, gh.privateKey, 'zzz'), WF).then(() => false, () => true));
t('мусор вместо токена отклонён', await api.verifyOidc('abc', WF).then(() => false, () => true));
t('подпись «none» отклонена', await api.verifyOidc(B('{"alg":"none"}') + '.' + B('{}') + '.', WF).then(() => false, () => true));

// --- панель: начало ---
t('плохое имя отклонено', (await api.panel({ action: 'start', name: '../x' })).status === 400);
t('имя с точкой отклонено', (await api.panel({ action: 'start', name: 'GS.C' })).status === 400);
dispatchFail = true;
const fail = await api.panel({ action: 'start', name: 'acc1' });
t('сбой запуска задачи: ошибка, записи нет', fail.status === 502 && Object.keys(store.chatAdmin?._global?.caLogin || {}).length === 0);
dispatchFail = false;
const st = await api.panel({ action: 'start', name: 'acc1' });
const req = st.body.req;
t('вход начат, задача запущена', st.status === 200 && /^[0-9a-f]{32}$/.test(req) && dispatched[0] === req);
t('состояние new', (await api.panel({ action: 'status', req })).body.state === 'new');
t('ключ ещё не отдаётся', (await api.panel({ action: 'status', req })).body.pk === undefined);

// --- задача: ключ ---
const rsa = nodeCrypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pk = rsa.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
t('ключ принят', (await api.loginRunner({}, { op: 'key', req, pk })).status === 200);
t('ключ второй раз отклонён', (await api.loginRunner({}, { op: 'key', req, pk })).status === 409);
const ps = await api.panel({ action: 'status', req });
t('панель видит состояние key и ключ', ps.body.state === 'key' && ps.body.pk === pk);

// --- панель шифрует настройки ключом задачи; задача расшифровывает ---
const proof = nodeCrypto.randomBytes(16).toString('hex');
const proofHash = nodeCrypto.createHash('sha256').update(proof).digest('hex');
const enc = (obj) => nodeCrypto.publicEncrypt({ key: rsa.publicKey, oaepHash: 'sha256', padding: nodeCrypto.constants.RSA_PKCS1_OAEP_PADDING }, Buffer.from(JSON.stringify(obj))).toString('base64');
const dec = (c) => JSON.parse(nodeCrypto.privateDecrypt({ key: rsa.privateKey, oaepHash: 'sha256', padding: nodeCrypto.constants.RSA_PKCS1_OAEP_PADDING }, Buffer.from(c, 'base64')).toString());
const API_HASH = 'a'.repeat(32);
t('шифртекст ≤ 1024 знаков', enc({ apiId: 1234567, apiHash: API_HASH, phone: '+79990001122', proof }).length <= 1024);
t('setup без хеша отклонён', (await api.panel({ action: 'setup', req, cipher: enc({ x: 1 }) })).status === 400);
t('setup с открытым текстом (не base64) отклонён', (await api.panel({ action: 'setup', req, cipher: '{"apiHash":"x"}', proofHash })).status === 400);
t('код раньше времени отклонён', (await api.panel({ action: 'code', req, cipher: enc({ code: '1' }) })).status === 409);
t('setup принят', (await api.panel({ action: 'setup', req, cipher: enc({ apiId: 1234567, apiHash: API_HASH, phone: '+79990001122', proof }), proofHash })).status === 200);
const pl = await api.loginRunner({}, { op: 'poll', req });
const setup = dec(pl.body.setup);
t('задача расшифровала настройки', setup.apiId === 1234567 && setup.apiHash === API_HASH && setup.proof === proof);
t('в базе нет открытого api_hash и номера', !JSON.stringify(store).includes(API_HASH) && !JSON.stringify(store).includes('79990001122'));

// --- состояния с проверкой proof ---
t('state без proof отклонён', (await api.loginRunner({}, { op: 'state', req, state: 'code' })).status === 403);
t('state с чужим proof отклонён', (await api.loginRunner({}, { op: 'state', req, state: 'code', proof: 'zzz' })).status === 403);
t('state «неизвестное» отклонено', (await api.loginRunner({}, { op: 'state', req, state: 'done', proof })).status === 400);
t('state code принят', (await api.loginRunner({}, { op: 'state', req, state: 'code', proof })).status === 200);
t('после code настройки стёрты', (await api.loginRunner({}, { op: 'poll', req })).body.setup === null);
t('панель видит code', (await api.panel({ action: 'status', req })).body.state === 'code');
t('неверный код: задача просит ввести снова, причина видна панели', (await api.loginRunner({}, { op: 'state', req, state: 'code', proof, err: 'Неверный код\n<b>' })).status === 200 && (await api.panel({ action: 'status', req })).body.err === 'Неверный код <b>');
t('код принят', (await api.panel({ action: 'code', req, cipher: enc({ code: '12345' }) })).status === 200);
const pc = await api.loginRunner({}, { op: 'poll', req });
t('задача расшифровала код', dec(pc.body.code).code === '12345');
t('state password принят (нужен пароль 2FA)', (await api.loginRunner({}, { op: 'state', req, state: 'password', proof })).status === 200);
t('код после пароля стёрт', (await api.loginRunner({}, { op: 'poll', req })).body.code === null);
t('пароль принят', (await api.panel({ action: 'password', req, cipher: enc({ password: 'p@ss' }) })).status === 200);
t('задача расшифровала пароль', dec((await api.loginRunner({}, { op: 'poll', req })).body.password).password === 'p@ss');
t('state checking стирает пароль', (await api.loginRunner({}, { op: 'state', req, state: 'checking', proof })).status === 200 && (await api.loginRunner({}, { op: 'poll', req })).body.password === null);

// --- готово ---
const SESSION = 'S'.repeat(100);
t('done с чужим proof отклонён', (await api.loginRunner({}, { op: 'done', req, proof: 'bad', apiId: 1234567, apiHash: API_HASH, phone: '+79990001122', session: SESSION })).status === 403);
t('done с мусорным hash отклонён', (await api.loginRunner({}, { op: 'done', req, proof, apiId: 1234567, apiHash: 'xx', phone: '+7', session: SESSION })).status === 400);
t('done принят', (await api.loginRunner({}, { op: 'done', req, proof, apiId: 1234567, apiHash: API_HASH, phone: '+79990001122', session: SESSION, me: 'Тест <b>' })).status === 200);
const rec = store.chatAdmin._global.caAccounts.acc1;
t('сессия запечатана, открытой нет', rec.sealed.startsWith('sealed:') && !JSON.stringify(store).includes(SESSION) && !JSON.stringify(store).includes('79990001122'));
t('номер замаскирован', /•/.test(rec.phone) && !rec.phone.includes('9990001'));
t('вход помечен done', (await api.panel({ action: 'status', req })).body.state === 'done');

// --- состояние облака и кнопка запуска ---
t('статус: пока пусто', (await api.panel({ action: 'cloud-status' })).body.status === null);
t('статус от облака принят и очищен', (await api.cloudRunner({ op: 'status', mode: 'worker<b>', accounts: 2, scripts: 1, joined: 3, running: true, lines: ['зашёл в видеочат #\n<b>x</b>', '', 'ещё', 'д'.repeat(450)], who: ['«Имя» @nick id 123', 'x'.repeat(300)] })).status === 200);
const cs = (await api.panel({ action: 'cloud-status' })).body.status;
t('статус виден панели', cs.accounts === 2 && cs.scripts === 1 && cs.joined === 3 && cs.running === true && cs.lines.length === 3 && cs.lines[2].length === 450 && cs.who.length === 2 && cs.who[0] === '«Имя» @nick id 123' && cs.who[1].length === 200 && cs.lines[0] === 'зашёл в видеочат # <b>x</b>' && cs.mode === 'worker<b>' && cs.at > 0, cs);
t('запуск облака', (await api.panel({ action: 'cloud-run' })).status === 200 && cloudRuns === 1);
t('частый запуск отклонён', (await api.panel({ action: 'cloud-run' })).status === 429 && cloudRuns === 1);
store.chatAdmin._global.caRunAt = 0; cloudFail = true;
const soft = await api.panel({ action: 'cloud-run' });
t('нет права на GitHub, но облако живо — мягкий перезапуск', soft.status === 200 && soft.body.soft === true && store.chatAdmin._global.caRestartAt > 0, soft);
t('облако видит метку перезапуска', (await api.cloudRunner({ op: 'chat-requests' })).body.restartAt === store.chatAdmin._global.caRestartAt);
store.chatAdmin._global.caRunAt = 0; store.chatAdmin._global.caStatus.at = Date.now() - 20 * 60000;
const cf = await api.panel({ action: 'cloud-run' });
t('нет права и облако молчит — понятная причина', cf.status === 502 && /нет прав/.test(cf.body.error));
cloudFail = false;
// --- «Отключить бота» ---
t('по умолчанию бот включён', (await api.cloudRunner({ op: 'chat-requests' })).body.off === false && (await api.panel({ action: 'cloud-status' })).body.off === false);
const offR = await api.panel({ action: 'cloud-off', off: true });
t('бот отключён', offR.status === 200 && offR.body.off === true && store.chatAdmin._global.caOff.off === true);
t('облако видит, что бот отключён', (await api.cloudRunner({ op: 'chat-requests' })).body.off === true);
t('панель видит, что бот отключён', (await api.panel({ action: 'cloud-status' })).body.off === true);
const runsBefore = cloudRuns; store.chatAdmin._global.caRunAt = 0;
const blocked = await api.panel({ action: 'cloud-run' });
t('при отключённом боте перезапуск отклонён', blocked.status === 409 && cloudRuns === runsBefore);
const onR = await api.panel({ action: 'cloud-off', off: false });
t('бот включён и облако запущено', onR.status === 200 && onR.body.off === false && onR.body.started === true && cloudRuns === runsBefore + 1);
t('метка снята', (await api.cloudRunner({ op: 'chat-requests' })).body.off === false);
cloudFail = true; await api.panel({ action: 'cloud-off', off: true });
const onSoft = await api.panel({ action: 'cloud-off', off: false });
t('включение без права на GitHub не падает (облако стартует по расписанию)', onSoft.status === 200 && onSoft.body.started === false);
cloudFail = false;

// --- простой режим ---
t('простой режим по умолчанию включён', (await api.cloudRunner({ op: 'scripts' })).body.simple === true && (await api.panel({ action: 'cloud-status' })).body.simple === true);
t('простой режим выключен', (await api.panel({ action: 'simple-set', on: false })).body.simple === false && (await api.cloudRunner({ op: 'scripts' })).body.simple === false && (await api.panel({ action: 'cloud-status' })).body.simple === false);
t('простой режим включён обратно', (await api.panel({ action: 'simple-set', on: true })).body.simple === true && (await api.cloudRunner({ op: 'scripts' })).body.simple === true);

// --- оформление всех аккаунтов ---
const jpeg = '/9j/' + 'A'.repeat(400);
t('оформления пока нет', (await api.panel({ action: 'profile-get' })).body.profile === null && (await api.cloudRunner({ op: 'profile' })).body.profile === null);
t('пустое название отклонено', (await api.panel({ action: 'profile-set', name: ' ', about: 'x' })).status === 400);
t('не JPEG отклонён', (await api.panel({ action: 'profile-set', name: 'GS', about: 'x', avatar: 'iVBORw0KGgo' + 'A'.repeat(400) })).status === 400);
t('слишком большая аватарка отклонена', (await api.panel({ action: 'profile-set', name: 'GS', about: 'x', avatar: '/9j/' + 'A'.repeat(270000) })).status === 400);
const psA = await api.panel({ action: 'profile-set', name: '  GS.С <b>авто</b>  ', about: 'Служебный аккаунт', avatar: 'data:image/jpeg;base64,' + jpeg });
t('оформление сохранено', psA.status === 200 && store.chatAdmin._global.caProfile.name === 'GS.С <b>авто</b>' && store.chatAdmin._global.caProfile.avatar === jpeg && store.chatAdmin._global.caProfile.at > 0, psA);
const pr = (await api.cloudRunner({ op: 'profile' })).body.profile;
t('облако получает оформление', pr && pr.name === 'GS.С <b>авто</b>' && pr.about === 'Служебный аккаунт' && pr.showVer === true && pr.avatar === jpeg);
t('облако видит метку времени', (await api.cloudRunner({ op: 'chat-requests' })).body.profileAt === store.chatAdmin._global.caProfile.at);
const psB = await api.panel({ action: 'profile-set', name: 'Новое', about: '', showVer: false });
t('аватарка остаётся прежней, если не прислана новая', psB.status === 200 && store.chatAdmin._global.caProfile.avatar === jpeg && store.chatAdmin._global.caProfile.showVer === false);
await api.panel({ action: 'profile-set', name: 'Новое', about: '', avatar: '' });
t('аватарку можно убрать', store.chatAdmin._global.caProfile.avatar === '');
await api.panel({ action: 'profile-set', reset: true });
t('оформление можно сбросить', (await api.panel({ action: 'profile-get' })).body.profile === null && (await api.cloudRunner({ op: 'chat-requests' })).body.profileAt === 0);

// --- список чатов аккаунта ---
t('чаты: аккаунта нет — 404', (await api.panel({ action: 'chats-request', name: 'nope' })).status === 404);
let cr = await api.panel({ action: 'chats-request', name: 'acc1' });
t('чаты: заявка принята', cr.status === 200 && cr.body.pending === true && cr.body.list.length === 0);
t('чаты: частые заявки не плодятся', (await api.panel({ action: 'chats-request', name: 'acc1' })).body.reqAt === cr.body.reqAt);
t('облако видит заявку', (await api.cloudRunner({ op: 'chat-requests' })).body.names.join() === 'acc1');
t('результат: мусор чистится', (await api.cloudRunner({ op: 'chats-result', name: 'acc1', list: [{ id: '-1001234567890', title: 'Чат\n<b>1</b>', kind: 'channel', admin: 1, call: 0 }, { id: '../x', title: 'bad' }, { id: '123', title: 'short' }, null] })).status === 200);
const cg = await api.panel({ action: 'chats-get', name: 'acc1' });
t('чаты: панель видит список, заявка закрыта', cg.body.list.length === 1 && cg.body.list[0].kind === 'channel' && cg.body.list[0].admin === true && cg.body.list[0].call === false && cg.body.pending === false && cg.body.list[0].title === 'Чат <b>1</b>', cg);
t('облако: заявок больше нет', (await api.cloudRunner({ op: 'chat-requests' })).body.names.length === 0);
t('результат с ошибкой виден панели', (await api.cloudRunner({ op: 'chats-result', name: 'acc1', err: 'аккаунт разлогинен' })).status === 200 && (await api.panel({ action: 'chats-get', name: 'acc1' })).body.err === 'аккаунт разлогинен');
t('результат для чужого аккаунта отклонён', (await api.cloudRunner({ op: 'chats-result', name: 'zzz', list: [] })).status === 404);
t('cleanChats: не больше 300', cleanChats(Array.from({ length: 400 }, (_, i) => ({ id: String(-1000000000 - i), title: 't' }))).length === 300);

// --- список, облако, удаление ---
const lst = await api.panel({ action: 'accounts' });
t('список без секретов', lst.body.accounts.length === 1 && lst.body.accounts[0].name === 'acc1' && !JSON.stringify(lst.body).includes('sealed') && !JSON.stringify(lst.body).includes(SESSION));
const cl = await api.cloudRunner({ op: 'accounts' });
t('облако получает вход целиком', cl.body.accounts.length === 1 && cl.body.accounts[0].session === SESSION && cl.body.accounts[0].apiHash === API_HASH && cl.body.accounts[0].apiId === 1234567);
t('облако получает номера владельцев проекта (только цифры, 5–15)', (await api.cloudRunner({ op: 'scripts' })).body.owners.join() === '7881642231,1000000001');
t('скрипты: пока пусто', (await api.panel({ action: 'scripts-get' })).body.data === null && (await api.cloudRunner({ op: 'scripts' })).body.data === null);
t('скрипты: не JSON и не тот состав отклонены', (await api.panel({ action: 'scripts-set', data: 'не json' })).status === 400 && (await api.panel({ action: 'scripts-set', data: '{"v":2}' })).status === 400 && (await api.panel({ action: 'scripts-set', data: 'x'.repeat(300001) })).status === 400);
t('скрипты: записаны и читаются облаком', (await api.panel({ action: 'scripts-set', data: JSON.stringify({ v: 1, scripts: [{ name: 'a' }] }) })).status === 200 && JSON.parse((await api.cloudRunner({ op: 'scripts' })).body.data).scripts[0].name === 'a');
t('облако: неизвестная операция', (await api.cloudRunner({ op: 'x' })).status === 400);
store.chatAdmin._global.caAccounts.broken = { sealed: 'sealed:!!!' };
t('битая запись пропускается', (await api.cloudRunner({ op: 'accounts' })).body.accounts.length === 1);
t('имя с мусором в базе пропускается', (store.chatAdmin._global.caAccounts['a/b'] = { sealed: 'x' }, (await api.panel({ action: 'accounts' })).body.accounts.every((a) => /^[\w-]+$/.test(a.name))));
t('удаление', (await api.panel({ action: 'remove', name: 'acc1' })).status === 200 && !store.chatAdmin._global.caAccounts.acc1 && !store.chatAdmin._global.caChats?.acc1 && !store.chatAdmin._global.caChatReq?.acc1);
t('неизвестное действие', (await api.panel({ action: 'zzz' })).status === 400);
t('плохой номер входа', (await api.panel({ action: 'status', req: '../x' })).status === 400);
t('несуществующий вход', (await api.panel({ action: 'status', req: 'f'.repeat(32) })).status === 404);
t('отмена', (await (async () => { const s = await api.panel({ action: 'start', name: 'acc2' }); await api.panel({ action: 'cancel', req: s.body.req }); return (await api.panel({ action: 'status', req: s.body.req })).status; })()) === 404);
// устаревшие входы убираются
store.chatAdmin._global.caLogin['0'.repeat(32)] = { name: 'old', state: 'new', at: Date.now() - 2 * 3600e3 };
await api.panel({ action: 'start', name: 'acc3' });
t('устаревший вход убран', !store.chatAdmin._global.caLogin['0'.repeat(32)]);

console.log(failed ? `FAIL: ${failed}, ok: ${passed}` : `ALL PASS (${passed})`);
process.exit(failed ? 1 : 0);
