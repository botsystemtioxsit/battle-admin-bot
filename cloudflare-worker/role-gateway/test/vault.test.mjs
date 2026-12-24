// Проверка «сейфа» (src/vault.mjs): шифрование, подмена, смена ключей, слепые отпечатки.
// Часть проверок — вторым независимым способом (node:crypto), чтобы формат не зависел от самого кода сейфа.
// Запуск: node cloudflare-worker/role-gateway/test/vault.test.mjs
import nodeCrypto from 'node:crypto';
import { createVault, vaultFromEnv, b64u, unb64u } from '../src/vault.mjs';

let bad = 0, ok = 0;
const t = (name, cond, extra) => { if (cond) ok++; else { bad++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); } };
const throws = async (fn) => { try { await fn(); return false; } catch { return true; } };

const K1 = new Uint8Array(32).map((_, i) => i + 1);
const K2 = new Uint8Array(32).map((_, i) => 200 - i);
const v1 = createVault({ keys: { k1: K1 }, current: 'k1' });
const WHERE = 'users/12345/attachedEmail';

// ---- круг: зашифровать → расшифровать
for (const txt of ['a@b.co', 'Привет, мир — тест 🙂', '', 'x'.repeat(5000), 'line1\nline2\t"quote"']) {
  const s = await v1.seal('email', txt, WHERE);
  t('круг: ' + txt.slice(0, 12), (await v1.open('email', s, WHERE)) === txt);
  t('нет открытого текста в записи', txt.length < 4 || !s.includes(encodeURIComponent(txt)) && !s.includes(txt));
  t('формат', /^gv1\.k1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,}$/.test(s), s.slice(0, 40));
}
// ---- два раза одно и то же — разные записи (случайный nonce)
const a = await v1.seal('email', 'same@x.io', WHERE), b = await v1.seal('email', 'same@x.io', WHERE);
t('nonce случайный', a !== b);
const nonces = new Set(); for (let i = 0; i < 300; i++) nonces.add((await v1.seal('email', 'x', WHERE)).split('.')[2]);
t('300 записей — 300 разных nonce', nonces.size === 300);

// ---- подмена
const s0 = await v1.seal('email', 'victim@x.io', WHERE);
t('другое место в базе → отказ', await throws(() => v1.open('email', s0, 'users/99999/attachedEmail')));
t('другое назначение → отказ', await throws(() => v1.open('token', s0, WHERE)));
{
  const [ver, kid, n, c] = s0.split('.'); const raw = unb64u(c);
  for (const pos of [0, 5, raw.length - 1, raw.length - 8]) {
    const m = raw.slice(); m[pos] ^= 1;
    t('изменён байт ' + pos + ' → отказ', await throws(() => v1.open('email', [ver, kid, n, b64u(m)].join('.'), WHERE)));
  }
  t('обрезан шифртекст → отказ', await throws(() => v1.open('email', [ver, kid, n, c.slice(0, -4)].join('.'), WHERE)));
  const n2 = unb64u(n).slice(); n2[0] ^= 1;
  t('изменён nonce → отказ', await throws(() => v1.open('email', [ver, kid, b64u(n2), c].join('.'), WHERE)));
  t('поменян номер ключа → отказ', await throws(() => v1.open('email', [ver, 'k9', n, c].join('.'), WHERE)));
}
for (const junk of ['', 'abc', 'gv1.k1.x.y', 'gv1.k1..', null, undefined, 123, 'gv2.k1.' + 'A'.repeat(16) + '.' + 'B'.repeat(40), "gv1.k1.'; DROP"]) {
  t('мусор отвергается: ' + String(junk).slice(0, 20), await throws(() => v1.open('email', junk, WHERE)));
}
t('слишком длинное → отказ', await throws(() => v1.seal('email', 'x'.repeat(9000), WHERE)));
t('нет места → отказ', await throws(() => v1.seal('email', 'x', '')));
t('плохое назначение → отказ', await throws(() => v1.seal('Bad Purpose!', 'x', WHERE)) && await throws(() => v1.blind('../x', 'y')));

// ---- независимая проверка формата: расшифровываем node:crypto по спецификации
{
  const hkdf = (kid, kind, purpose, key) => Buffer.from(nodeCrypto.hkdfSync('sha256', Buffer.from(key), Buffer.from('ghostshell-vault-v1'), Buffer.from(`${kind}:${purpose}`), 32));
  const token = await v1.seal('token', 'secret-token-123', 'accessTokens/abc');
  const [, kid, n, c] = token.split('.'); const raw = Buffer.from(unb64u(c));
  const d = nodeCrypto.createDecipheriv('aes-256-gcm', hkdf(kid, 'aes', 'token', K1), Buffer.from(unb64u(n)));
  d.setAAD(Buffer.from(`gv1|${kid}|token|accessTokens/abc`)); d.setAuthTag(raw.subarray(raw.length - 16));
  t('независимо расшифровывается (node:crypto)', Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]).toString() === 'secret-token-123');
  // и обратное: шифруем node:crypto, открывает сейф
  const nonce = nodeCrypto.randomBytes(12);
  const e = nodeCrypto.createCipheriv('aes-256-gcm', hkdf('k1', 'aes', 'email', K1), nonce);
  e.setAAD(Buffer.from(`gv1|k1|email|${WHERE}`));
  const ct = Buffer.concat([e.update('node-made@x.io'), e.final(), e.getAuthTag()]);
  t('запись из node:crypto открывается сейфом', (await v1.open('email', `gv1.k1.${b64u(nonce)}.${b64u(ct)}`, WHERE)) === 'node-made@x.io');
  // слепой отпечаток по спецификации
  const mac = nodeCrypto.createHmac('sha256', hkdf('k1', 'mac', 'email', K1)).update('user@x.io').digest().subarray(0, 24);
  t('слепой отпечаток = HMAC по спецификации', (await v1.blind('email', 'user@x.io')) === b64u(mac));
}

