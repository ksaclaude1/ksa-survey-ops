// 12-16 텔레그램 진행·완료 알림(AI 없음): 트리거가 bot_outbox에 쌓고 flushBot이 보낸다. 받는 곳 = 요청한 방 > 요청한 사람 1:1 > 없음.
import test from 'node:test';
import assert from 'node:assert/strict';
import { makePg } from './pg.ts';
import { env } from './helpers.ts';
import { flushBot } from '../bot_notify.ts';
import { makeDb } from '../db.ts';

test('12-16 iWizard·N1 단계·결과 알림 → 텔레그램', async (t) => {
  const sent: { chat: number; text: string }[] = [];
  const tg = async (url: string | URL | Request, init?: RequestInit) => {
    assert.ok(String(url).startsWith('https://api.telegram.org/bottok/'));
    if (init?.body instanceof FormData) { // 로그 파일: 'FILE 이름|캡션|내용'
      const f = init.body.get('document') as File;
      sent.push({ chat: Number(init.body.get('chat_id')), text: `FILE ${f.name}|${init.body.get('caption')}|${await f.text()}` });
      return Response.json({ ok: true });
    }
    const b = JSON.parse(String(init?.body));
    sent.push({ chat: b.chat_id, text: b.text });
    return Response.json({ ok: true });
  };
  const pg = await makePg(tg as never); // 수파베이스 주소가 아니면 tg로
  const fetchFn = pg.fetch;
  t.after(() => pg.close());
  const e = { ...env(), TG_TOKEN: 'tok' } as never;
  const db = makeDb(e, pg.fetch as never, () => {});
  const flush = async () => { sent.length = 0; await flushBot(db, e, fetchFn as never, () => {}); return sent.map((s) => [s.chat, s.text] as [number, string]); };
  const one = async (sql: string) => (await pg.query(sql))[0] as any;

  await pg.query(`insert into users (name, pin_entry, is_admin) values ('배준호', 'x', true), ('김관리', 'y', true)`);
  await pg.query(`insert into bot_users (name, tg_id) values ('배준호', '1001')`);
  const iw = (await one(`insert into iwizard_requests (actor, day, names, videos, status) values ('배준호', '2026-12-16', '{가,나}', '{다}', 'pending') returning id`)).id;
  const set = (sql: string) => pg.query(`update iwizard_requests set ${sql}, updated_at = now() where id = ${iw}`);

  await set(`status = 'claimed', stage = 'downloading', claimed_at = now()`);
  await set(`live_log = 'a'`); // 단계 그대로 = 알림 없음
  await set(`stage = 'uploading'`);
  let out = await flush();
  assert.equal(out.length, 2);
  assert.equal(out[0][0], 1001); // 요청한 사람 1:1
  assert.match(out[0][1], /📥 1\/4 데이터 받는 중\niWizard 요청 \d+번 · 2026-12-16 · 가, 나, 다\(영상\)/);
  assert.match(out[1][1], /⬆ 2\/4 iWizard 업로드 중/);

  await pg.query(`select bot_set_notify('iwizard', ${iw}, -500)`); // 텔레그램에서 요청 = 그 방
  const log = Array.from({ length: 30 }, (_, i) => `줄${i + 1}`).join('\n');
  await set(`stage = 'done', status = 'done', live_log = 'tail', full_log = '${log}'`);
  out = await flush();
  assert.equal(out.length, 2); // 로그 파일 먼저, 그다음 완료
  assert.equal(out[0][0], -500);
  assert.match(out[0][1], /^FILE iwizard_\d+_20261216_log\.txt\|iWizard 요청 \d+번 · 2026-12-16 · 가, 나, 다\(영상\) — 전체 로그\(조사DB 업로드 \+ SHP 추출\)\|줄1\n[\s\S]*줄30$/);
  assert.match(out[1][1], /^✅ 완료 — 조사DB 업로드·SHP 추출이 모두 끝났습니다\n.* · \d+분\nSHP: 20261216_survey_Data\.zip\n전체 로그는 위 파일에 있습니다\.$/);
  assert.deepEqual(await flush(), []); // 한 번만

  // 실패 + 오류
  const iw2 = (await one(`insert into iwizard_requests (actor, day, names, status, stage) values ('배준호', '2026-12-15', '{가}', 'claimed', 'uploading') returning id`)).id;
  await pg.query(`update iwizard_requests set status = 'needs_review', error = 'uploading 단계에서 멈췄습니다' where id = ${iw2}`);
  out = await flush();
  assert.match(out[0][1], /⚠ 확인이 필요합니다[\s\S]*오류: uploading 단계에서 멈췄습니다/);

  // 텔레그램 등록 안 한 사람의 요청 = 안 보냄
  const iw3 = (await one(`insert into iwizard_requests (actor, day, names, status) values ('김관리', '2026-12-15', '{나}', 'pending') returning id`)).id;
  await pg.query(`update iwizard_requests set status = 'claimed', stage = 'downloading' where id = ${iw3}`);
  assert.deepEqual(await flush(), []);

  // N1: 시작·끝(손 업로드 포함)
  const n1 = (await one(`insert into n1_requests (day, requested_by) values ('2026-12-16', '배준호') returning id`)).id;
  await pg.query(`update n1_requests set status = 'running', started_at = now() where id = ${n1}`);
  await pg.query(`update n1_requests set log = 'x' where id = ${n1}`);
  await pg.query(`update n1_requests set status = 'failed', error = '업로더 소식 없음(10분)', partial = true, finished_at = now(), log = E'1\\n2' where id = ${n1}`);
  out = await flush();
  assert.equal(out.length, 3);
  assert.match(out[0][1], /^⬆ N1 업로드 시작\nN1 \d+번 · 2026-12-16$/);
  assert.match(out[1][1], /^FILE n1_\d+_20261216_log\.txt\|N1 \d+번 · 2026-12-16 — 전체 로그\|1\n2$/);
  assert.match(out[2][1], /❌ N1 업로드 실패[\s\S]*일부만[\s\S]*오류: 업로더 소식 없음\(10분\)\n전체 로그는 위 파일에 있습니다\.$/);

  // 토큰 없으면 꺼내지도 않는다
  await pg.query(`update n1_requests set status = 'cancelled' where id = ${n1}`);
  await flushBot(db, env() as never, fetchFn as never, () => {});
  assert.equal((await one(`select count(*)::int as n from bot_outbox`)).n, 1);
});
