import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQuestion } from '../src/lib/model.js';
import { buildExam, examPackage, markAttempt, matchesShortAnswer, parseRoster, resultRows, resultSheets, attemptStatus } from '../src/lib/examsession.js';
import { studentOrder, isStudentEmail } from '../src/lib/examshared.js';
import { encryptForAegis, decryptForAegis, quitPasswordProof, fromBase64Url, toBase32, fromBase32, QR_SCHEME, newExamKey, examKeyHash } from '../src/lib/qrcrypt.js';
import { writeXlsx, readXlsx, columnName } from '../src/lib/xlsx.js';

const mc = (text, answers, extra = {}) => ({ ...createQuestion('multichoice'), questiontext: text, answers: answers.map(([t, f]) => ({ text: t, fraction: f, feedback: '' })), ...extra });
const sa = (text, answers, extra = {}) => ({ ...createQuestion('shortanswer'), questiontext: text, answers: answers.map(([t, f]) => ({ text: t, fraction: f, feedback: '' })), ...extra });

function sample() {
  return [
    { ...createQuestion('description'), questiontext: 'Read this' },
    mc('Pick one', [['Red', 0], ['Green', 100], ['Blue', 0], ['All of the above', 0]], { defaultgrade: 2 }),
    mc('Pick two', [['A', 50], ['B', 50], ['C', -100]], { single: false }),
    sa('Capital of France?', [['Paris', 100], ['*paris*', 50]]),
    { ...createQuestion('essay'), questiontext: 'Discuss' },
    mc('Hidden', [['x', 100]], { hidden: true }),
  ];
}

test('buildExam keeps the key away from the items', () => {
  const { items, key, skipped } = buildExam(sample());
  assert.deepEqual(items.map((i) => i.kind), ['desc', 'mc', 'mc', 'sa']);
  assert.deepEqual(skipped.map((s) => s.reason), ['type', 'hidden']);
  assert.ok(!JSON.stringify(items).includes('fraction'));
  assert.ok(!JSON.stringify(items).includes('Paris'));
  const one = items[1];
  assert.equal(one.multi, false);
  assert.deepEqual(one.choices.map((c) => [c.i, c.pin]), [[0, false], [1, false], [2, false], [3, true]]);
  assert.deepEqual(Object.values(key).map((k) => k.number), [1, 2, 3]);
  assert.equal(key[one.id].grade, 2);
});

test('marking multiple choice and short answers', () => {
  const qs = sample();
  const { key } = buildExam(qs);
  const [, single, multi, short] = qs;
  assert.deepEqual(markAttempt(key, { [single.id]: [1], [multi.id]: [0, 1], [short.id]: '  paris ' }).score, 4);
  const partial = markAttempt(key, { [single.id]: [0], [multi.id]: [0, 2], [short.id]: 'in Paris maybe' });
  assert.equal(partial.score, 0.5);
  assert.equal(partial.answered, 3);
  assert.equal(partial.max, 4);
  assert.equal(markAttempt(key, {}).answered, 0);
  assert.ok(matchesShortAnswer('Jakarta', 'jakarta'));
  assert.ok(!matchesShortAnswer('Jakarta', 'jakarta', true));
  assert.ok(matchesShortAnswer('a.b', 'a.b') && !matchesShortAnswer('a.b', 'axb'));
});

test('each student gets their own order, the same every time, with descriptions and pinned answers in place', () => {
  const { items } = buildExam([...sample(), ...Array.from({ length: 8 }, (_, n) => mc(`Q${n}`, [['a', 100], ['b', 0], ['c', 0], ['d', 0]]))]);
  const a = studentOrder(items, 'exam/alice');
  const b = studentOrder(items, 'exam/bob');
  assert.deepEqual(studentOrder(items, 'exam/alice'), a);
  assert.notDeepEqual(a.map((i) => i.id), b.map((i) => i.id));
  assert.equal(a[0].kind, 'desc');
  assert.deepEqual(new Set(a.map((i) => i.id)), new Set(items.map((i) => i.id)));
  const pinned = a.find((i) => i.choices?.some((c) => c.pin));
  assert.equal(pinned.choices.at(-1).pin, true);
  assert.deepEqual(studentOrder(items, 'x', { shuffleQuestions: false, shuffleAnswers: false }), items);
});

