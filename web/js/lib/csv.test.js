import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv } from './csv.js';

test('csv_quotes_newlines_bom', () => {
  const BOM = '﻿';
  const text = `${BOM}a,"b,b2",c\r\n"line1\nline2",x,"he said ""hi"""\r\n`;
  assert.deepEqual(parseCsv(text), [
    ['a', 'b,b2', 'c'],
    ['line1\nline2', 'x', 'he said "hi"'],
  ]);
});

test('csv_empty_input_returns_no_rows', () => {
  assert.deepEqual(parseCsv(''), []);
});

test('csv_no_trailing_newline_last_row_included', () => {
  assert.deepEqual(parseCsv('a,b\nc,d'), [
    ['a', 'b'],
    ['c', 'd'],
  ]);
});

test('csv_blank_line_is_one_empty_field', () => {
  assert.deepEqual(parseCsv('a,b\n\n'), [['a', 'b'], ['']]);
});
