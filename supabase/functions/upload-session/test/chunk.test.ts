// asset_chunk 액션(Task 26): 브라우저 → 함수 → Drive 재개형 업로드 조각 중계. 브라우저가 Drive 주소로 직접 PUT하면
// CORS로 막혀서(운영 실증상) 함수가 대신 PUT한다. 308(다음 오프셋)·200(끝, md5)·상태 질의(-1)·만료(409 stale)·
// SSRF 가드·관리자만·4 MiB 상한.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const quiet = () => {};
const NOW = new Date('2026-11-04T00:00:00Z');
const KIB256 = 262_144;
type Handler = (req: Request) => Promise<Response>;

async function setup(t: TestContext): Promise<{ handler: Handler; adminToken: string; surveyorToken: string; drive: FakeDrive; e: Env; logs: unknown[][] }> {
  resetTokenCache();
  const drive = new FakeDrive();
  const pg = await makePg(drive.fetch);
  t.after(() => pg.close());
  const eAdmin = await pinEntry('1111');
  const eSurveyor = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin, 조사자: eSurveyor }), APP_ORIGINS: 'https://app.test' };
  const logs: unknown[][] = [];
  const handler = makeHandler(e, pg.fetch, () => NOW, (...a: unknown[]) => logs.push(a));
  const adminToken = await tokenFor(e, '배준호', eAdmin);
  await json(handler, adminToken, { action: 'me' }); // users 표 채우기
  const surveyorToken = await tokenFor(e, '조사자', eSurveyor);
  return { handler, adminToken, surveyorToken, drive, e, logs };
}

function json(handler: Handler, token: string, body: unknown): Promise<Response> {
  return handler(new Request('https://x.test/', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }));
}

function chunk(handler: Handler, token: string | null, h: { url: string; start: number; total: number }, bytes: Uint8Array<ArrayBuffer>, extra: Record<string, string> = {}): Promise<Response> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
    'X-Action': 'asset_chunk',
    'X-Upload-Url': h.url,
    'X-Chunk-Start': String(h.start),
    'X-Total-Size': String(h.total),
    ...extra,
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return handler(new Request('https://x.test/', { method: 'POST', headers, body: bytes }));
}

function bytesOf(n: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + 7) & 0xff;
  return b;
}

const md5 = (b: Uint8Array) => createHash('md5').update(b).digest('hex');

// 도시 하나 + 그 도시 바운더리 b.shp의 업로드 주소.
async function session(handler: Handler, token: string, data: Uint8Array): Promise<{ url: string; cityId: number }> {
  const { id: cityId } = (await (await json(handler, token, { action: 'city_create', name: '조각시' })).json()) as { id: number };
  const res = await json(handler, token, {
    action: 'asset_sessions',
    city_id: cityId,
    files: [{ kind: 'boundary', name: 'b.shp', size: data.length, md5: md5(data) }],
  });
  const { results } = (await res.json()) as { results: { url: string }[] };
  return { url: results[0].url, cityId };
}

test('chunk_forward_308_then_200: 첫 조각은 다음 오프셋, 마지막 조각은 done+md5, 그 뒤 asset_sessions는 skip', async (t) => {
  const { handler, adminToken, drive, logs } = await setup(t);
  const data = bytesOf(KIB256 + 10);
  const { url, cityId } = await session(handler, adminToken, data);

  drive.calls.length = 0;
  const r1 = await chunk(handler, adminToken, { url, start: 0, total: data.length }, data.subarray(0, KIB256));
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { next: KIB256 });
  const put = drive.calls.find((c) => c.method === 'PUT');
  assert.equal(put?.headers.get('Content-Range'), `bytes 0-${KIB256 - 1}/${data.length}`);

  const r2 = await chunk(handler, adminToken, { url, start: KIB256, total: data.length }, data.subarray(KIB256));
  assert.equal(r2.status, 200);
  assert.deepEqual(await r2.json(), { done: true, md5: md5(data) });

  const verify = await json(handler, adminToken, {
    action: 'asset_sessions',
    city_id: cityId,
    files: [{ kind: 'boundary', name: 'b.shp', size: data.length, md5: md5(data) }],
  });
  assert.deepEqual(await verify.json(), { results: [{ name: 'b.shp', skip: true }] });
  // 업로드 주소·바이트는 로그에 남지 않는다
  assert.ok(!JSON.stringify(logs).includes('upload_id'));
  assert.ok(logs.some((l) => l[0] === 'req' && l[2] === 'asset_chunk' && l[4] === 200));
});