test('the exam package leaves out what its importer refuses and numbers the rest', () => {
  const one = mc('One choice', [['only', 100]]);
  const pkg = examPackage(' Quiz ', [...sample(), one], new Date(Date.UTC(2026, 11, 9)));
  assert.equal(pkg.format, 'aegis-exam');
  assert.equal(pkg.version, 1);
  assert.equal(pkg.title, 'Quiz');
  assert.equal(pkg.exportedAt, '2026-12-09T00:00:00.000Z');
  assert.equal(pkg.skipped, 3);
  assert.ok(!pkg.items.some((i) => i.id === one.id));
  assert.deepEqual(Object.values(pkg.key).map((k) => k.number), [1, 2, 3]);
  assert.equal(pkg.items.filter((i) => i.kind !== 'desc').length, Object.keys(pkg.key).length);
  assert.ok(!('multi' in Object.values(pkg.key).find((k) => k.kind === 'sa')));
});

test("only students' campus accounts", () => {
  assert.ok(isStudentEmail('Andi@Student.UB.ac.id'));
  assert.ok(!isStudentEmail('andi@ub.ac.id'));
  assert.ok(!isStudentEmail('andi@x.student.ub.ac.id'));
  assert.ok(!isStudentEmail('andi@student.ub.ac.id.evil.com'));
  assert.ok(!isStudentEmail(null));
});

test('class lists from pasted spreadsheets and CSV', () => {
  const { students, skipped } = parseRoster('No\tNIM\tNama\tEmail\n1\t215150200111001\tAndi Pratama\tAndi@Student.ub.ac.id\n2\t215150200111002\tBudi\t\n3;215150200111003;Citra Dewi;citra@student.ub.ac.id');
  assert.deepEqual(students, [
    { nim: '215150200111001', name: 'Andi Pratama', email: 'andi@student.ub.ac.id' },
    { nim: '215150200111003', name: 'Citra Dewi', email: 'citra@student.ub.ac.id' },
  ]);
  assert.equal(skipped, 1);
});

test('results: roster order, statuses, late answers and spreadsheet', () => {
  const qs = sample();
  const { key } = buildExam(qs);
  const exam = { duration: 600, ended: false };
  const t0 = Date.UTC(2026, 0, 1, 8);
  const attempts = [
    { uid: 'u1', email: 'citra@x.id', name: 'Citra', startedAt: t0, saved: t0 + 100_000, submitted: t0 + 100_000, answers: { [qs[1].id]: [1] }, violations: [{ r: 'Aplikasi ditinggalkan.', t: t0 + 5000 }] },
    { uid: 'u2', email: 'zed@x.id', name: 'Zed', startedAt: t0, saved: t0 + 700_000, submitted: null, answers: {}, violations: [] },
  ];
  const roster = [{ nim: '1', name: 'Andi', email: 'andi@x.id' }, { nim: '3', name: 'Citra Dewi', email: 'citra@x.id' }];
  const rows = resultRows(exam, key, attempts, roster, t0 + 200_000);
  assert.deepEqual(rows.map((r) => [r.name, r.status]), [['Andi', 'not-started'], ['Citra Dewi', 'submitted'], ['Zed', 'working']]);
  assert.equal(rows[1].score, 2);
  assert.equal(rows[1].percent, 50);
  assert.equal(rows[2].late, true);
  assert.equal(attemptStatus(attempts[1], exam, t0 + 601_000), 'time-up');
  assert.equal(attemptStatus(attempts[1], { ...exam, ended: true }, t0), 'time-up');
  const sheets = resultSheets(rows, key);
  assert.deepEqual(sheets.map((s) => s.name), ['Scores', 'Answers', 'Key']);
  assert.equal(sheets[1].rows[2][4], 'B');
  assert.equal(sheets[2].rows[1][2], 'B');
  const back = readXlsx(writeXlsx(sheets));
  assert.equal(back[0][2], 'Name');
  assert.equal(back[2][2], 'Citra Dewi');
  assert.equal(back[2][8], '2');
});

