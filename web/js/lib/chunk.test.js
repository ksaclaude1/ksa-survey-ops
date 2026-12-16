import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitByBytes, jsonBytes, MAX_CALL_BYTES, nextChunkSize } from './chunk.js';

// 예전 서버 상한(256 KB) — 여러 행 묶음은 지금도 200 KB(MAX_CALL_BYTES) 안으로 나눈다. 12-14 서버는 4 MiB.
const SERVER_CAP = 262_144;

// 꼭짓점 n개짜리 바운더리 행 하나(실제 boundaries_upsert 행 모양).
function row(bid, n) {
  const ring = Array.from({ length: n }, (_, i) => [39.1 + i * 1e-6, 21.5 + i * 1e-6]);
  return { bid, polygon: [ring], link_count: 3, length_m: 1234.5 };
}

const body = (rows) => ({ city_id: Number.MAX_SAFE_INTEGER, rows });

test('split_over_256kb_total_into_several_calls_under_budget', () => {
  const rows = Array.from({ length: 94 }, (_, i) => row(`B${i}`, 400)); // 실제 제다처럼 행은 작고 합은 큼
  assert.ok(jsonBytes(body(rows)) > SERVER_CAP); // 전제: 한 번에 보내면 413
  const { parts, tooBig } = splitByBytes(rows, body, { maxItems: 200 });
  assert.ok(parts.length > 1);
  assert.deepEqual(tooBig, []);
  for (const p of parts) assert.ok(jsonBytes(body(p)) < MAX_CALL_BYTES);
  assert.deepEqual(parts.flat(), rows); // 순서 그대로, 빠짐·중복 없음
});

test('split_respects_max_items', () => {
  const rows = Array.from({ length: 450 }, (_, i) => ({ bid: `B${i}` }));
  const { parts } = splitByBytes(rows, body, { maxItems: 200 });
  assert.deepEqual(parts.map((p) => p.length), [200, 200, 50]);
});

test('split_counts_utf8_bytes_not_chars', () => {
  // 한글 1자 = 3바이트. 글자 수로 세면 한 번에 다 들어가지만 바이트로는 넘는다.
  const rows = Array.from({ length: 4 }, () => ({ note: '가'.repeat(30_000) }));
  const { parts } = splitByBytes(rows, body, { maxItems: 200 });
  assert.ok(JSON.stringify(body(rows)).length < MAX_CALL_BYTES);
  assert.ok(parts.length > 1);
  for (const p of parts) assert.ok(jsonBytes(body(p)) < MAX_CALL_BYTES);
});

test('single_row_over_budget_is_reported_and_rest_continues', () => {
  const big = row('BIG', 12_000); // 한 행만으로 200 KB 넘음
  const rows = [row('A', 10), big, row('C', 10)];
  const { parts, tooBig } = splitByBytes(rows, body, { maxItems: 200 });
  assert.deepEqual(tooBig, [big]);
  assert.deepEqual(parts.flat().map((r) => r.bid), ['A', 'C']);
});

test('12-14_big_row_goes_alone_unchanged_when_max_item_bytes', () => {
  const big = row('M-BIG', 12_000);
  const rows = [row('A', 10), big, row('C', 10)];
  const { parts, tooBig } = splitByBytes(rows, body, { maxItems: 200, maxItemBytes: 4_000_000 });
  assert.deepEqual(tooBig, []);
  assert.ok(parts.some((p) => p.length === 1 && p[0] === big)); // 도형 손대지 않은 원본 그대로
  assert.deepEqual(parts.flat().map((r) => r.bid).sort(), ['A', 'C', 'M-BIG']);
  assert.ok(jsonBytes(body([big])) < 4 * 1024 * 1024); // 서버 4 MiB 안
});

test('split_empty', () => {
  assert.deepEqual(splitByBytes([], body, { maxItems: 200 }), { parts: [], tooBig: [] });
});

test('next_chunk_size_targets_20s', () => {
  const K = 262_144;
  const MAX = 4 * 1024 * 1024;
  // 26 KB/s(운영 실측): 512 KiB가 20초 → 다음도 512 KiB. 더 느려 512 KiB가 30초면 → 256 KiB
  assert.equal(nextChunkSize(524_288, 20_000, K, MAX), 2 * K);
  assert.equal(nextChunkSize(524_288, 30_000, K, MAX), K);
  // 100 KB/s → 2 MB/20초 → 1.75 MiB(7×256 KiB)로 내림
  assert.equal(nextChunkSize(1_000_000, 10_000, K, MAX), 7 * K);
  // 빠르면 상한, 아주 느리면 하한
  assert.equal(nextChunkSize(MAX, 1_000, K, MAX), MAX);
  assert.equal(nextChunkSize(K, 600_000, K, MAX), K);
  // 측정이 이상하면(0ms·음수) 상한으로 튀지 않고 하한
  assert.equal(nextChunkSize(K, 0, K, MAX), K);
  // 늘 256 KiB 배수
  for (const ms of [1234, 5678, 9999, 33333]) assert.equal(nextChunkSize(3_000_000, ms, K, MAX) % K, 0);
  // 목표 시간을 바꿀 수 있다
  assert.equal(nextChunkSize(1_000_000, 10_000, K, MAX, 5_000), K); // 500 KB → 256 KiB
  assert.equal(nextChunkSize(1_000_000, 10_000, K, MAX, 40_000), 15 * K); // 4 MB → 15×256 KiB
});
