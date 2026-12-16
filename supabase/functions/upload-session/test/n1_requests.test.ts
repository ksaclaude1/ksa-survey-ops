// 12-16 N1 업로드 요청(사용자 「N1 업로드도 요청에 넣어주고」 · 「N1로그도 실시간으로 보여주고 로그를 남겨놔야 돼」 · 「자동아니야 내가 요청했을 때만」)
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

test('12-16 n1_requests: 요청·선점·로그·손 업로드·취소', async (t) => {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eA = await pinEntry('1111');
  const eS = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eA, 조사자: eS }) };
  const handler = makeHandler(e, pg.fetch, () => new Date('2026-12-16T09:00:00Z'), () => {});
  const admin = await tokenFor(e, '배준호', eA);
  const surveyor = await tokenFor(e, '조사자', eS);
  const call = async (token: string, body: Record<string, unknown>) => {
    const res = await handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    return { status: res.status, json: (await res.json()) as any };
  };
  for (const tk of [admin, surveyor]) await call(tk, { action: 'me' });

  assert.equal((await call(surveyor, { action: 'n1_request', day: '2026-12-15' })).status, 403);
  assert.equal((await call(surveyor, { action: 'n1_live' })).status, 403);
  assert.equal((await call(admin, { action: 'n1_request', day: '2026-12-17' })).status, 400); // 내일
  const r1 = await call(admin, { action: 'n1_request', day: '2026-12-15' });
  assert.equal(r1.status, 200);
  const id = r1.json as number;
  assert.equal((await call(admin, { action: 'n1_request', day: '2026-12-15' })).status, 409); // 같은 날 대기 중

  let live = (await call(admin, { action: 'n1_live' })).json;
  assert.equal(live.worker_seen, null);
  assert.equal(live.job.status, 'pending');
  assert.equal(live.job.source, 'request');

  const job = (await call(admin, { action: 'n1_claim', worker_id: 'pc1' })).json;
  assert.deepEqual(job, { id, day: '2026-12-15', use_r: true });
  assert.equal((await call(admin, { action: 'n1_claim', worker_id: 'pc1' })).json, null);
  live = (await call(admin, { action: 'n1_live' })).json;
  assert.ok(live.worker_seen);
  assert.equal(live.job.status, 'running');

  assert.equal((await call(admin, { action: 'n1_update', id, status: 'running', log: 'a'.repeat(30000) })).status, 200);
  assert.equal((await call(admin, { action: 'n1_log', id })).json.log.length, 20000);
  assert.equal((await call(admin, { action: 'n1_update', id, status: 'bogus' })).status, 400);
  assert.equal((await call(admin, { action: 'n1_update', id, status: 'running', wizard: 'yes' })).status, 400);
  assert.equal((await call(admin, { action: 'n1_update', id, status: 'running', wizard: true })).status, 200); // 12-16 iWizard 켜기 직전
  assert.equal((await call(admin, { action: 'n1_cancel', id })).status, 409); // iWizard를 켠 뒤(업로더 살아 있음)는 취소 못 함
  await call(admin, { action: 'n1_update', id, status: 'done', name: '20261215_1' });
  const done = (await call(admin, { action: 'n1_log', id })).json;
  assert.equal(done.status, 'done');
  assert.equal(done.upload_name, '20261215_1');
  assert.ok(done.finished_at);
  assert.equal((await call(admin, { action: 'n1_request', day: '2026-12-15', use_r: false })).status, 200); // 끝났으니 다시 가능

  const m = (await call(admin, { action: 'n1_manual', worker_id: 'pc1', day: '2026-12-16' })).json as number;
  const ml = (await call(admin, { action: 'n1_log', id: m })).json;
  assert.deepEqual([ml.source, ml.status, ml.requested_by], ['manual', 'running', '배준호']);
  await call(admin, { action: 'n1_update', id: m, status: 'failed', error: '끊김', partial: true });
  assert.equal((await call(admin, { action: 'n1_log', id: m })).json.partial, true);

  const p = (await call(admin, { action: 'n1_request', day: '2026-12-14' })).json as number;
  assert.equal((await call(admin, { action: 'n1_cancel', id: p })).status, 200);
  assert.equal((await call(admin, { action: 'n1_log', id: p })).json.status, 'cancelled');

  // 12-16 진행 중이어도 iWizard 켜기 전이면 취소 → 업로더의 'iWizard 켜기 직전' 알림은 409(iWizard를 안 켬)
  const qq = (await call(admin, { action: 'n1_request', day: '2026-12-11' })).json as number;
  await pg.query(`update n1_requests set status = 'running', worker = 'pc1', started_at = now() where id = ${qq}`); // 업로더가 가져감
  assert.equal((await call(admin, { action: 'n1_cancel', id: qq })).status, 200);
  const qc = (await call(admin, { action: 'n1_log', id: qq })).json;
  assert.equal(qc.status, 'cancelled');
  assert.match(qc.error, /iWizard 켜기 전/);
  assert.equal((await call(admin, { action: 'n1_update', id: qq, status: 'running', wizard: true })).status, 409);
  // iWizard를 켰어도 업로더 소식이 2분 넘게 없으면(꺼짐·다시 켬) 취소
  const s = (await call(admin, { action: 'n1_request', day: '2026-12-10' })).json as number;
  await pg.query(`update n1_requests set status = 'running', worker = 'pc1', started_at = now() where id = ${s}`);
  assert.equal((await call(admin, { action: 'n1_update', id: s, status: 'running', wizard: true })).status, 200);
  assert.equal((await call(admin, { action: 'n1_cancel', id: s })).status, 409);
  await pg.query(`update n1_requests set updated_at = now() - interval '3 minutes' where id = ${s}`);
  assert.equal((await call(admin, { action: 'n1_cancel', id: s })).status, 200);
  assert.match((await call(admin, { action: 'n1_log', id: s })).json.error, /업로더 소식 없음/);
  assert.equal((await call(admin, { action: 'n1_log', id: 99999 })).status, 404);
  live = (await call(admin, { action: 'n1_live' })).json;
  assert.equal(live.recent.length, 6);
  assert.equal(live.recent[0].log, undefined); // 목록엔 로그 없음

  // 리뷰: 10분 넘게 소식 없는 running은 실패로 닫혀 그날을 막지 않는다
  const q = (await call(admin, { action: 'n1_request', day: '2026-12-13' })).json as number;
  await pg.query(`update n1_requests set status = 'running' where id = $1`, [q]); // 업로더가 가져간 상태
  assert.equal((await call(admin, { action: 'n1_request', day: '2026-12-13' })).status, 409);
  await pg.query(`update n1_requests set updated_at = now() - interval '11 minutes' where id = $1`, [q]);
  assert.equal((await call(admin, { action: 'n1_request', day: '2026-12-13' })).status, 200);
  const stale = (await call(admin, { action: 'n1_log', id: q })).json;
  assert.equal(stale.status, 'failed');
  assert.match(stale.error, /소식 없음/);
  // 손 업로드가 같은 날 대기 요청을 대신한다(두 번 올리지 않게)
  const m2 = (await call(admin, { action: 'n1_manual', worker_id: 'pc1', day: '2026-12-13' })).json as number;
  assert.ok(m2 > 0);
  assert.deepEqual(await pg.query(`select status from n1_requests where day = '2026-12-13' and source = 'request' order by id`),
    [{ status: 'failed' }, { status: 'cancelled' }]);
});
