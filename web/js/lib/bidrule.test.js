import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkNewBid } from './bidrule.js';

const all = [{ bid: 'B-1' }, { bid: 'B-2' }, { bid: 'M-1', kind: 'main' }];
const alley = { bid: 'B-1', kind: 'alley' };
const main = { bid: 'M-1', kind: 'main' };

test('ok_trims_and_normalizes', () => {
  assert.deepEqual(checkNewBid('  B-9 ', alley, all), { value: 'B-9', error: null });
  assert.deepEqual(checkNewBid('구역-1', alley, all), { value: '구역-1', error: null });
  assert.equal(checkNewBid('é', alley, all).value, 'é');
  assert.equal(checkNewBid('b-1', alley, all).error, null); // 자기 자신의 대소문자만 바꾸기
  assert.equal(checkNewBid('M-2', main, all).error, null);
});

test('errors', () => {
  assert.equal(checkNewBid('   ', alley, all).error, '이름을 입력해 주세요');
  assert.equal(checkNewBid('x'.repeat(61), alley, all).error, '60자 이하로 입력해 주세요');
  assert.equal(checkNewBid('a/b', alley, all).error, '/ \\ : * ? " < > | 는 쓸 수 없습니다');
  assert.equal(checkNewBid('CON', alley, all).error, '쓸 수 없는 이름입니다');
  assert.equal(checkNewBid('nul.1', alley, all).error, '쓸 수 없는 이름입니다');
  assert.equal(checkNewBid('M-5', alley, all).error, '골목길 이름은 M-로 시작할 수 없습니다');
  assert.equal(checkNewBid('X-5', main, all).error, '메인도로 이름은 M-로 시작해야 합니다');
  assert.equal(checkNewBid('b-2', alley, all).error, '이미 있는 이름입니다');
  assert.equal(checkNewBid('M-', main, all).error, '메인도로 이름은 M- 뒤에 이름이 있어야 합니다');
  assert.equal(checkNewBid('M-M-3', main, all).error, 'M-M-로 시작할 수 없습니다');
});

test('same_name_is_ok_even_if_it_breaks_rules', () => {
  // 리뷰 N2: 규칙이 생기기 전 이름('M-M-3')을 열었다 그대로 저장해도 오류 없이 no-op
  assert.deepEqual(checkNewBid(' M-M-3 ', { bid: 'M-M-3', kind: 'main' }, [{ bid: 'M-M-3' }]), { value: 'M-M-3', error: null });
});
