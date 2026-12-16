// 178차: 명단 밖 이름의 영상 완료 배지.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { videoOnlyNames } from './dashboard.js';

test('b178_video_only_names: 영상조사DB를 올렸는데 조사자 명단에 없는 이름만, 가나다순', () => {
  assert.deepEqual(videoOnlyNames({ surveyors: ['김봉근', '우스만'], video_done: ['우스만', '하', '가', '하'] }), ['가', '하']);
  assert.deepEqual(videoOnlyNames({ surveyors: ['가'] }), []);
});
