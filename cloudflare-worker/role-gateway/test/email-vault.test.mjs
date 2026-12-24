// Почты в сейфе (src/email-vault.mjs) на подставной базе: привязка, поиск, перенос старого, отказы, чужие почты.
// Запуск: node cloudflare-worker/role-gateway/test/email-vault.test.mjs
import { createVault } from '../src/vault.mjs';
import { createEmailVault, normalizeEmail, legacyKey } from '../src/email-vault.mjs';

let bad = 0, ok = 0;
const t = (name, cond, extra) => { if (cond) ok++; else { bad++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); } };

function makeDb(seed = {}) {
  const root = JSON.parse(JSON.stringify(seed));
  const get = (path) => path.split('/').reduce((n, k) => (n && typeof n === 'object' ? n[k] : undefined), root) ?? null;
  const set = (path, v) => {
    const parts = path.split('/'); let n = root;
    for (let i = 0; i < parts.length - 1; i++) { if (typeof n[parts[i]] !== 'object' || n[parts[i]] === null) n[parts[i]] = {}; n = n[parts[i]]; }
    if (v === null) delete n[parts.at(-1)]; else n[parts.at(-1)] = v;
  };
  return { root, writes: [],
    async dbGet(path, o) { const v = get(path); return o && o.shallow && v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).map((k) => [k, true])) : v; },
    async dbUpdate(u) { this.writes.push(u); for (const [p, v] of Object.entries(u)) set(p, v); } };
}
const K = new Uint8Array(32).map((_, i) => 9 * i + 3);
const vault = createVault({ keys: { k1: K }, current: 'k1' });
const mk = (db) => createEmailVault({ vault, dbGet: db.dbGet.bind(db), dbUpdate: db.dbUpdate.bind(db) });
const flat = (o) => JSON.stringify(o);

// ---- нормализация
t('нормализация: регистр и пробелы', normalizeEmail('  User@Mail.RU ') === 'user@mail.ru');
for (const x of ['', 'a', 'a@b', 'a@@b.co', '@b.co', 'a b@c.co', 'a@b..co', 'a@.co', 'a@b.', 'a@b.c\no', '<x>@b.co', 'x'.repeat(260) + '@a.co', null, undefined, 5])
  t('плохая почта отвергается: ' + String(x).slice(0, 16), normalizeEmail(x) === null);
t('ключ прежнего вида', legacyKey('a.b@c.co') === 'a,b@c,co');

// ---- привязка и поиск
{
  const db = makeDb(); const ev = mk(db);
  const r = await ev.put('111', 'Alice@Example.com');
  t('привязка прошла', r.ok === true);
  t('поиск находит аккаунт', (await ev.lookup('alice@example.com')) === '111' && (await ev.lookup(' ALICE@example.COM ')) === '111');
  t('чужая почта не находится', (await ev.lookup('bob@example.com')) === null);
  t('своя почта читается', (await ev.getOwn('111')) === 'alice@example.com');
  t('нет ни одной почты открытым текстом в базе', !flat(db.root).toLowerCase().includes('alice') && !flat(db.root).includes('example'));
  t('нет и telegramId открытым текстом в узле индекса', !JSON.stringify(db.root.vaultEmail.idx).includes('"111"') && !Object.keys(db.root.vaultEmail.idx).some((k) => k.includes('alice')));
  t('ключ индекса — отпечаток, не почта', Object.keys(db.root.vaultEmail.idx).every((k) => /^[A-Za-z0-9_-]{32}$/.test(k)));
  t('записи в формате сейфа', Object.values(db.root.vaultEmail.idx).concat(Object.values(db.root.vaultEmail.users)).every((v) => /^gv1\./.test(v)));
  // чужой аккаунт не забирает почту
  const r2 = await ev.put('222', 'alice@example.com');
  t('второй человек не может занять почту', r2.ok === false && r2.reason === 'taken');
  t('после отказа всё как было', (await ev.lookup('alice@example.com')) === '111');
  // тот же человек повторно — не ошибка
  t('повторная привязка той же почты — ok', (await ev.put('111', 'alice@example.com')).ok === true);
  // смена почты освобождает старую
  t('смена почты', (await ev.put('111', 'new@example.com')).ok === true);
  t('старая почта освободилась', (await ev.lookup('alice@example.com')) === null && (await ev.put('222', 'alice@example.com')).ok === true);
  t('новая находится', (await ev.lookup('new@example.com')) === '111' && (await ev.getOwn('111')) === 'new@example.com');
  t('плохая почта/плохой id отвергаются', (await ev.put('111', 'нет')).reason === 'bad-email' && (await ev.put('guest_1', 'a@b.co')).reason === 'bad-user' && (await ev.put('1; DROP', 'a@b.co')).reason === 'bad-user');
}

// ---- подмена в базе
{
  const db = makeDb(); const ev = mk(db);
  await ev.put('111', 'victim@x.io'); await ev.put('222', 'other@x.io');
  const [vIdx] = Object.keys(db.root.vaultEmail.idx).filter(async () => true);
  const idxs = Object.entries(db.root.vaultEmail.idx);
  // меняем местами значения двух записей индекса — оба должны перестать открываться (привязка к месту)
  const [[k1, v1], [k2, v2]] = idxs; db.root.vaultEmail.idx[k1] = v2; db.root.vaultEmail.idx[k2] = v1;
  t('подмена местами: поиск не отдаёт чужой аккаунт', (await ev.lookup('victim@x.io')) === null && (await ev.lookup('other@x.io')) === null);
  // мусор в базе не роняет
  db.root.vaultEmail.idx[k1] = 'мусор'; t('мусор вместо записи → «не найдено», без падения', (await ev.lookup('victim@x.io')) === null || (await ev.lookup('other@x.io')) === null);
}

