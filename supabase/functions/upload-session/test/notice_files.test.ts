// 12-16 공지 첨부(사용자 「공지에 파일이 안올라가네. 내려 받을 수도 있어야 돼. 이미지도 보여지게」): asset_sessions kind notice(관리자만,
// 이름 n…_, 확장자 목록) → asset_chunk → notice_save files → notices에 목록 → notice_file_get(누구나, 사진 inline·나머지 attachment).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

type Handler = (req: Request) => Promise<Response>;
const call = (h: Handler, token: string, body: unknown) =>
  h(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
const md5 = (b: Uint8Array) => createHash('md5').update(b).digest('hex');

test('12-16 공지 첨부: 올리기(관리자)·목록·받기(누구나)', async (t) => {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eA = await pinEntry('1111');
  const eS = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eA, 조사자: eS }) };
  const h = makeHandler(e, pg.fetch, () => new Date('2026-12-16T09:00:00Z'), () => {});
  const admin = await tokenFor(e, '배준호', eA);
  const surveyor = await tokenFor(e, '조사자', eS);
  for (const tk of [admin, surveyor]) await call(h, tk, { action: 'me' });

  const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
  const pdf = new Uint8Array([37, 80, 68, 70, 9]);
  const files = [
    { kind: 'notice', name: 'nmj3k2a1x_현장 사진.png', size: png.length, md5: md5(png), bytes: png },
    { kind: 'notice', name: 'nmj3k2a1y_안내문.pdf', size: pdf.length, md5: md5(pdf), bytes: pdf },
  ];
  const desc = files.map(({ bytes: _b, ...d }) => d);
  assert.equal((await call(h, surveyor, { action: 'asset_sessions', files: desc })).status, 403); // 조사자는 못 올림
  const bad = async (f: Record<string, unknown>) => (await call(h, admin, { action: 'asset_sessions', files: [{ ...desc[0], ...f }] })).status;
  assert.equal(await bad({ name: '현장.png' }), 400); // 앞머리 없음
  assert.equal(await bad({ name: 'nmj3k2a1x_x.exe' }), 400); // 받지 않는 확장자
  // 12-21(사용자 「500mb 로 올려줘」): 한 개 500 MB까지 — 전체 업로드 상한(upload_rules 200 MB)보다 커도 세션·조각 중계가 받는다
  const MB500 = 500 * 1024 * 1024;
  assert.equal(await bad({ size: MB500 + 1 }), 413);
  const big = (await (await call(h, admin, { action: 'asset_sessions', files: [{ ...desc[1], name: 'nmj3k2a1w_추출영상.zip', size: MB500 }] })).json()) as { results: { url: string }[] };
  const probe = await h(new Request('https://x.test/', { method: 'POST', body: new Uint8Array(0), headers: {
    Authorization: `Bearer ${admin}`, 'X-Action': 'asset_chunk', 'X-Upload-Url': big.results[0].url, 'X-Chunk-Start': '-1', 'X-Total-Size': String(MB500) } }));
  assert.equal(probe.status, 200);
  const { results } = (await (await call(h, admin, { action: 'asset_sessions', files: desc })).json()) as { results: { url: string }[] };
  for (const [i, r] of results.entries()) {
    const res = await h(new Request('https://x.test/', { method: 'POST', body: files[i].bytes, headers: {
      Authorization: `Bearer ${admin}`, 'X-Action': 'asset_chunk', 'X-Upload-Url': r.url, 'X-Chunk-Start': '0', 'X-Total-Size': String(files[i].size) } }));
    assert.equal(res.status, 200);
  }

  const list = [{ name: files[0].name, label: '현장 사진.png', size: png.length }, { name: files[1].name, label: '안내문.pdf', size: pdf.length }];
  assert.equal((await call(h, admin, { action: 'notice_save', title: '첨부', files: [{ name: 'x.png', label: 'x', size: 1 }] })).status, 400);
  assert.equal((await call(h, admin, { action: 'notice_save', title: '첨부', files: Array(11).fill(list[0]) })).status, 400);
  const saved = (await (await call(h, admin, { action: 'notice_save', title: '첨부', body: '본문', files: list })).json()) as { id: number; files: unknown };
  assert.deepEqual(saved.files, list);
  await call(h, admin, { action: 'notice_save', id: saved.id, title: '고침' }); // files 안 보내면 그대로(옛 화면)
  const got = (await (await call(h, surveyor, { action: 'notices' })).json()) as { title: string; files: unknown }[];
  assert.deepEqual([got[0].title, got[0].files], ['고침', list]);

  const img = await call(h, surveyor, { action: 'notice_file_get', name: files[0].name });
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('Content-Type'), 'image/png');
  assert.match(img.headers.get('Content-Disposition') ?? '', /^inline; filename\*=UTF-8''nmj3k2a1x_/);
  assert.deepEqual(new Uint8Array(await img.arrayBuffer()), png);
  const doc = await call(h, surveyor, { action: 'notice_file_get', name: files[1].name });
  assert.equal(doc.headers.get('Content-Type'), 'application/pdf');
  assert.match(doc.headers.get('Content-Disposition') ?? '', /^attachment;/);
  // 12-21 큰 첨부는 조각으로(Edge 실행 시간) — {offset, length, size}, size가 다르면 409 changed
  const part = await call(h, surveyor, { action: 'notice_file_get', name: files[1].name, offset: 1, length: 3, size: pdf.length });
  assert.equal(part.status, 200);
  assert.equal(part.headers.get('Content-Length'), '3');
  assert.deepEqual(new Uint8Array(await part.arrayBuffer()), pdf.slice(1, 4));
  assert.equal((await call(h, surveyor, { action: 'notice_file_get', name: files[1].name, offset: 0, length: 3, size: 99 })).status, 409);
  assert.equal((await call(h, surveyor, { action: 'notice_file_get', name: 'nmj3k2a1z_없음.png' })).status, 404);
  assert.equal((await call(h, surveyor, { action: 'notice_file_get', name: '../설치/KSA_Uploader.exe' })).status, 400);
});
