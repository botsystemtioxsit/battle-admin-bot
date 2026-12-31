// Разбор ключа связи и очистка отчёта Ghost Shell Recorder. Запуск: node cloudflare-worker/role-gateway/test/recorder-link.test.mjs
import { parseKey, cleanName, cleanReport, oneLine, linkStatus, REPORT_MAX_LINES, REPORT_LINE_MAX } from '../src/recorder-link.mjs';

let bad = 0;
const t = (name, cond, extra) => { console.log(cond ? 'PASS' : 'FAIL', name, cond ? '' : JSON.stringify(extra)); if (!cond) bad++; };
const ID = 'a1b2c3d4e5f60718', SEC = 'f'.repeat(48);

t('ключ разбирается', JSON.stringify(parseKey(ID + '.' + SEC)) === JSON.stringify({ id: ID, secret: SEC }));
t('пробелы и заглавные буквы вокруг ключа не мешают', parseKey('  ' + (ID + '.' + SEC).toUpperCase() + '\n')?.id === ID);
for (const [n, v] of [['пусто', ''], ['без точки', ID + SEC], ['короткий id', 'abc.' + SEC], ['короткий секрет', ID + '.abcd'], ['не hex', ID + '.' + 'z'.repeat(40)], ['лишнее', ID + '.' + SEC + '.x'], ['не строка', { a: 1 }], ['null', null]]) t('ключ отклонён: ' + n, parseKey(v) === null, v);

t('одна строка: переводы строк и невидимые знаки убраны', oneLine('a\nb\r\u202ec\u200bd\t e', 50) === 'a b c d e', oneLine('a\nb\r\u202ec\u200bd\t e', 50));
t('одна строка: обрезается', oneLine('x'.repeat(500), 20).length === 20);
t('имя по умолчанию', cleanName('  \n ') === 'Recorder' && cleanName(null) === 'Recorder');
t('имя очищено', cleanName('A\nB\u202eC') === 'A B C', cleanName('A\nB\u202eC'));

let r = cleanReport({ ver: '1.0.3', state: 'запись идёт', lines: ['раз', 'два'] });
t('нормальный отчёт', r && r.ver === '1.0.3' && r.state === 'запись идёт' && r.lines.length === 2, r);
t('чужое поле не проходит', !('x' in cleanReport({ state: 's', x: 1 })));
t('версия с мусором отброшена', cleanReport({ ver: '1.0;<script>', state: 's' }).ver === '');
r = cleanReport({ state: 's', lines: Array.from({ length: 500 }, (_, i) => 'строка ' + i) });
t('строк не больше лимита, остаются последние', r.lines.length === REPORT_MAX_LINES && r.lines.at(-1) === 'строка 499', r.lines.length);
r = cleanReport({ state: 's', lines: ['x'.repeat(5000)] });
t('длинная строка обрезана', r.lines[0].length === REPORT_LINE_MAX);
r = cleanReport({ state: 's', lines: ['[12:00] иначе\n[12:01] ПОДДЕЛЬНАЯ строка', 5, null, '', '   '] });
t('перевод строки не позволяет подделать вторую строку журнала', r.lines.length === 2 && !r.lines[0].includes('\n'), r);
t('пустой отчёт отклонён', cleanReport({}) === null && cleanReport(null) === null && cleanReport('x') === null && cleanReport({ state: '  ', lines: [] }) === null);

const now = 1_000_000_000;
t('статус: нет отчётов', linkStatus(0, now) === 'none' && linkStatus(NaN, now) === 'none');
t('статус: на связи', linkStatus(now - 60_000, now) === 'online');
t('статус: нет связи', linkStatus(now - 4 * 60_000, now) === 'offline');

console.log(bad ? `\nПровалено: ${bad}` : '\nALL PASS');
process.exit(bad ? 1 : 0);