// ---- старые записи: поиск переносит их сам
{
  const db = makeDb({ emailLogins: { 'old,user@mail,ru': '555', 'x@y,zz': '666' }, users: { '555': { attachedEmail: 'old.user@mail.ru', name: 'A' }, '666': { attachedEmail: 'x@y.zz' } } });
  const ev = mk(db);
  t('старая запись находится', (await ev.lookup('old.user@mail.ru')) === '555');
  t('…и перенесена в сейф', (await ev.lookup('old.user@mail.ru')) === '555' && !db.root.emailLogins['old,user@mail,ru'] && db.root.users['555'].attachedEmail === undefined && db.root.users['555'].name === 'A');
  t('в базе теперь нет этой почты открытым текстом', !flat(db.root).includes('old.user'));
  t('getOwn переносит старую запись', (await ev.getOwn('666')) === 'x@y.zz' && !db.root.emailLogins['x@y,zz'] && db.root.users['666'].attachedEmail === undefined);
  // чужая почта в attachedEmail не показывается
  const db2 = makeDb({ emailLogins: { 'shared@a,bc': '1' }, users: { '2': { attachedEmail: 'shared@a.bc' } } });
  t('чужую почту человеку не показываем', (await mk(db2).getOwn('2')) === null && db2.root.emailLogins['shared@a,bc'] === '1');
  // привязка поверх чужой старой записи отвергается
  t('старая запись другого блокирует привязку', (await mk(db2).put('2', 'shared@a.bc')).reason === 'taken');
}

// ---- отвязка
{
  const db = makeDb(); const ev = mk(db);
  await ev.put('111', 'gone@x.io');
  t('отвязка', (await ev.remove('111')).ok && (await ev.lookup('gone@x.io')) === null && (await ev.getOwn('111')) === null);
  t('после отвязки узлы пусты', Object.keys(db.root.vaultEmail?.idx || {}).length === 0 && Object.keys(db.root.vaultEmail?.users || {}).length === 0);
  t('отвязка чужой почты не трогает чужое', (await (async () => { await ev.put('7', 'a7@x.io'); await ev.remove('8'); return ev.lookup('a7@x.io'); })()) === '7');
}

// ---- порционный перенос
{
  const legacy = {}, users = {};
  for (let i = 1; i <= 25; i++) { legacy[`u${i},t@x,io`.replace('u', 'p')] = String(1000 + i); users[String(1000 + i)] = { attachedEmail: `p${i}.t@x.io` }; }
  legacy['мусор'] = '5'; legacy['ok@x,io'] = 'не число';
  const db = makeDb({ emailLogins: legacy, users }); const ev = mk(db);
  let after = '', rounds = 0, moved = 0, skipped = 0;
  for (;;) { const r = await ev.migrate({ after, limit: 10 }); moved += r.moved; skipped += r.skipped; after = r.last; rounds++; if (!r.left || rounds > 9) break; }
  t('перенос порциями: 25 перенесено', moved === 25, { moved, skipped });
  t('мусор пропущен, не перенесён', skipped === 2);
  t('все находятся через сейф', (await ev.lookup('p7.t@x.io')) === '1007' && (await ev.lookup('p25.t@x.io')) === '1025');
  t('старые записи 25 почт стёрты', Object.keys(db.root.emailLogins).filter((k) => /^p\d+/.test(k)).length === 0);
  t('в базе нет почт открытым текстом (кроме пропущенного мусора)', !/p\d+\.t@x\.io/.test(flat(db.root)) && !/p\d+,t@x,io/.test(flat(db.root.users)));
  t('повторный перенос ничего не ломает', (await ev.migrate({ after: '', limit: 500 })).moved === 0);
}

// ---- перенос игроков с открытой почтой в профиле
{
  const users = { '1': { attachedEmail: 'one@x.io' }, '2': { attachedEmail: 'bad mail' }, '3': { name: 'без почты' }, '4': { attachedEmail: 'one@x.io' }, '5': { attachedEmail: 'five@x.io' } };
  const db = makeDb({ users, emailLogins: { 'five@x,io': '5' } }); const ev = mk(db);
  let after = '', rounds = 0, moved = 0, dropped = 0;
  for (;;) { const r = await ev.migrateUsers({ after, limit: 2 }); moved += r.moved; dropped += r.dropped; after = r.last; rounds++; if (!r.left || rounds > 9) break; }
  t('профили: перенесены 2 (one@ первому, five@), выброшены 2 (мусор и дубль)', moved === 2 && dropped === 2, { moved, dropped });
  t('открытых почт в профилях не осталось', Object.values(db.root.users).every((u) => u.attachedEmail === undefined) && db.root.users['3'].name === 'без почты');
  t('почта первому, а не дублю', (await ev.lookup('one@x.io')) === '1' && (await ev.lookup('five@x.io')) === '5');
  t('в базе нет открытых почт', !/one@x|five@x|bad mail/.test(flat(db.root)));
}

console.log(bad ? `FAIL: ${bad}, ok: ${ok}` : `ALL PASS (${ok})`);
process.exit(bad ? 1 : 0);
