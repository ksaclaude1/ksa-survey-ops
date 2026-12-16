import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alleyOverlapWarning } from './city_settings.js';

test('alley_overlap_warning_when_main_has_4_to_9', () => {
  assert.equal(alleyOverlapWarning([1, 2, 3]), null);
  assert.equal(alleyOverlapWarning(null), null);
  assert.equal(alleyOverlapWarning([1, 2, 3, 4]), '메인도로 등급에 4~9가 들어 있어 골목길에서 빠집니다');
  assert.equal(alleyOverlapWarning([9], true), '메인도로 등급에 4~9가 들어 있어 골목길에서 빠집니다');
  // 리뷰 M8: 메인 바운더리가 없으면 가져오기·다시 계산은 4~9 전부, 매일 계산만 뺀다
  assert.equal(alleyOverlapWarning([4], false), '메인도로 등급에 4~9가 들어 있어 매일 계산에서는 골목길에서 빠집니다(메인 바운더리가 없어 가져오기·다시 계산 연장에는 들어감)');
});
