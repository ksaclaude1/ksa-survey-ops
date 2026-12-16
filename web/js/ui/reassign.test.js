import test from 'node:test';
import assert from 'node:assert/strict';
import { sendMoves } from './reassign.js';

const dash = {
  city_id: 7,
  boundaries: [{ bid: 'A1', kind: 'alley', week: 3 }, { bid: 'M-1', kind: 'main', week: null }, { bid: 'A2', kind: 'alley' }],
  last_assign: { alley: { people: [{ name: '가' }], mode: 'weeks' }, main: null },
  assign_defaults: { people: [{ name: '나' }], has_plan: true },
};

test('b61 sendMoves: 종류마다 assign_apply 한 번(메인 먼저), 주차는 그대로, 그 종류 마지막 params 재사용, run은 늦은 것 먼저', async () => {
  const calls = [];
  let id = 10;
  const send = async (action, body) => {
    calls.push([action, body]);
    return { run_id: ++id };
  };
  const r = await sendMoves(dash, [{ bid: 'A1', to: '나' }, { bid: 'M-1', to: '가' }, { bid: 'A2', to: '가' }], send);
  assert.deepEqual(calls.map(([a, b]) => [a, b.items]), [
    ['assign_apply', [{ bid: 'M-1', name: '가' }]],
    ['assign_apply', [{ bid: 'A1', name: '나', week: 3 }, { bid: 'A2', name: '가' }]],
  ]);
  assert.deepEqual(calls[1][1].params, { mode: 'weeks', people: [{ name: '가' }] });
  assert.deepEqual(calls[0][1].params, { people: [{ name: '나' }] }); // 메인 run 없음 → 도시 기본값(계획은 다른 종류라 안 붙임)
  assert.deepEqual(r, { runs: [12, 11], done: [{ bid: 'M-1', to: '가' }, { bid: 'A1', to: '나' }, { bid: 'A2', to: '가' }], error: null });
});

test('b61 sendMoves: 옛 params가 bad_request면 params 없이 한 번 더, 다른 오류는 거기서 멈추고 끝난 것만', async () => {
  const seen = [];
  const send = async (action, body) => {
    seen.push(body.params);
    if (seen.length === 1) throw Object.assign(new Error('x'), { code: 'bad_request' });
    if (seen.length === 3) throw Object.assign(new Error('y'), { code: 'stale' });
    return { run_id: 5 };
  };
  const r = await sendMoves(dash, [{ bid: 'M-1', to: '가' }, { bid: 'A1', to: '나' }], send);
  assert.deepEqual(seen[1], { people: [] });
  assert.deepEqual(r.runs, [5]);
  assert.deepEqual(r.done, [{ bid: 'M-1', to: '가' }]);
  assert.equal(r.error.code, 'stale');
});

test('60차 Amendment 2 sendMoves: 진행중은 set_assignee로 하나씩(되돌리기용 direct = 원래 담당자), 진행예정은 그대로 assign_apply', async () => {
  const d = { ...dash, boundaries: [{ bid: 'A1', kind: 'alley', status: '진행중', assignee: '가' }, { bid: 'A2', kind: 'alley', status: '진행예정', assignee: '가' }] };
  const calls = [];
  const send = async (action, body) => {
    calls.push([action, body]);
    return action === 'assign_apply' ? { run_id: 3 } : {};
  };
  const r = await sendMoves(d, [{ bid: 'A1', to: '나' }, { bid: 'A2', to: '나' }], send);
  assert.deepEqual(calls.map(([a, b]) => [a, b.bid ?? b.items.map((i) => i.bid).join()]), [['set_assignee', 'A1'], ['assign_apply', 'A2']]);
  assert.deepEqual(calls[0][1], { city_id: 7, bid: 'A1', name: '나' });
  assert.deepEqual(r, { runs: [3], done: [{ bid: 'A1', to: '나' }, { bid: 'A2', to: '나' }], error: null, direct: [{ bid: 'A1', from: '가' }] });
});