test('chunk_status_query_resume: X-Chunk-Start -1은 받은 데까지의 오프셋(처음 0, 끝나면 done)', async (t) => {
  const { handler, adminToken, drive } = await setup(t);
  const data = bytesOf(KIB256 * 2 + 5);
  const { url } = await session(handler, adminToken, data);
  const status = async () => (await chunk(handler, adminToken, { url, start: -1, total: data.length }, new Uint8Array())).json();

  assert.deepEqual(await status(), { next: 0 });
  await chunk(handler, adminToken, { url, start: 0, total: data.length }, data.subarray(0, KIB256));
  drive.calls.length = 0;
  assert.deepEqual(await status(), { next: KIB256 });
  assert.equal(drive.calls.find((c) => c.method === 'PUT')?.headers.get('Content-Range'), `bytes */${data.length}`);

  // 응답이 사라진 조각을 다시 보내도(겹침) Drive가 받은 데부터 이어진다
  const again = await chunk(handler, adminToken, { url, start: KIB256, total: data.length }, data.subarray(KIB256, KIB256 * 2));
  assert.deepEqual(await again.json(), { next: KIB256 * 2 });
  const last = await chunk(handler, adminToken, { url, start: KIB256 * 2, total: data.length }, data.subarray(KIB256 * 2));
  assert.deepEqual(await last.json(), { done: true, md5: md5(data) });
  assert.deepEqual(await status(), { done: true, md5: md5(data) });
});

test('chunk_put_options: redirect manual(Location을 토큰 실은 채 안 따라감), 상태 질의도 빈 본문(Content-Length 0)', async (t) => {
  resetTokenCache();
  const drive = new FakeDrive();
  const seen: RequestInit[] = [];
  const pg = await makePg((url, init) => {
    if (init?.method === 'PUT') seen.push(init);
    return drive.fetch(url, init);
  });
  t.after(() => pg.close());
  const eAdmin = await pinEntry('1111');
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin }) };
  const handler = makeHandler(e, pg.fetch, () => NOW, quiet);
  const token = await tokenFor(e, '배준호', eAdmin);
  await json(handler, token, { action: 'me' });
  const data = bytesOf(10);
  const { url } = await session(handler, token, data);

  assert.deepEqual(await (await chunk(handler, token, { url, start: -1, total: 10 }, new Uint8Array())).json(), { next: 0 });
  await chunk(handler, token, { url, start: 0, total: 10 }, data);
  assert.equal(seen.length, 2);
  for (const init of seen) assert.equal(init.redirect, 'manual');
  assert.ok(seen[0].body instanceof Uint8Array && seen[0].body.length === 0);
});

test('chunk_bad_upload_url_400: Google 업로드 주소가 아니면 400, Drive로 아무것도 안 보낸다', async (t) => {
  const { handler, adminToken, drive } = await setup(t);
  const data = bytesOf(10);
  await session(handler, adminToken, data);
  drive.calls.length = 0;
  for (const url of [
    'https://evil.test/upload/drive/v3/files/x?upload_id=1',
    'https://www.googleapis.com/upload/drive/v3/files/x?uploadType=resumable',
    'https://www.googleapis.com/drive/v3/files/x?upload_id=1',
    'http://www.googleapis.com/upload/drive/v3/files/x?upload_id=1',
    'https://www.googleapis.com.evil.test/upload/drive/v3/files/x?upload_id=1',
    'not a url',
  ]) {
    const res = await chunk(handler, adminToken, { url, start: 0, total: 10 }, data);
    assert.equal(res.status, 400, url);
    assert.deepEqual(await res.json(), { error: 'bad_request' });
  }
  assert.equal(drive.calls.filter((c) => c.method === 'PUT').length, 0);
});

