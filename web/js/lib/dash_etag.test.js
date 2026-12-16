import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEtagLoader, ETAG_MAX_MS } from './dash_etag.js';

// 가짜 서버: 내용 문자열이 지문 — 같으면 unchanged
function fakeServer() {
  const s = { content: { v: 1 }, sent: [] };
  s.send = async (etag) => {
    s.sent.push(etag);
    const tag = JSON.stringify(s.content);
    return etag === tag ? { unchanged: true, etag: tag } : { ...structuredClone(s.content), etag: tag };
  };
  return s;
}

test('dash_etag: 같으면 받아 둔 복사본, 바뀌면 새 내용, 화면이 고친 값은 보관본에 안 샌다', async () => {
  const s = fakeServer();
  const load = makeEtagLoader(() => 0);
  const a = await load('k', s.send);
  assert.equal(a.v, 1);
  a.v = 99; // 화면 쪽이 응답을 고쳐도(폴리곤 붙이기 등)
  const b = await load('k', s.send);
  assert.equal(b.v, 1);
  assert.deepEqual(s.sent, ['', JSON.stringify({ v: 1 })]);
  s.content = { v: 2 };
  assert.equal((await load('k', s.send)).v, 2);
});

test('dash_etag: force·한 시간 지남·다른 key는 지문 없이, 모르는 unchanged는 다시 받는다', async () => {
  const s = fakeServer();
  let t = 0;
  const load = makeEtagLoader(() => t);
  await load('k', s.send);
  await load('k', s.send, true);
  await load('other', s.send);
  t = ETAG_MAX_MS;
  await load('k', s.send);
  assert.deepEqual(s.sent, ['', '', '', '']);

  const stray = makeEtagLoader(() => 0);
  let n = 0;
  const res = await stray('k', async (etag) => (n++ === 0 ? { unchanged: true, etag: 'x' } : { v: 3, etag: `e${etag}` }));
  assert.equal(res.v, 3);
});
