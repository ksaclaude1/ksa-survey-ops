// 96차 [내려받기] 하나: 날짜 고르기·받을 것 체크 → 조사DB·ETC·공사정보를 그날 것으로.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pickedDay, etcMissing, run, resetDownloadMenu, recentDays, wizardRequest, jobDays, jobNames } from './download.js';

const dash = { today: '2026-11-12' };

test('12-09 iWizard 여러 날: 최근 날(달 넘김) · 한 날 = 그날 · 여러 날 = 가장 최근 고른 날 차수 + 앞선 날 more', () => {
  assert.deepEqual(recentDays('2026-12-02', 3), ['2026-12-02', '2026-12-01', '2026-11-30']);
  assert.equal(wizardRequest({ '2026-12-09': { names: [], videos: [] } }), null);
  assert.deepEqual(wizardRequest({ '2026-12-08': { names: ['김봉근'], videos: [] } }), { day: '2026-12-08', names: ['김봉근'], videos: [] });
  const r = wizardRequest({
    '2026-12-09': { names: [], videos: [] }, // 오늘은 켰지만 아무도 안 고름 → 차수는 12-08
    '2026-12-07': { names: ['이광수'], videos: ['배준호'] },
    '2026-12-08': { names: ['김봉근', '이광수'], videos: [] },
  });
  assert.deepEqual(r, { day: '2026-12-08', names: ['김봉근', '이광수'], videos: [], more: [{ day: '2026-12-07', names: ['이광수'], videos: ['배준호'] }] });
  assert.equal(jobDays(r), '12-07+12-08');
  assert.equal(jobNames(r), '이광수, 배준호(영상), 김봉근');
});

test('b96_picked_day_defaults_to_today_and_never_future', () => {
  assert.equal(pickedDay(null, '2026-11-12'), '2026-11-12');
  assert.equal(pickedDay('2026-11-10', '2026-11-12'), '2026-11-10');
  assert.equal(pickedDay('2026-11-13', '2026-11-12'), '2026-11-12');
});

test('b96_etc_missing_reason', () => {
  assert.equal(etcMissing({ status: '완료', size: 10 }), null);
  assert.equal(etcMissing({ status: '없음' }), '그날 ETC가 없습니다');
  assert.equal(etcMissing({ status: '병합 중' }), '아직 병합 중입니다');
  assert.equal(etcMissing({ status: null }), '아직 병합 전입니다');
  assert.equal(etcMissing(null), '그날 병합본이 없습니다');
});

function fakes(over = {}) {
  const calls = [];
  const saved = [];
  const notes = [];
  return {
    calls, saved, notes,
    deps: {
      call: async (action, body) => {
        calls.push([action, body]);
        if (action === 'etc_merge_status') return { status: '완료', size: 3 };
        if (action === 'road_control_info') return { name: 'N1_road_control_20261110.zip', size: 2 };
        return null;
      },
      ranged: async (action, body, size) => (calls.push([action, body, size]), new Uint8Array([1, 2, 3])),
      bytes: async (action, body) => (calls.push([action, body]), new Uint8Array([9, 9])),
      save: async (_dir, name) => saved.push(name),
      note: async (title, text) => notes.push([title, text]),
      survey: async (_dash, _deps, day) => calls.push(['survey', day]),
      picked: () => ['가'],
      ...over,
    },
  };
}

test('b96_run_gets_all_three_for_the_picked_day', async () => {
  resetDownloadMenu({ day: '2026-11-10' });
  const f = fakes();
  assert.deepEqual(await run(dash, f.deps), []);
  assert.deepEqual(f.calls.map((c) => [c[0], c[1]?.day ?? c[1]]), [
    ['survey', '2026-11-10'], ['etc_merge_status', '2026-11-10'], ['etc_merge_get', '2026-11-10'],
    ['road_control_info', '2026-11-10'], ['road_control_get', '2026-11-10'],
  ]);
  assert.deepEqual(f.saved, ['20261110_ETC.zip', 'N1_road_control_20261110.zip']); // 119차: 날짜_ETC zip
  assert.deepEqual(f.notes, []);
});

test('b96_run_only_checked_kinds_and_reports_missing_once', async () => {
  resetDownloadMenu({ kinds: { survey: true, etc: false, road: true } });
  const f = fakes({ picked: () => [], call: async (action, body) => (f.calls.push([action, body]), null) });
  const fails = await run(dash, f.deps);
  assert.equal(fails.length, 2);
  assert.ok(fails[0].startsWith('조사DB') && fails[1].startsWith('공사정보'));
  assert.equal(f.calls.some((c) => c[0] === 'etc_merge_status'), false); // 체크 안 한 ETC는 안 부른다
  assert.equal(f.notes.length, 1);
  assert.ok(f.notes[0][1].startsWith('2026-11-12 — '));
  resetDownloadMenu();
});
