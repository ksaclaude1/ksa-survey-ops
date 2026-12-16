import test from 'node:test';
import assert from 'node:assert/strict';
import { cityCenter, mapTarget, linkBox, KSA_VIEW } from './mapcenter.js';

test('b45 cityCenter: 이름에 든 사우디 도시(긴 이름 먼저) → 좌표 + 확대 12, 모르면 null', () => {
  assert.deepEqual(cityCenter('리야드 1차'), { center: [24.7136, 46.6753], zoom: 12 });
  assert.equal(cityCenter('제다').center[0], 21.4858);
  assert.deepEqual(cityCenter('알아흐사 2차').center, cityCenter('호푸프').center);
  assert.deepEqual(cityCenter('카심').center, cityCenter('부라이다').center);
  assert.deepEqual(cityCenter('북부 국경').center, cityCenter('아라르').center);
  assert.deepEqual(cityCenter('알자우프').center, cityCenter('사카카').center);
  assert.ok(cityCenter('하프르 알바틴'));
  assert.notDeepEqual(cityCenter('알바하').center, cityCenter('하프르 알바틴').center); // '바하'가 '알바틴'에 안 걸린다
  for (const n of ['메카', '메디나', '담맘', '코바르', '다란', '타이프', '하일', '아브하', '아시르', '지잔', '나지란', '타북', '얀부', '카티프', '주바일', '우나이자']) {
    assert.ok(cityCenter(n), n);
  }
  assert.equal(cityCenter('테스트시'), null);
  assert.equal(cityCenter(''), null);
  assert.equal(cityCenter(null), null);
});

test('b45 mapTarget: 바운더리 → 링크 범위 → 저장 위치 → 표 → 사우디 전체', () => {
  const box = [46, 24, 47, 25];
  const saved = { lat: 21.5, lon: 39.2, zoom: 11 };
  assert.deepEqual(mapTarget({ hasBoundaries: true, linkBox: box, saved, name: '리야드' }), { kind: 'fit' });
  assert.deepEqual(mapTarget({ hasBoundaries: false, linkBox: box, saved, name: '리야드' }), { kind: 'box', box });
  assert.deepEqual(mapTarget({ hasBoundaries: false, linkBox: null, saved, name: '리야드' }), { kind: 'center', center: [21.5, 39.2], zoom: 11, src: 'saved' });
  assert.deepEqual(mapTarget({ hasBoundaries: false, name: '리야드 1차' }), { kind: 'center', center: [24.7136, 46.6753], zoom: 12, src: 'table' });
  assert.deepEqual(mapTarget({ hasBoundaries: false, name: '테스트시' }), { kind: 'center', ...KSA_VIEW, src: 'ksa' });
  assert.deepEqual(mapTarget({ hasBoundaries: false, overview: true, name: null }), { kind: 'center', ...KSA_VIEW, src: 'ksa' }); // [전체] 바운더리 없음
});

test('b45 linkBox: packLinks bbox 전체 범위, 링크 없으면 null', () => {
  const pk = { n: 2, bbox: Float64Array.from([46, 24, 46.5, 24.5, 46.2, 23.9, 47, 24.1]) };
  assert.deepEqual(linkBox(pk), [46, 23.9, 47, 24.5]);
  assert.equal(linkBox({ n: 0, bbox: new Float64Array(0) }), null);
  assert.equal(linkBox(null), null);
});
