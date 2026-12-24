// Почты игроков в «сейфе» (src/vault.mjs): в базе нет ни одной почты открытым текстом.
//
// Раньше: emailLogins/<почта с запятыми вместо точек> = telegramId (ключ — сама почта!) и users/<id>/attachedEmail = почта
// (users читается всеми). Теперь, в закрытых узлах `vaultEmail` (читает и пишет только Worker):
//   vaultEmail/idx/<слепой отпечаток почты>  = зашифрованный telegramId   — по нему находят аккаунт для входа по почте
//   vaultEmail/users/<telegramId>            = зашифрованная почта         — чтобы показать человеку его же почту
// Старые записи не ломаются: поиск сначала смотрит сейф, потом старое место, и найденное старое **переносит сам**
// (в сейф, а старое стирает). Остальное переносит `migrate` порциями.
//
// Модуль ничего не знает про Worker: сейф и работа с базой приходят в createEmailVault(). Проверка — test/email-vault.test.mjs.

const UID_RE = /^\d{1,15}$/;
const PURPOSE_IDX = 'emailidx';
const PURPOSE_EMAIL = 'email';

export function normalizeEmail(raw) {
  const e = String(raw == null ? '' : raw).trim().toLowerCase();
  if (e.length < 5 || e.length > 254) return null;
  if (/[\s\u0000-\u001f<>(),;:"\\\[\]]/.test(e)) return null;
  const m = /^([^@]{1,64})@([^@]{3,190})$/.exec(e);
  if (!m || !m[2].includes('.') || m[2].startsWith('.') || m[2].endsWith('.') || m[2].includes('..')) return null;
  return e;
}
// Прежний ключ в emailLogins (в игре, панели, лаунчере и ВидеоЧате он один и тот же).
export const legacyKey = (email) => email.replace(/\./g, ',');

export function createEmailVault({ vault, dbGet, dbUpdate }) {
  const idxPath = (idx) => `vaultEmail/idx/${idx}`;
  const userPath = (uid) => `vaultEmail/users/${uid}`;
  const safeOpen = async (purpose, token, where) => { try { return await vault.open(purpose, token, where); } catch { return null; } };

  async function sealedUidAt(idx) {
    const raw = await dbGet(idxPath(idx));
    if (!raw) return null;
    const uid = await safeOpen(PURPOSE_IDX, raw, idxPath(idx));
    return uid && UID_RE.test(uid) ? uid : null;
  }
  async function sealedEmailOf(uid) {
    const raw = await dbGet(userPath(uid));
    return raw ? await safeOpen(PURPOSE_EMAIL, raw, userPath(uid)) : null;
  }
  const legacyUidOf = async (email) => {
    const v = await dbGet(`emailLogins/${legacyKey(email)}`);
    return v != null && UID_RE.test(String(v)) ? String(v) : null;
  };

  // Записать связку «почта ↔ аккаунт» в сейф и убрать старые следы. Возвращает { ok } или { ok:false, reason }.
  async function put(uid, email, { forceClean = true } = {}) {
    if (!UID_RE.test(String(uid))) return { ok: false, reason: 'bad-user' };
    const n = normalizeEmail(email);
    if (!n) return { ok: false, reason: 'bad-email' };
    uid = String(uid);
    const idx = await vault.blind(PURPOSE_IDX, n);
    const holder = await sealedUidAt(idx);
    if (holder && holder !== uid) return { ok: false, reason: 'taken' };
    const old = await legacyUidOf(n);
    if (old && old !== uid) return { ok: false, reason: 'taken' };
    const updates = {};
    // прежняя почта этого же человека (если сменил) — её отпечаток освобождаем
    const prev = await sealedEmailOf(uid);
    if (prev && prev !== n) {
      const prevIdx = await vault.blind(PURPOSE_IDX, prev);
      if ((await sealedUidAt(prevIdx)) === uid) updates[idxPath(prevIdx)] = null;
    }
    updates[idxPath(idx)] = await vault.seal(PURPOSE_IDX, uid, idxPath(idx));
    updates[userPath(uid)] = await vault.seal(PURPOSE_EMAIL, n, userPath(uid));
    if (forceClean) {
      updates[`emailLogins/${legacyKey(n)}`] = null;
      updates[`users/${uid}/attachedEmail`] = null;
      // старая почта в открытом виде, если у человека была другая
      const plain = await dbGet(`users/${uid}/attachedEmail`);
      const pn = typeof plain === 'string' ? normalizeEmail(plain) : null;
      if (pn && pn !== n && (await legacyUidOf(pn)) === uid) updates[`emailLogins/${legacyKey(pn)}`] = null;
    }
    await dbUpdate(updates);
    return { ok: true };
  }

  // Вход по почте: чей это аккаунт. Старую запись переносит в сейф.
  async function lookup(email) {
    const n = normalizeEmail(email);
    if (!n) return null;
    const idx = await vault.blind(PURPOSE_IDX, n);
    const uid = await sealedUidAt(idx);
    if (uid) return uid;
    const old = await legacyUidOf(n);
    if (!old) return null;
    try { await put(old, n); } catch { /* перенос — по возможности; ответ от этого не зависит */ }
    return old;
  }

  // Своя почта человека (для показа в настройках). Старую запись тоже переносит.
  async function getOwn(uid) {
    if (!UID_RE.test(String(uid))) return null;
    uid = String(uid);
    const sealed = await sealedEmailOf(uid);
    if (sealed) return sealed;
    const plain = await dbGet(`users/${uid}/attachedEmail`);
    const n = typeof plain === 'string' ? normalizeEmail(plain) : null;
    if (!n) return null;
    const holder = await legacyUidOf(n);
    if (holder && holder !== uid) return null; // почта привязана к другому — чужую не показываем и не переносим
    try { await put(uid, n); } catch { /* см. выше */ }
    return n;
  }

  // Отвязать почту (свою).
  async function remove(uid) {
    if (!UID_RE.test(String(uid))) return { ok: false, reason: 'bad-user' };
    uid = String(uid);
    const n = await sealedEmailOf(uid);
    const updates = { [userPath(uid)]: null, [`users/${uid}/attachedEmail`]: null };
    if (n) {
      const idx = await vault.blind(PURPOSE_IDX, n);
      if ((await sealedUidAt(idx)) === uid) updates[idxPath(idx)] = null;
      if ((await legacyUidOf(n)) === uid) updates[`emailLogins/${legacyKey(n)}`] = null;
    }
    await dbUpdate(updates);
    return { ok: true };
  }

  // Порцией перенести старые записи emailLogins в сейф. Берёт до `limit` ключей после `after` (по порядку ключей).
  async function migrate({ after = '', limit = 100 } = {}) {
    const keys = Object.keys((await dbGet('emailLogins', { shallow: true })) || {}).sort();
    const todo = keys.filter((k) => k > after).slice(0, Math.max(1, Math.min(500, limit | 0)));
    let moved = 0, skipped = 0, taken = 0;
    for (const k of todo) {
      const v = await dbGet(`emailLogins/${k}`);
      const email = normalizeEmail(k.replace(/,/g, '.'));
      if (!email || v == null || !UID_RE.test(String(v))) { skipped++; continue; }
      const r = await put(String(v), email);
      if (r.ok) moved++; else if (r.reason === 'taken') taken++; else skipped++;
    }
    return { moved, skipped, taken, last: todo.length ? todo[todo.length - 1] : after, left: keys.filter((k) => k > (todo.length ? todo[todo.length - 1] : after)).length };
  }

  // Порцией пройти по игрокам и убрать из users/<id>/attachedEmail открытые почты (перенос в сейф). Список игроков — только ключи.
  async function migrateUsers({ after = '', limit = 25 } = {}) {
    const ids = Object.keys((await dbGet('users', { shallow: true })) || {}).filter((k) => UID_RE.test(k)).sort();
    const todo = ids.filter((k) => k > after).slice(0, Math.max(1, Math.min(200, limit | 0)));
    let moved = 0, dropped = 0;
    for (const uid of todo) {
      const plain = await dbGet(`users/${uid}/attachedEmail`);
      if (plain == null) continue;
      const n = typeof plain === 'string' ? normalizeEmail(plain) : null;
      const holder = n ? await legacyUidOf(n) : null;
      if (n && (!holder || holder === uid)) {
        const r = await put(uid, n);
        if (r.ok) { moved++; continue; }
      }
      // почта чужая / неразборчивая / занята другим: открытую копию всё равно убираем
      await dbUpdate({ [`users/${uid}/attachedEmail`]: null });
      dropped++;
    }
    const last = todo.length ? todo[todo.length - 1] : after;
    return { moved, dropped, last, left: ids.filter((k) => k > last).length };
  }

  return { put, lookup, getOwn, remove, migrate, migrateUsers };
}