// ---- слепые отпечатки
t('отпечаток постоянный', (await v1.blind('email', 'a@b.co')) === (await v1.blind('email', 'a@b.co')));
t('разные значения — разные отпечатки', (await v1.blind('email', 'a@b.co')) !== (await v1.blind('email', 'a2@b.co')));
t('разные назначения — разные отпечатки', (await v1.blind('email', 'a@b.co')) !== (await v1.blind('token', 'a@b.co')));
t('длина 32 знака', /^[A-Za-z0-9_-]{32}$/.test(await v1.blind('email', 'a@b.co')));
t('отпечаток не содержит значение', !(await v1.blind('email', 'a@b.co')).includes('a@b'));

// ---- смена ключа без остановки
const v2 = createVault({ keys: { k2: K2, k1: K1 }, current: 'k2' });
const old = await v1.seal('email', 'old@x.io', WHERE);
t('старая запись читается новым набором ключей', (await v2.open('email', old, WHERE)) === 'old@x.io');
t('старую пора переписать', v2.needsRotate(old) === true);
const fresh = await v2.seal('email', 'new@x.io', WHERE);
t('новая запись — номером k2', fresh.startsWith('gv1.k2.') && v2.needsRotate(fresh) === false);
t('новую не читает старый набор', await throws(() => v1.open('email', fresh, WHERE)));
t('отпечаток нового ключа отличается', (await v1.blind('email', 'a@b.co')) !== (await v2.blind('email', 'a@b.co')));
{
  const all = await v2.blindAll('email', 'a@b.co');
  t('blindAll: новый первым и старый среди них', all.length === 2 && all[0] === (await v2.blind('email', 'a@b.co')) && all[1] === (await v1.blind('email', 'a@b.co')));
}
t('нет текущего ключа среди ключей → ошибка', await throws(() => createVault({ keys: { k1: K1 }, current: 'k2' })));
t('короткий ключ → ошибка', await throws(() => createVault({ keys: { k1: new Uint8Array(16) }, current: 'k1' }).seal('email', 'x', WHERE)));
t('пустой набор → ошибка', await throws(() => createVault({ keys: {}, current: 'k1' })));

// ---- ключи из окружения
{
  const e1 = await vaultFromEnv({ BOT_TOKEN: '111:AAA' });
  t('без VAULT_KEY ключ выводится из BOT_TOKEN (d1)', e1.current === 'd1' && (await e1.seal('email', 'x', WHERE)).startsWith('gv1.d1.'));
  const kb = b64u(K1);
  const e2 = await vaultFromEnv({ VAULT_KEY: kb, BOT_TOKEN: '111:AAA' });
  t('VAULT_KEY главнее, BOT_TOKEN остаётся для чтения старых', e2.current === 'k1');
  const olds = await e1.seal('email', 'before@x.io', WHERE);
  t('записи на d1 читаются после появления VAULT_KEY', (await e2.open('email', olds, WHERE)) === 'before@x.io' && e2.needsRotate(olds));
  const e3 = await vaultFromEnv({ VAULT_KEYS: `k5:${b64u(K2)},k1:${kb}` });
  t('VAULT_KEYS: первый — текущий', e3.current === 'k5' && (await e3.open('email', await v1.seal('email', 'z@z.io', WHERE), WHERE)) === 'z@z.io');
  t('VAULT_KEYS в неверном формате → ошибка', await throws(() => vaultFromEnv({ VAULT_KEYS: 'мусор' })));
  t('совсем без ключей → ошибка', await throws(() => vaultFromEnv({})));
  const other = await vaultFromEnv({ BOT_TOKEN: '999:ZZZ' });
  t('другой BOT_TOKEN не открывает чужое', await throws(() => other.open('email', olds, WHERE)));
}

// ---- производительность: сотни записей быстро
{
  const t0 = Date.now(); for (let i = 0; i < 500; i++) await v1.open('email', await v1.seal('email', `u${i}@x.io`, WHERE + i), WHERE + i);
  t('500 кругов быстрее 3 секунд', Date.now() - t0 < 3000, Date.now() - t0);
}

console.log(bad ? `FAIL: ${bad}, ok: ${ok}` : `ALL PASS (${ok})`);
process.exit(bad ? 1 : 0);
