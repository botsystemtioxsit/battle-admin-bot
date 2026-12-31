// Связь программы Ghost Shell Recorder (репозиторий launcher) с Терминалом: разбор ключа и очистка отчёта.
// Чистые функции, ничего не знают ни про Worker, ни про базу — их проверяет test/recorder-link.test.mjs.
//
// Ключ связи — «<id>.<секрет>»: id (16 шестнадцатеричных знаков) называет программу, секрет (32–64 знака) знает только она.
// В базе лежит только sha256 секрета (узел recorders, закрыт правилами). Отчёт — состояние и последние строки журнала.

export const RECORDER_ID_RE = /^[0-9a-f]{16}$/;
export const RECORDER_SECRET_RE = /^[0-9a-f]{32,64}$/;
export const RECORDER_MAX_PAIRED = 10;
export const REPORT_MIN_INTERVAL_MS = 15000;      // чаще раза в 15 секунд отчёт не принимается
export const REPORT_MAX_BODY = 24000;             // байт в запросе
export const REPORT_MAX_LINES = 80;
export const REPORT_LINE_MAX = 300;
const CTRL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;   // управляющие, нулевой ширины и «перевёрнутые» (RTL) знаки

// Одна короткая строка: без переводов строк (иначе в панели можно подделать «чужую» строку), без невидимых знаков.
export function oneLine(v, max) {
  return String(v ?? '').replace(CTRL, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function parseKey(text) {
  const m = /^\s*([0-9a-f]{16})\.([0-9a-f]{32,64})\s*$/.exec(String(text || '').toLowerCase());
  return m ? { id: m[1], secret: m[2] } : null;
}

export function cleanName(v) {
  return oneLine(v, 40) || 'Recorder';
}

// → {ver, state, lines} или null, если это не похоже на отчёт.
export function cleanReport(body) {
  if (!body || typeof body !== 'object') return null;
  const lines = Array.isArray(body.lines) ? body.lines.slice(-REPORT_MAX_LINES).map((l) => oneLine(l, REPORT_LINE_MAX)).filter(Boolean) : [];
  const ver = /^[0-9A-Za-z._-]{1,20}$/.test(String(body.ver || '')) ? String(body.ver) : '';
  const state = oneLine(body.state, 300);
  if (!state && !lines.length) return null;
  return { ver, state, lines };
}

// Статус для панели по возрасту последнего отчёта.
export function linkStatus(at, now) {
  if (!Number.isFinite(at) || at <= 0) return 'none';
  const age = now - at;
  return age < 3 * 60 * 1000 ? 'online' : 'offline';
}
