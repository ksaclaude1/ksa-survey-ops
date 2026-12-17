// 12-17 사용자 「'/' 명령어 전부 '/도움말'에 자세하게 적어줘」 — 명령을 새로 넣고 도움말을 빼먹으면 여기서 걸린다
import test from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN, HELP, MENU } from '../handler.ts';

test('12-17 /도움말에 모든 / 명령이 있다', () => {
  for (const c of [...BUILTIN, 'logout', '로그아웃']) assert.ok(new RegExp(`/${c}(?![\\w가-힣])`).test(HELP), `/${c} 가 도움말에 없음`);
});

test('12-17 / 메뉴: 텔레그램 규칙(영어 소문자·숫자·_ 1~32자, 설명 3~256자)이고 실제로 되는 명령', () => {
  for (const m of MENU) {
    assert.match(m.command, /^[a-z0-9_]{1,32}$/);
    assert.ok(m.description.length >= 3 && m.description.length <= 256);
    assert.ok(BUILTIN.has(m.command) || m.command === 'logout', m.command);
  }
});
