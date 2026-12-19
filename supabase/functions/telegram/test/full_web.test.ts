// 12-19 비서 전체 권한 web_action: 웹 관리자 동작을 허용 목록으로만, 배준호 이름으로 부른다(되돌리기 없음). 가짜 ctx(DB 호출만 기록).
import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTION_TABLE } from '../../upload-session/handler.ts';
import type { AppCtx } from '../../upload-session/actions/app.ts';
import { HttpError } from '../../upload-session/errors.ts';
import type { BotUser } from '../handler.ts';
import type { Change } from '../full/confirm.ts';
import { WEB_ALLOW, WEB_DENY, webKind } from '../full/web_action.ts';
import { errText } from '../tools.ts';

const admin = { name: '배준호' } as BotUser;
type Call = { fn: string; args: Record<string, unknown> };
function rig(fail?: HttpError) {
  const calls: Call[] = [];
  const names: string[] = [];
  const ctxFor = (name: string) => {
    names.push(name);
    return { name, db: { rpc: async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      if (fn === 'app_users') return { users: [{ name: '배준호', is_admin: true }, { name: '김조사', is_admin: false }, { name: '이조사', is_admin: false }] }; // 숨은 계정(admin)은 목록에 없다
      if (fail) throw fail;
      return { ok: true };
    } } } as unknown as AppCtx;
  };
  return { calls, names, ops: webKind(ctxFor) };
}
const asChange = (detail: Record<string, unknown>): Change => ({ id: 1, kind: 'web', who: '배준호', tg: '1', chat: 1, detail, preview: {} });
const isErr = (code: string) => (e: unknown) => e instanceof HttpError && e.code === code && /[가-힣]/.test(e.detail ?? '');

test('ACTION_TABLE의 모든 동작이 ALLOW나 DENY 중 정확히 한쪽에 있다', () => {
  const allow = new Set(WEB_ALLOW), deny = new Set(WEB_DENY);
  assert.equal(allow.size, WEB_ALLOW.length, 'ALLOW 중복');
  assert.equal(deny.size, WEB_DENY.length, 'DENY 중복');
  const keys = Object.keys(ACTION_TABLE);
  assert.deepEqual(keys.filter((k) => allow.has(k) === deny.has(k)), [], '분류 안 됐거나 양쪽에 있는 동작');
  assert.deepEqual([...allow, ...deny].filter((k) => !keys.includes(k)), [], '표에 없는 이름');
});

test('DENY 동작·없는 동작은 미리보기에서 거절', async () => {
  const { ops } = rig();
  await assert.rejects(ops.preview(admin, { action: 'user_set_pin', body: {} }), isErr('bad_request'));
  await assert.rejects(ops.preview(admin, { action: 'api_key_create', body: {} }), isErr('bad_request'));
  await assert.rejects(ops.preview(admin, { action: '없는동작', body: {} }), isErr('bad_request'));
  await assert.rejects(ops.preview(admin, { action: 'notice_delete', body: 'x' }), isErr('bad_request'));
  await assert.rejects(ops.preview(admin, { body: {} }), isErr('bad_request'));
});

test('미리보기: 동작 이름·body·「되돌리기 없음」, 긴 body는 1500자 안', async () => {
  const { ops, calls } = rig();
  const p = await ops.preview(admin, { action: 'notice_save', body: { title: '가'.repeat(5000) } });
  assert.equal(p.kind, 'web');
  assert.equal(p.undoable, false);
  assert.match(p.text, /^웹 동작 notice_save/);
  assert.match(p.text, /되돌리기 없음/);
  assert.ok(p.text.length < 1700);
  assert.deepEqual(p.detail.action, 'notice_save');
  assert.equal(calls.length, 0, '미리보기는 실행하지 않는다');
});

test('ALLOW 동작 실행은 배준호 이름으로 부른다', async () => {
  const { ops, calls, names } = rig();
  const out = await ops.execute(admin, asChange({ action: 'notice_delete', body: { id: 7 } }));
  assert.deepEqual(names, ['배준호']);
  assert.equal(calls[0].fn, 'app_notice_delete');
  assert.equal(calls[0].args.p_actor, '배준호');
  assert.match(out, /notice_delete/);
});

test('실행 때도 허용 목록을 다시 본다', async () => {
  const { ops, calls } = rig();
  await assert.rejects(ops.execute(admin, asChange({ action: 'user_set_pin', body: {} })), isErr('bad_request'));
  assert.equal(calls.length, 0);
});

test('403은 실제 이유 그대로(소유자만으로 바꾸지 않는다)', async () => {
  const { ops } = rig(new HttpError(403, 'forbidden'));
  await assert.rejects(ops.execute(admin, asChange({ action: 'notice_delete', body: { id: 7 } })),
    (e: unknown) => e instanceof HttpError && e.code === 'forbidden' && errText(e) === '권한이 없습니다(관리자만)');
});

test('비밀값은 거절 — 아무것도 저장·실행되지 않는다', async () => {
  const { ops, calls } = rig();
  const why = (e: unknown) => e instanceof HttpError && e.code === 'bad_request' && /비밀값/.test(e.detail ?? '');
  await assert.rejects(ops.preview(admin, { action: 'settings_set', body: { key: 'maps_api_key', value: 'AIzaSECRET' } }), why);
  await assert.rejects(ops.preview(admin, { action: 'user_save', body: { name: '김조사', pin: '1234', admin: false } }), why);
  await assert.rejects(ops.execute(admin, asChange({ action: 'settings_set', body: { key: 'maps_api_key', value: 'x' } })), why);
  assert.equal(calls.filter((c) => c.fn !== 'app_users').length, 0);
  const ok = await ops.preview(admin, { action: 'notice_save', body: { title: 't', pinned: true } }); // pinned는 비밀 칸이 아님
  assert.match(ok.text, /"pinned":true/);
  await ops.preview(admin, { action: 'settings_set', body: { key: 'deadline', value: '09:00' } });
});

test('관리자 권한 주기·관리자 계정 고치기는 거절, 일반 조사자는 허용', async () => {
  const { ops, calls } = rig();
  const why = (e: unknown) => e instanceof HttpError && e.code === 'bad_request' && /관리자 계정/.test(e.detail ?? '');
  await assert.rejects(ops.preview(admin, { action: 'user_save', body: { name: '김조사', admin: true } }), why); // 권한 주기
  await assert.rejects(ops.preview(admin, { action: 'user_save', body: { name: '배준호', admin: false, active: true } }), why); // 관리자 고치기
  await assert.rejects(ops.preview(admin, { action: 'user_rename', body: { name: '배준호', new_name: '다른이름' } }), why);
  await assert.rejects(ops.preview(admin, { action: 'user_delete', body: { name: 'admin', confirm_name: 'admin' } }), why); // 숨은 계정 = 목록에 없음
  await assert.rejects(ops.preview(admin, { action: 'user_save', body: { name: '모르는사람', admin: false } }), why); // 새 사람은 create:true만
  await assert.rejects(ops.execute(admin, asChange({ action: 'user_rename', body: { name: '배준호', new_name: 'x' } })), why);
  assert.equal(calls.filter((c) => c.fn !== 'app_users').length, 0);
  await ops.preview(admin, { action: 'user_rename', body: { name: '김조사', new_name: '김조사2' } });
  await ops.preview(admin, { action: 'user_save', body: { name: '이조사', admin: false, is_surveyor: true, active: true } });
  await ops.preview(admin, { action: 'user_save', body: { name: '새사람', admin: false, create: true } });
});
