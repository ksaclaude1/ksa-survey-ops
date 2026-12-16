// 테스트 공용: fixtures/ 파일을 ArrayBuffer·문자열로 읽는다 (make_web_fixtures.py가 만든 것).
import { readFileSync } from 'node:fs';

const dir = new URL('./fixtures/', import.meta.url);
export const buf = (name) => {
  const b = readFileSync(new URL(name, dir));
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
};
export const text = (name) => readFileSync(new URL(name, dir), 'utf8');
export const expected = JSON.parse(text('expected.json'));
