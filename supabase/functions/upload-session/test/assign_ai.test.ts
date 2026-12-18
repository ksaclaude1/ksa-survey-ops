// 12-18 배분 지시 읽기: 가짜 Anthropic 응답으로 요청 모양·답 거르기 — 과금 없음
import test from 'node:test';
import assert from 'node:assert/strict';
import { MODEL, cleanInstr, readInstr } from '../actions/assign_ai.ts';
import { HttpError } from '../errors.ts';

const names = ['배준호', '김택한', '정범구'];
const input = { text: '배준호는 북쪽 위주로, 김택한 이번 주 빼', names, today: '2026-12-18', period: { from: '2026-12-20', to: '2027-01-16' },
  weeks: [{ week: 1, start: '2026-12-22', end: '2026-12-26' }] };

function fake(reply: object) {
  const bodies: any[] = [];
  const fetchFn = async (url: string | URL | Request, init?: RequestInit) => {
    assert.ok(String(url).endsWith('/v1/messages'), String(url));
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ id: 'm', type: 'message', role: 'assistant', model: MODEL, usage: { input_tokens: 1, output_tokens: 1 }, stop_sequence: null, ...reply });
  };
  return { fetchFn, bodies };
}
const answer = (o: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(o) }], stop_reason: 'end_turn' });

test('12-18 readInstr: Opus 5.5 · 구조화 출력 · 지시와 명단을 보내고 답을 거른다', async () => {
  const { fetchFn, bodies } = fake(answer({
    people: [
      { name: '배준호', exclude: [], prefer: 'N' },
      { name: '김택한', exclude: [{ from: '2026-12-22', to: '2026-12-26' }], prefer: '' },
      { name: '홍길동', exclude: [], prefer: 'S' },
    ],
    unknown: ['ZD_120은 정범구'],
  }));
  const out = await readInstr('k', fetchFn, input);
  const b = bodies[0];
  assert.equal(b.model, 'claude-opus-5-5');
  assert.equal(b.output_config.format.type, 'json_schema');
  assert.equal(b.output_config.effort, 'low');
  assert.ok(!('thinking' in b) && !('temperature' in b));
  assert.match(b.messages[0].content, /북쪽 위주/);
  assert.match(b.messages[0].content, /정범구/);
  assert.deepEqual(out.people, [
    { name: '배준호', exclude: [], prefer: 'N' },
    { name: '김택한', exclude: [{ from: '2026-12-22', to: '2026-12-26' }], prefer: '' },
  ]);
  assert.deepEqual(out.unknown, ['ZD_120은 정범구', '홍길동(명단에 없음)']);
});

test('12-18 readInstr: 거절·JSON 아님은 화면이 알 수 있는 오류', async () => {
  await assert.rejects(readInstr('k', fake({ content: [], stop_reason: 'refusal' }).fetchFn, input), (e: unknown) => e instanceof HttpError && e.code === 'ai_refused');
  await assert.rejects(readInstr('k', fake({ content: [{ type: 'text', text: '음…' }], stop_reason: 'end_turn' }).fetchFn, input),
    (e: unknown) => e instanceof HttpError && e.code === 'ai_bad_answer');
});

test('12-18 cleanInstr: 틀린 날짜·모르는 방향·빈 조건은 버린다', () => {
  const out = cleanInstr({ people: [
    { name: '배준호', exclude: [{ from: '2026-12-30', to: '2026-12-22' }, { from: '12/22', to: '12/26' }], prefer: '북' },
    { name: '정범구', exclude: [], prefer: 'C' },
  ], unknown: 'x' }, names);
  assert.deepEqual(out, { people: [{ name: '정범구', exclude: [], prefer: 'C' }], unknown: [] });
  assert.deepEqual(cleanInstr(null, names), { people: [], unknown: [] });
});
