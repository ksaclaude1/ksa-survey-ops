import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseNames } from './names.js';

test('parse_names_lines_commas_dedupe_blanks', () => {
  assert.deepEqual(parseNames(' 맹수영, 최호진\n\n정범구 ,,\r\n이광수\n맹수영\n  \n김봉근,우스만,말릭1,말릭2'), ['맹수영', '최호진', '정범구', '이광수', '김봉근', '우스만', '말릭1', '말릭2']);
  assert.deepEqual(parseNames(''), []);
  assert.deepEqual(parseNames('한, 한'), ['한']); // NFD 한 = NFC 한 → 하나로
});
