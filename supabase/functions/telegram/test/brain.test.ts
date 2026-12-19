// 12-16 텔레그램 비서 두뇌: 가짜 Anthropic 응답으로 도구 루프·명령 pending·권한별 도구·루프 상한·파일 — 과금 없음
import test from 'node:test';
import assert from 'node:assert/strict';
import { ADVISOR, EXECUTOR, makeBrain, toMessages } from '../brain.ts';
import type { BotUser } from '../handler.ts';

const admin: BotUser = { name: '배준호', is_admin: true, can_command: true };
const viewer: BotUser = { name: '조사자', is_admin: false, can_command: false };
const base = { private: true, chat: 1, tg: '1' };

function fake(replies: unknown[]) {
  const bodies: any[] = [];
  const fetchFn = async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/v1/files/') && u.endsWith('/content')) return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    if (u.includes('/v1/files/')) return Response.json({ id: 'f1', type: 'file', filename: 'out/표.xlsx', mime_type: 'application/x', size_bytes: 3, created_at: '2026-12-16T00:00:00Z' });
    assert.ok(u.endsWith('/v1/messages?beta=true') || u.endsWith('/v1/messages'), u);
    bodies.push(JSON.parse(String(init?.body)));
    assert.match(new Headers(init?.headers).get('anthropic-beta') ?? '', /advisor-tool-2026-03-01/);
    assert.ok(!('betas' in bodies.at(-1)));
    const r = replies.shift();
    assert.ok(r, '응답이 더 필요함');
    return Response.json({ id: 'm', type: 'message', role: 'assistant', model: EXECUTOR, usage: { input_tokens: 1, output_tokens: 1 }, stop_sequence: null, ...r as object });
  };
  return { fetchFn, bodies };
}

const text = (t: string) => ({ content: [{ type: 'text', text: t }], stop_reason: 'end_turn' });
const use = (name: string, input: object, id = 'tu1') => ({ content: [{ type: 'tool_use', id, name, input }], stop_reason: 'tool_use' });

test('12-16 toMessages: 같은 역할 합치기·user로 시작', () => {
  assert.deepEqual(toMessages([{ role: 'assistant', text: 'a' }, { role: 'user', text: 'b' }, { role: 'user', text: 'c' }], 'd'),
    [{ role: 'user', content: 'b\nc\nd' }]);
});

test('12-16 brain: 글만 / 읽기 도구 / 명령 pending / 권한 / 루프 상한 / 파일', async () => {
  const reads: [string, string, object][] = [];
  const readTool = async (u: BotUser, name: string, input: Record<string, unknown>) => (reads.push([u.name, name, input]), { rows: [{ n: 3 }] });

  let f = fake([text('안녕하세요')]);
  assert.equal((await makeBrain('k', f.fetchFn as never, readTool, () => {})({ ...base, user: admin, history: [], text: '안녕' })).text, '안녕하세요');
  const b0 = f.bodies[0];
  assert.equal(b0.model, EXECUTOR);
  assert.deepEqual(b0.tools.find((t: any) => t.type === 'advisor_20260301'), { type: 'advisor_20260301', name: 'advisor', model: ADVISOR, max_uses: 3 });
  assert.ok(b0.tools.some((t: any) => t.name === 'compute_request'));

  f = fake([text('네')]);
  await makeBrain('k', f.fetchFn as never, readTool, () => {})({ ...base, user: viewer, history: [], text: '안녕' });
  assert.ok(!f.bodies[0].tools.some((t: any) => ['compute_request', 'n1_request'].includes(t.name))); // 명령 권한 없으면 명령 도구 없음

  f = fake([use('query', { sql: 'select 1' }), text('3건입니다')]);
  const r = await makeBrain('k', f.fetchFn as never, readTool, () => {})({ ...base, user: admin, history: [], text: '몇 건?' });
  assert.equal(r.text, '3건입니다');
  assert.deepEqual(reads.at(-1), ['배준호', 'query', { sql: 'select 1' }]);
  const tr = f.bodies[1].messages.at(-1).content[0];
  assert.deepEqual([tr.type, tr.tool_use_id, tr.content], ['tool_result', 'tu1', '{"rows":[{"n":3}]}']);

  f = fake([use('compute_request', { day: '2026-12-15' })]);
  const p = await makeBrain('k', f.fetchFn as never, readTool, () => {})({ ...base, user: admin, history: [], text: '어제 계산 다시' });
  assert.deepEqual(p.pending, { tool: 'compute_request', args: { day: '2026-12-15' }, summary: '2026-12-15 매일 계산 다시 돌리기' });
  assert.equal(f.bodies.length, 1); // 실행하지 않고 끝

  f = fake(Array.from({ length: 8 }, (_, i) => use('iwizard_live', {}, `t${i}`)));
  assert.match((await makeBrain('k', f.fetchFn as never, readTool, () => {})({ ...base, user: admin, history: [], text: '계속' })).text, /너무 길어졌습니다/);

  f = fake([{ content: [
    { type: 'bash_code_execution_tool_result', tool_use_id: 's1', content: { type: 'bash_code_execution_result', stdout: '', stderr: '', return_code: 0,
      content: [{ type: 'bash_code_execution_output', file_id: 'f1' }] } },
    { type: 'text', text: '엑셀을 보냅니다' }], stop_reason: 'end_turn', container: { id: 'c1', expires_at: '2026-12-16T01:00:00Z' } }]);
  const withFile = await makeBrain('k', f.fetchFn as never, readTool, () => {})({ ...base, user: admin, history: [], text: '엑셀로' });
  assert.deepEqual(withFile.files?.map((x) => [x.name, x.bytes.length]), [['표.xlsx', 3]]);
});
