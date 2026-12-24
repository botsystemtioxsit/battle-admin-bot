// «Сейф» — прослойка шифрования между играми/панелью и базой.
//
// Схема своя, шифры стандартные (самодельных шифров здесь нет и не будет):
//   • AES-256-GCM для данных, HKDF-SHA256 для ключей, HMAC-SHA256 для «слепых» отпечатков (всё из WebCrypto).
//   • Один главный ключ → отдельный ключ на каждое назначение (почта, токен…): утечка одного не открывает другие.
//   • К записи привязано её место в базе (AAD): скопировать чужой шифртекст в другое поле нельзя — не расшифруется.
//   • В записи есть номер ключа: ключи меняются без остановки, старые записи читаются, а нужно ли их переписать — видно.
//   • Слепой отпечаток (blind) — детерминированный HMAC, по нему запись находят (например, вход по почте), не расшифровывая её.
//
// Формат записи:  gv1.<номер ключа>.<nonce 12 байт, base64url>.<шифртекст+метка, base64url>
// Главный ключ — только в секретах Worker (VAULT_KEYS / VAULT_KEY или, пока их нет, вывод из BOT_TOKEN). В базе его нет никогда.
//
// Модуль ничего не знает про Worker и базу: ключи приходят в createVault(). Проверка — test/vault.test.mjs.

const VERSION = 'gv1';
const enc = new TextEncoder();
const dec = new TextDecoder();
const SALT = enc.encode('ghostshell-vault-v1');
const KID_RE = /^[A-Za-z0-9]{1,12}$/;
const PURPOSE_RE = /^[a-z][a-z0-9_.-]{0,40}$/;
const MAX_PLAINTEXT = 8192;

export const b64u = (u8) => {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
export const unb64u = (s) => {
  const str = String(s);
  if (!/^[A-Za-z0-9_-]*$/.test(str)) throw new Error('vault: плохие символы');
  return Uint8Array.from(atob(str.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
};

async function importMaster(raw) {
  if (!(raw instanceof Uint8Array) || raw.length < 32) throw new Error('vault: главный ключ короче 32 байт');
  return crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey', 'deriveBits']);
}

// keys: { <kid>: Uint8Array(>=32) }, current: kid, которым пишем новые записи.
export function createVault({ keys, current }) {
  if (!keys || typeof keys !== 'object' || !Object.keys(keys).length) throw new Error('vault: нет ключей');
  if (!KID_RE.test(String(current)) || !(current in keys)) throw new Error('vault: текущего ключа нет среди ключей');
  for (const kid of Object.keys(keys)) if (!KID_RE.test(kid)) throw new Error('vault: плохой номер ключа');
  const masters = new Map();
  const derived = new Map(); // `${kid}|${purpose}|aes|mac` → CryptoKey

  const master = async (kid) => {
    if (!masters.has(kid)) {
      if (!(kid in keys)) throw new Error('vault: неизвестный ключ ' + kid);
      masters.set(kid, await importMaster(keys[kid]));
    }
    return masters.get(kid);
  };
  const purposeKey = async (kid, purpose, kind) => {
    if (!PURPOSE_RE.test(String(purpose))) throw new Error('vault: плохое назначение');
    const id = `${kid}|${purpose}|${kind}`;
    if (derived.has(id)) return derived.get(id);
    const m = await master(kid);
    const info = enc.encode(`${kind}:${purpose}`);
    const k = kind === 'aes'
      ? await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: SALT, info }, m, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
      : await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: SALT, info }, m, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
    derived.set(id, k);
    return k;
  };
  const aadOf = (kid, purpose, where) => enc.encode(`${VERSION}|${kid}|${purpose}|${where}`);

  // seal: зашифровать. where — место записи в базе (например "users/123/attachedEmail"): привязывается к шифртексту.
  async function seal(purpose, plaintext, where) {
    const text = String(plaintext);
    const bytes = enc.encode(text);
    if (bytes.length > MAX_PLAINTEXT) throw new Error('vault: слишком длинное значение');
    if (!where || typeof where !== 'string') throw new Error('vault: не указано место записи');
    const kid = current;
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aadOf(kid, purpose, where), tagLength: 128 },
      await purposeKey(kid, purpose, 'aes'), bytes));
    return `${VERSION}.${kid}.${b64u(nonce)}.${b64u(ct)}`;
  }

  function parse(token) {
    const m = /^gv1\.([A-Za-z0-9]{1,12})\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{22,})$/.exec(String(token || ''));
    if (!m) throw new Error('vault: не тот формат');
    return { kid: m[1], nonce: unb64u(m[2]), ct: unb64u(m[3]) };
  }

  // open: расшифровать. Любая подмена (текста, места, назначения, ключа) → исключение, без подробностей.
  async function open(purpose, token, where) {
    const { kid, nonce, ct } = parse(token);
    if (!(kid in keys)) throw new Error('vault: неизвестный ключ');
    if (nonce.length !== 12 || ct.length < 16) throw new Error('vault: не тот формат');
    let pt;
    try {
      pt = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: aadOf(kid, purpose, where), tagLength: 128 },
        await purposeKey(kid, purpose, 'aes'), ct);
    } catch { throw new Error('vault: не расшифровалось'); }
    return dec.decode(pt);
  }

  // blind: слепой отпечаток для поиска (одно и то же значение → один и тот же отпечаток). Всегда текущим ключом.
  // Нормализация — на вызывающем (для почты: trim + нижний регистр). 24 байта → 32 знака base64url.
  async function blind(purpose, value) {
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await purposeKey(current, purpose, 'mac'), enc.encode(String(value))));
    return b64u(sig.subarray(0, 24));
  }
  // Для переходного времени после смены ключа: отпечатки всеми известными ключами (новый первым).
  async function blindAll(purpose, value) {
    const out = [];
    for (const kid of [current, ...Object.keys(keys).filter((k) => k !== current)]) {
      const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await purposeKey(kid, purpose, 'mac'), enc.encode(String(value))));
      out.push(b64u(sig.subarray(0, 24)));
    }
    return out;
  }

  const needsRotate = (token) => { try { return parse(token).kid !== current; } catch { return false; } };

  return { seal, open, blind, blindAll, needsRotate, current };
}

// Ключи из окружения Worker. VAULT_KEYS = "k2:<base64 32+ байт>,k1:<base64>" (первый — текущий), VAULT_KEY = один ключ (номер k2).
// Пока секретов нет, ключ выводится из BOT_TOKEN (номер "d1"): новых секретов заводить не нужно, но смена BOT_TOKEN
// сделает такие записи нечитаемыми — поэтому настоящий VAULT_KEY лучше завести до переноса данных.
export async function vaultFromEnv(env) {
  const keys = {}; let current = null;
  const add = (kid, raw) => { keys[kid] = raw; if (!current) current = kid; };
  const list = String((env && env.VAULT_KEYS) || '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const item of list) {
    const m = /^([A-Za-z0-9]{1,12}):([A-Za-z0-9+/_=-]{43,})$/.exec(item);
    if (!m) throw new Error('vault: VAULT_KEYS в неверном формате');
    add(m[1], unb64u(m[2]));
  }
  if (!current && env && env.VAULT_KEY) add('k1', unb64u(String(env.VAULT_KEY).trim()));
  if (env && env.BOT_TOKEN) {
    const raw = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(String(env.BOT_TOKEN) + '|vault-master-v1')));
    keys.d1 = keys.d1 || raw; if (!current) current = 'd1';
  }
  if (!current) throw new Error('vault: нет ни VAULT_KEY, ни BOT_TOKEN');
  return createVault({ keys, current });
}
