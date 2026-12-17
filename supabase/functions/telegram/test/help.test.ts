// 12-17 사용자 「'/' 명령어 전부 '/도움말'에 자세하게 적어줘」 — 명령을 새로 넣고 도움말을 빼먹으면 여기서 걸린다
import test from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN, HELP } from '../handler.ts';

test('12-17 /도움말에 모든 / 명령이 있다', () => {
  for (const c of [...BUILTIN, 'logout', '로그아웃']) assert.ok(new RegExp(`/${c}(?![\\w가-힣])`).test(HELP), `/${c} 가 도움말에 없음`);
});
