// 6차 A: 로그인 화면 모드(이름+PIN ↔ admin PIN만)의 순수 함수만 — DOM은 e2e(admin_login_pin_only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loginView, loginBody } from './session.js';

test('admin_login_view_toggles', () => {
  assert.deepEqual(loginView(false), { showName: true, pinLabel: 'PIN (숫자 1~6자리)', toggle: 'admin 로그인' });
  assert.deepEqual(loginView(true), { showName: false, pinLabel: 'admin PIN (숫자 1~6자리)', toggle: '이름으로 로그인' });
});

test('login_body_by_mode', () => {
  assert.deepEqual(loginBody(true, undefined, '1234'), { name: 'admin', pin: '1234' }); // 이름 칸 없이 admin 고정
  assert.deepEqual(loginBody(true, '김봉근', '1234'), { name: 'admin', pin: '1234' });
  assert.deepEqual(loginBody(false, '김봉근', '1234'), { name: '김봉근', pin: '1234' });
  assert.deepEqual(loginBody(false, '', '1234'), { error: '이름을 골라 주세요.' });
  assert.deepEqual(loginBody(true, undefined, '12a'), { error: 'PIN 숫자 1~6자리를 넣어 주세요.' });
  assert.deepEqual(loginBody(false, '김봉근', '1234567'), { error: 'PIN 숫자 1~6자리를 넣어 주세요.' });
});
