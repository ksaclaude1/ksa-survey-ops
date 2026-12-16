import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readXlsx, readSheetsFrom, colIndex } from './xlsx.js';
import { zipStore } from './zip.js';
import { makeXlsx, jeddahXlsx, jeddahRows } from './xlsxmake.helper.js';

test('colIndex: A=0, Z=25, AA=26, AG=32', () => {
  assert.deepEqual(['A1', 'Z9', 'AA1', 'AG12'].map(colIndex), [0, 25, 26, 32]);
});

test('readXlsx: deflate 압축 진짜 xlsx — 시트 순서·이름, 수(날짜 일련번호)·sharedStrings 글·빈 칸', async () => {
  const sheets = await readXlsx(await jeddahXlsx());
  assert.deepEqual(sheets.map((s) => s.name), ['Sheet1', '제다', 'Sheet2']);
  // 빈 칸은 ''(사이) · 줄 끝 빈 칸은 없다(짧은 줄) · 빈 줄 = []
  const want = jeddahRows().map((r) => {
    const x = [...r];
    while (x.length && x.at(-1) === '') x.pop();
    return x;
  });
  const got = sheets[1].rows;
  assert.deepEqual(got, want);
  assert.equal(got[0][1], 46339);
  assert.equal(got[1][0], '맹수영');
  assert.deepEqual(sheets[2].rows, []);
});

test('readXlsx: 저장(0) 방식 zip · inlineStr · 참/거짓 · 수식 글 · 엔터티 · r 없는 칸 · 건너뛴 줄', async () => {
  const sheet = '<worksheet><sheetData>'
    + '<row r="1"><c r="A1" t="inlineStr"><is><t>a&amp;b</t></is></c><c r="C1" t="b"><v>1</v></c></row>'
    + '<row r="3"><c t="str"><f>X</f><v>&lt;hi&gt;</v></c><c><v>2.5</v></c></row>'
    + '</sheetData></worksheet>';
  const bytes = zipStore([
    { name: 'xl/workbook.xml', data: '<workbook><sheets><sheet name="S &amp; 1" sheetId="1" r:id="rId1"/></sheets></workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', data: '<Relationships><Relationship Id="rId1" Target="/xl/worksheets/s.xml"/></Relationships>' },
    { name: 'xl/worksheets/s.xml', data: sheet },
  ]);
  const [s] = await readXlsx(bytes.buffer);
  assert.equal(s.name, 'S & 1');
  assert.deepEqual(s.rows, [['a&b', '', true], [], ['<hi>', 2.5]]);
});

test('readXlsx: sharedStrings 서식 조각(<r>)은 이어 붙이고 읽는 법(<rPh>)은 뺀다', async () => {
  const bytes = await makeXlsx([{ name: 'A', rows: [['x']] }]);
  const [s] = await readXlsx(bytes);
  assert.deepEqual(s.rows, [['x']]);
  const rich = zipStore([
    { name: 'xl/workbook.xml', data: '<workbook><sheets><sheet name="A" r:id="r1"/></sheets></workbook>' },
    { name: 'xl/_rels/workbook.xml.rels', data: '<Relationships><Relationship Id="r1" Target="worksheets/a.xml"/></Relationships>' },
    { name: 'xl/worksheets/a.xml', data: '<worksheet><sheetData><row r="1"><c r="B1" t="s"><v>0</v></c></row></sheetData></worksheet>' },
    { name: 'xl/sharedStrings.xml', data: '<sst><si><r><t>골목</t></r><r><t>길</t></r><rPh><t>ゴル</t></rPh></si></sst>' },
  ]);
  assert.deepEqual((await readXlsx(rich))[0].rows, [['', '골목길']]);
});

test('readXlsx: zip이 아니거나 통합 문서가 없으면 xlsx_format', async () => {
  await assert.rejects(readXlsx(new TextEncoder().encode('hello')), /xlsx_format/);
  await assert.rejects(readXlsx(zipStore([{ name: 'a.txt', data: 'x' }])), /xlsx_format/);
});

test('readSheetsFrom: CSV(UTF-8·EUC-KR) 한 시트, .xls는 xlsx_xls', async () => {
  const [s] = await readSheetsFrom('p.csv', new TextEncoder().encode(',46339\n맹수영,주요도로\n'));
  assert.deepEqual(s.rows, [['', '46339'], ['맹수영', '주요도로']]);
  const euc = new Uint8Array([0xb0, 0xf1, 0xb8, 0xf1, 0xb1, 0xe6]); // '골목길' EUC-KR
  assert.deepEqual((await readSheetsFrom('p.CSV', euc))[0].rows, [['골목길']]);
  await assert.rejects(readSheetsFrom('old.xls', new Uint8Array(4)), /xlsx_xls/);
  assert.equal((await readSheetsFrom('x.xlsx', await jeddahXlsx())).length, 3);
});
