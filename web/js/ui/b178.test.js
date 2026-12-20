// 178차: 명단 밖 이름의 영상 완료 배지 → 12-20 제출 줄 네 칸(위 조사·아래 영상 조사 / 왼쪽 완료·오른쪽 미완료).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { submissionGrid } from './dashboard.js';

test('12-20 submissionGrid: 조사·영상 조사 × 완료·미완료', () => {
  const view = {
    surveyors: ['가', '나', '다', '라', '마'],
    submissions: [{ name: '가', state: '완료' }, { name: '나', state: '없음' }],
    no_plan: ['다', '라'],
    video_done: ['라', '하', '우스만', '하'],
    members: [{ name: '가', kind: 'field' }, { name: '우스만', kind: 'video' }, { name: '바', kind: 'video' }],
  };
  assert.deepEqual(submissionGrid(view), {
    surveyDone: ['가', '나', '다'], // 완료·없음(R6)·계획 없음
    surveyWait: ['마'], // 라 = 계획 없음이지만 영상조사DB를 올려 조사 줄에서 빠짐(156차)
    videoDone: ['라', '우스만', '하'], // 178차: 명단 밖 이름(하)도, 중복 없이 가나다순
    videoWait: ['바'], // 영상 조사 명단에서 아직 안 올린 사람
  });
  // 옛 응답(no_plan·video_done·members 없음): 제출 없는 사람은 조사 미완료, 영상 칸은 비어 있음
  assert.deepEqual(submissionGrid({ surveyors: ['가', '나'], submissions: [{ name: '가', state: '완료' }] }),
    { surveyDone: ['가'], surveyWait: ['나'], videoDone: [], videoWait: [] });
});