test('chunk_bad_headers_400: 오프셋·크기·조각 길이가 맞지 않으면 400', async (t) => {
  const { handler, adminToken, drive } = await setup(t);
  const data = bytesOf(KIB256 + 10);
  const { url } = await session(handler, adminToken, data);
  drive.calls.length = 0;
  const cases: [Record<string, string>, Uint8Array<ArrayBuffer>][] = [
    [{ 'X-Chunk-Start': 'abc' }, data.subarray(0, 10)],
    [{ 'X-Chunk-Start': '-2' }, new Uint8Array()],
    [{ 'X-Total-Size': '0' }, new Uint8Array()],
    [{ 'X-Total-Size': String(209_715_201) }, data.subarray(0, 10)], // 파일 상한(200 MB) 넘음
    [{ 'X-Chunk-Start': '0' }, data.subarray(0, 100)], // 마지막이 아닌데 256 KiB 배수가 아님
    [{ 'X-Chunk-Start': String(KIB256) }, data.subarray(0, 100)], // 끝을 넘음
    [{ 'X-Chunk-Start': '0' }, new Uint8Array()], // 빈 조각
    [{ 'X-Chunk-Start': '-1' }, data.subarray(0, 10)], // 상태 질의에 본문
  ];
  for (const [extra, body] of cases) {
    const res = await chunk(handler, adminToken, { url, start: 0, total: data.length }, body, extra);
    assert.equal(res.status, 400, JSON.stringify(extra));
  }
  assert.equal(drive.calls.filter((c) => c.method === 'PUT').length, 0);
});

test('chunk_non_admin_403_anon_401', async (t) => {
  const { handler, adminToken, surveyorToken, drive } = await setup(t);
  const data = bytesOf(10);
  const { url } = await session(handler, adminToken, data);
  drive.calls.length = 0;

  const surveyor = await chunk(handler, surveyorToken, { url, start: 0, total: 10 }, data);
  assert.equal(surveyor.status, 403);
  assert.deepEqual(await surveyor.json(), { error: 'forbidden' });
  const anon = await chunk(handler, null, { url, start: 0, total: 10 }, data);
  assert.equal(anon.status, 401);
  assert.equal(drive.calls.filter((c) => c.method === 'PUT').length, 0);
});

test('chunk_oversize_413: 4 MiB 넘는 조각은 413 (Content-Length 거짓/없음도 스트림에서)', async (t) => {
  const { handler, adminToken, drive } = await setup(t);
  const data = bytesOf(10);
  const { url } = await session(handler, adminToken, data);
  drive.calls.length = 0;
  const big = new Uint8Array(4 * 1024 * 1024 + 1);

  const res = await chunk(handler, adminToken, { url, start: 0, total: 209_715_200 }, big);
  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: 'too_large' });
  const declared = await chunk(handler, adminToken, { url, start: 0, total: 10 }, data, { 'Content-Length': String(big.length) });
  assert.equal(declared.status, 413);
  assert.equal(drive.calls.filter((c) => c.method === 'PUT').length, 0);
});

test('chunk_exactly_4mib_ok: 4 MiB(16×256 KiB) 조각은 받는다', async (t) => {
  const { handler, adminToken } = await setup(t);
  const data = bytesOf(4 * 1024 * 1024 + 3);
  const { url } = await session(handler, adminToken, data);
  const res = await chunk(handler, adminToken, { url, start: 0, total: data.length }, data.subarray(0, 4 * 1024 * 1024));
  assert.deepEqual(await res.json(), { next: 4 * 1024 * 1024 });
});

test('chunk_expired_session_409_stale: Drive가 404(세션 만료)면 409 stale', async (t) => {
  const { handler, adminToken, drive } = await setup(t);
  const data = bytesOf(10);
  const { url } = await session(handler, adminToken, data);
  drive.expireUploads();

  const res = await chunk(handler, adminToken, { url, start: 0, total: 10 }, data);
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'stale' });
  const status = await chunk(handler, adminToken, { url, start: -1, total: 10 }, new Uint8Array());
  assert.equal(status.status, 409);
});

test('chunk_preflight_allows_x_headers: OPTIONS가 X-Action 등 조각 헤더를 허용한다', async (t) => {
  const { handler } = await setup(t);
  const res = await handler(new Request('https://x.test/', { method: 'OPTIONS', headers: { Origin: 'https://app.test' } }));
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://app.test');
  assert.equal(res.headers.get('Access-Control-Allow-Headers'), 'Authorization, Content-Type, X-Action, X-Upload-Url, X-Chunk-Start, X-Total-Size');
});
