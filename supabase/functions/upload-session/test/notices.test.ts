// 149차 공지 게시판: 관리자만 쓰기·고치기·지우기 · 누구나 목록·최신 한 줄 · 대시보드·전체 응답에 최신 한 줄.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

async function setup(t: TestContext) {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eA = await pinEntry('1111');
  const eS = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eA, 조사자: eS }) };
  const handler = makeHandler(e, pg.fetch, () => new Date('2026-11-26T09:00:00Z'), () => {});
  const admin = await tokenFor(e, '배준호', eA);
  const surveyor = await tokenFor(e, '조사자', eS);
  const call = async (token: string, body: Record<string, unknown>) => {
    const res = await handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
    return { status: res.status, json: (await res.json()) as any };
  };
  await call(admin, { action: 'me' });
  await call(surveyor, { action: 'me' });
  const a = (await call(admin, { action: 'city_create', name: '제다' })).json.id as number;
  return { call, admin, surveyor, a };
}

test('notice: 관리자만 쓰기·고치기·지우기, 누구나 읽기 · 고정 먼저 최신 순 · 칸 검사', async (t) => {
  const { call, admin, surveyor } = await setup(t);
  assert.equal((await call(surveyor, { action: 'notice_save', title: '조사자 글' })).status, 403);
  assert.equal((await call(admin, { action: 'notice_save', title: '  ' })).status, 400);
  assert.equal((await call(admin, { action: 'notice_save', title: 'x'.repeat(201) })).status, 400);
  assert.equal((await call(admin, { action: 'notice_save', title: 'a', category: '' })).status, 400);
  assert.equal((await call(surveyor, { action: 'notice_latest' })).json, null);
  const n1 = (await call(admin, { action: 'notice_save', title: ' 첫 공지 ', body: '본문1', category: '일반' })).json;
  assert.deepEqual([n1.title, n1.body, n1.category, n1.pinned, n1.author], ['첫 공지', '본문1', '일반', false, '배준호']);
  const n2 = (await call(admin, { action: 'notice_save', title: '고정 공지', pinned: true })).json;
  const n3 = (await call(admin, { action: 'notice_save', title: '셋째' })).json;
  const list = (await call(surveyor, { action: 'notices' })).json;
  assert.deepEqual(list.map((n: any) => n.title), ['고정 공지', '셋째', '첫 공지']);
  assert.deepEqual((await call(surveyor, { action: 'notice_latest' })).json.id, n3.id);
  // 고치기 — 최신 한 줄은 id 기준(고쳐도 '새 글'이 아님)
  const e1 = (await call(admin, { action: 'notice_save', id: n1.id, title: '첫 공지(수정)', body: '', category: '작업' })).json;
  assert.deepEqual([e1.id, e1.title, e1.category], [n1.id, '첫 공지(수정)', '작업']);
  assert.equal((await call(surveyor, { action: 'notice_latest' })).json.id, n3.id);
  assert.equal((await call(surveyor, { action: 'notice_save', id: n1.id, title: 'x' })).status, 403);
  assert.equal((await call(admin, { action: 'notice_save', id: 99999, title: 'x' })).status, 404);
  // 지우기
  assert.equal((await call(surveyor, { action: 'notice_delete', id: n2.id })).status, 403);
  assert.deepEqual((await call(admin, { action: 'notice_delete', id: n2.id })).json, { deleted: n2.id });
  assert.equal((await call(admin, { action: 'notice_delete', id: n2.id })).status, 404);
  assert.equal((await call(admin, { action: 'notice_delete', id: 'x' })).status, 400);
  assert.deepEqual((await call(admin, { action: 'notices' })).json.map((n: any) => n.id), [n3.id, n1.id]);
});

test('notice: 대시보드·전체 응답에 최신 한 줄(notice_latest)', async (t) => {
  const { call, admin, surveyor, a } = await setup(t);
  assert.equal((await call(surveyor, { action: 'dashboard', city_id: a })).json.notice_latest, null);
  const n = (await call(admin, { action: 'notice_save', title: '공지', category: '일반' })).json;
  const d = (await call(surveyor, { action: 'dashboard', city_id: a, polygons: false })).json;
  assert.deepEqual([d.notice_latest.id, d.notice_latest.title], [n.id, '공지']);
  assert.ok(d.me && Array.isArray(d.boundaries), '대시보드 본문은 그대로');
  const o = (await call(surveyor, { action: 'overview', polygons: false })).json;
  assert.equal(o.notice_latest.id, n.id);
});