test('an exam Aegis stopped at the violation limit', () => {
  const { key } = buildExam(sample());
  const exam = { duration: 600, ended: false };
  const violations = [{ r: 'left the app', t: 1 }, { r: 'left the app', t: 2 }, { r: 'left the app', t: 2, stop: true }];
  const attempt = { email: 'a@x.id', name: 'A', startedAt: 0, saved: 3, submitted: 3, answers: {}, violations };
  assert.equal(attemptStatus(attempt, exam, 5), 'stopped');
  const [row] = resultRows(exam, key, [attempt], [], 5);
  assert.equal(row.violations.length, 2);
  assert.equal(row.stopped.t, 2);
  assert.match(resultSheets([row], key)[0].rows[1][4], /^Stopped \(violation limit\)/);
});

test('xlsx reads shared strings written by Excel', async () => {
  const { zipSync, strToU8 } = await import('fflate');
  const files = {
    'xl/workbook.xml': '<workbook xmlns:r="r"><sheets><sheet name="A" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>NIM</t></si><si><r><t>Andi </t></r><r><t>&amp; Co</t></r></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"><c r="B2"><v>42</v></c></row></sheetData></worksheet>',
  };
  const rows = readXlsx(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]))));
  assert.deepEqual(rows, [['NIM', '', 'Andi & Co'], ['', '42']]);
  assert.equal(columnName(0), 'A');
  assert.equal(columnName(27), 'AB');
});

// A key pair for the tests only; the real private key is built into Aegis and kept out of the repositories.
const TEST_PUBLIC = 'BP03L0huhOwLI05HknpZuuj8vMBdIoGkMY9rOfC4AMW__c4L09OsqbIMDN6dtdzApQKtoXDqVZ7OIEiWvTdV0BA';
const TEST_D = 'MfBXphHnIk1Rxhvex9VPPEYjt666lvOZDGvJ1I032L4';

test('QR codes are encrypted for Aegis', async () => {
  const pub = fromBase64Url(TEST_PUBLIC);
  const jwk = { kty: 'EC', crv: 'P-256', d: TEST_D, x: Buffer.from(pub.slice(1, 33)).toString('base64url'), y: Buffer.from(pub.slice(33)).toString('base64url') };
  const payload = { v: 2, u: 'https://example.org/exam.html#abc', p: await quitPasswordProof('rahasia123', new Uint8Array(16), 10000) };
  const text = await encryptForAegis(payload, TEST_PUBLIC);
  assert.ok(text.startsWith(QR_SCHEME));
  assert.ok(!text.includes('example'));
  assert.match(text, /^[A-Z0-9:]+$/);
  assert.deepEqual(fromBase32(toBase32(Uint8Array.of(0, 1, 2, 250, 255))), Uint8Array.of(0, 1, 2, 250, 255));
  assert.notEqual(await encryptForAegis(payload, TEST_PUBLIC), text);
  assert.deepEqual(await decryptForAegis(text, jwk), payload);
  const { pbkdf2Sync } = await import('node:crypto');
  assert.deepEqual(payload.p, [10000, 'AAAAAAAAAAAAAAAAAAAAAA', pbkdf2Sync('rahasia123', Buffer.alloc(16), 10000, 32, 'sha256').toString('base64url')]);
});

test('exam keys: base64url as Aegis accepts them, and their hash in lower-case hex', async () => {
  const k = newExamKey();
  assert.match(k, /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(newExamKey(), k);
  const { createHash } = await import('node:crypto');
  assert.equal(await examKeyHash(k), createHash('sha256').update(k).digest('hex'));
});
