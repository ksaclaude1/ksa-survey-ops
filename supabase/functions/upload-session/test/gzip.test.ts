// 105차 전송량: JSON 응답 gzip — 받는 쪽이 gzip을 원할 때만, 파일 스트림·이미 압축된 응답은 그대로.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipJson } from '../handler.ts';

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
const req = (enc?: string) => new Request('https://x/functions/v1/upload-session', { headers: enc ? { 'Accept-Encoding': enc } : {} });

test('gzip_json_compresses_and_round_trips', async () => {
  const body = { rows: Array.from({ length: 500 }, (_, i) => ({ bid: `ZD_${i}`, status: '진행중', done_m: i * 1.5 })) };
  const raw = JSON.stringify(body);
  const out = gzipJson(req('gzip, deflate, br'), json(body));
  assert.equal(out.headers.get('Content-Encoding'), 'gzip');
  assert.match(out.headers.get('Vary') ?? '', /Accept-Encoding/);
  const zipped = new Uint8Array(await out.arrayBuffer());
  assert.ok(zipped.byteLength < raw.length / 5, `${zipped.byteLength} vs ${raw.length}`);
  const back = await new Response(new Blob([zipped]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
  assert.deepEqual(JSON.parse(back), body);
});

test('gzip_json_skips_without_accept_encoding', async () => {
  // 업로더 exe(Python urllib)는 Accept-Encoding을 안 보낸다 → 예전 그대로 평문.
  const out = gzipJson(req(), json({ ok: true }));
  assert.equal(out.headers.get('Content-Encoding'), null);
  assert.deepEqual(await out.json(), { ok: true });
});

test('gzip_json_skips_streams_and_encoded', async () => {
  const file = new Response('bytes', { headers: { 'Content-Type': 'application/octet-stream' } });
  assert.equal(gzipJson(req('gzip'), file), file);
  const pre = new Response('x', { headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'br' } });
  assert.equal(gzipJson(req('gzip'), pre), pre);
  const empty = new Response(null, { status: 204, headers: { 'Content-Type': 'application/json' } });
  assert.equal(gzipJson(req('gzip'), empty), empty);
});
