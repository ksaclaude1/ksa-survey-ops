// app_users / app_user_save / app_user_set_pin / app_settings_set (실제 PGlite). 권한은 SQL에서 관리자만 —
// 여기선 명단 노출 모양(pin_entry 숨김), 마지막 활성 관리자·자기 자신 보호, 새 사용자가 만든 PIN으로 로그인,
// PIN 재발급이 기존 토큰을 끝내는지, 이름·마감 시각 모양 검사(TS 400)를 확인한다.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { makeHandler } from '../handler.ts';
import { tokenFor, type Env } from '../auth.ts';
import { resetTokenCache } from '../google_token.ts';
import { FakeDrive } from './fake_drive.ts';
import { makePg, type Pg } from './pg.ts';
import { env, pinEntry } from './helpers.ts';

const quiet = () => {};
const NOW = new Date('2026-11-03T00:00:00Z');

async function setup(t: TestContext, e: Env, now: Date): Promise<{ pg: Pg; handler: (req: Request) => Promise<Response> }> {
  resetTokenCache();
  const pg = await makePg(new FakeDrive().fetch);
  t.after(() => pg.close());
  return { pg, handler: makeHandler(e, pg.fetch, () => now, quiet) };
}

// 관리자 배준호 + 조사자(조사자). users 표는 첫 인증 요청에서 SURVEYOR_PINS로부터 채워진다.
async function fullSetup(
  t: TestContext,
  now: Date,
): Promise<{ pg: Pg; handler: (req: Request) => Promise<Response>; adminToken: string; surveyorToken: string }> {
  const eAdmin = await pinEntry('1111');
  const eSurveyor = await pinEntry('2222', 'cd'.repeat(16));
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin, 조사자: eSurveyor }) };
  const { pg, handler } = await setup(t, e, now);
  const adminToken = await tokenFor(e, '배준호', eAdmin);
  const surveyorToken = await tokenFor(e, '조사자', eSurveyor);
  await handler(request({ action: 'me' }, { Authorization: `Bearer ${adminToken}` })); // users 표 채우기
  return { pg, handler, adminToken, surveyorToken };
}

function request(body: unknown, headers: Record<string, string> = {}, method = 'POST'): Request {
  return new Request('https://x.test/', { method, headers, body: method === 'OPTIONS' ? undefined : JSON.stringify(body) });
}

function call(handler: (req: Request) => Promise<Response>, token: string, body: unknown): Promise<Response> {
  return handler(request(body, { Authorization: `Bearer ${token}` }));
}

test('users_hides_pin_entry: app_users는 pin_entry 없이 명단을 돌려준다', async (t) => {
  const { handler, adminToken } = await fullSetup(t, NOW);

  const res = await call(handler, adminToken, { action: 'users' });

  assert.equal(res.status, 200);
  const body = (await res.json()) as { users: Record<string, unknown>[] };
  assert.deepEqual(body.users, [
    { name: '배준호', is_admin: true, is_surveyor: true, active: true, is_field: false, is_viewer: false },
    { name: '조사자', is_admin: false, is_surveyor: true, active: true, is_field: false, is_viewer: false },
  ]);
  for (const u of body.users) assert.equal('pin_entry' in u, false);
});

// Cloudflare WAF가 supabase.co 앞에서 요청 바디의 "is_admin":false를 403으로 막는다(함수에 닿기도 전에,
// CORS 헤더도 없이) — 그래서 요청 필드명은 'admin'이어야 한다. 응답/SQL의 is_admin은 안 바뀐다(WAF는 요청만 본다).
// 하위호환은 의도적으로 없다 — is_admin만 보내면(admin 없이) boolArg가 400을 돌린다.
test('admin_field_name: user_save는 요청 필드 `admin`만 받는다 — `is_admin`만 보내면 400', async (t) => {
  const { handler, adminToken } = await fullSetup(t, NOW);

  const save = await call(handler, adminToken, {
    action: 'user_save',
    name: '새조사자',
    admin: false,
    is_surveyor: true,
    active: true,
    pin: '4567',
  });
  assert.equal(save.status, 200);
  assert.deepEqual(await save.json(), { name: '새조사자', is_admin: false, is_surveyor: true, active: true, is_field: false, is_viewer: false });

  const rejected = await call(handler, adminToken, {
    action: 'user_save',
    name: '또다른',
    is_admin: false, // admin이 없으므로 boolArg(undefined) → 400
    is_surveyor: true,
    active: true,
    pin: '9999',
  });
  assert.equal(rejected.status, 400);
  assert.deepEqual(await rejected.json(), { error: 'bad_request' });
});

test('surveyor_cannot_manage: 조사자는 사용자 관리·설정 액션을 쓸 수 없다 (403)', async (t) => {
  const { handler, surveyorToken } = await fullSetup(t, NOW);

  const bodies = [
    { action: 'users' },
    { action: 'user_save', name: '새사람', admin: false, is_surveyor: true, active: true, pin: '1234' },
    { action: 'user_set_pin', name: '배준호', pin: '5678' }, // 남의 PIN(자기 PIN은 self_pin 테스트)
    { action: 'settings_set', key: 'deadline', value: '18:00' },
  ];
  for (const body of bodies) {
    const res = await call(handler, surveyorToken, body);
    assert.equal(res.status, 403, JSON.stringify(body));
    assert.deepEqual(await res.json(), { error: 'forbidden' });
  }
});

test('new_user_then_login: user_save로 만든 사용자가 그 PIN으로 로그인(200)', async (t) => {
  const { handler, adminToken } = await fullSetup(t, NOW);

  const save = await call(handler, adminToken, {
    action: 'user_save',
    name: '새조사자',
    admin: false,
    is_surveyor: true,
    active: true,
    pin: '9876',
  });
  assert.equal(save.status, 200);
  assert.deepEqual(await save.json(), { name: '새조사자', is_admin: false, is_surveyor: true, active: true, is_field: false, is_viewer: false });

  const login = await handler(request({ action: 'login', name: '새조사자', pin: '9876' }));
  assert.equal(login.status, 200);
  assert.equal(typeof ((await login.json()) as { token?: unknown }).token, 'string');
});

test('short_and_long_pins_accepted: 1자리·6자리 PIN도 저장·로그인된다', async (t) => {
  const { handler, adminToken } = await fullSetup(t, NOW);

  for (const [name, pin] of [['한자리', '7'], ['여섯자리', '123456']] as const) {
    const save = await call(handler, adminToken, { action: 'user_save', name, admin: false, is_surveyor: true, active: true, pin });
    assert.equal(save.status, 200, pin);

    const login = await handler(request({ action: 'login', name, pin }));
    assert.equal(login.status, 200, pin);
  }
});

test('new_user_without_pin_rejected: 새 사용자인데 PIN이 없으면 400', async (t) => {
  const { handler, adminToken } = await fullSetup(t, NOW);

  const res = await call(handler, adminToken, {
    action: 'user_save',
    name: '새조사자',
    admin: false,
    is_surveyor: true,
    active: true,
  });

  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'bad_request' });
});

test('set_pin_revokes_old_token: PIN을 재발급하면 옛 토큰은 401, 새 PIN으로 로그인은 200', async (t) => {
  const { handler, adminToken, surveyorToken } = await fullSetup(t, NOW);

  const setPin = await call(handler, adminToken, { action: 'user_set_pin', name: '조사자', pin: '4321' });
  assert.equal(setPin.status, 200);

  const stale = await handler(request({ action: 'whoami' }, { Authorization: `Bearer ${surveyorToken}` }));
  assert.equal(stale.status, 401);

  const login = await handler(request({ action: 'login', name: '조사자', pin: '4321' }));
  assert.equal(login.status, 200);
});

// 배준호는 소유자 — 소유자 행은 누구도(본인 포함) 관리자 해제·비활성화할 수 없다(403, 20261104000400_owner.sql).
test('owner_protected: 소유자 본인도 자기 관리자 해제·비활성화는 403', async (t) => {
  const { handler, adminToken } = await fullSetup(t, NOW);

  for (const [admin, active] of [[false, true], [true, false]]) {
    const res = await call(handler, adminToken, { action: 'user_save', name: '배준호', admin, is_surveyor: true, active });
    assert.equal(res.status, 403, `${admin} ${active}`);
    assert.deepEqual(await res.json(), { error: 'forbidden' });
  }
  // 조사자 여부처럼 관리자·활성과 무관한 칸은 소유자 본인이 바꿀 수 있다.
  const ok = await call(handler, adminToken, { action: 'user_save', name: '배준호', admin: true, is_surveyor: false, active: true });
  assert.equal(ok.status, 200);
});

// 소유자가 아닌 관리자(관리2): 조사자만 추가·수정·PIN 재발급·비활성화. 관리자 만들기·관리자 행 수정·소유자 해제는 403.
async function secondAdmin(t: TestContext) {
  const s = await fullSetup(t, NOW);
  const add = await call(s.handler, s.adminToken, { action: 'user_save', name: '관리2', admin: true, is_surveyor: false, active: true, pin: '1212' });
  assert.equal(add.status, 200); // 소유자는 관리자를 추가할 수 있다
  const login = await s.handler(request({ action: 'login', name: '관리2', pin: '1212' }));
  const { token } = (await login.json()) as { token: string };
  return { ...s, admin2Token: token };
}

test('non_owner_admin_forbidden: 소유자 아닌 관리자는 관리자 추가·관리자 수정·PIN·소유자 해제가 403', async (t) => {
  const { handler, admin2Token } = await secondAdmin(t);

  const bodies = [
    { action: 'user_save', name: '새관리', admin: true, is_surveyor: false, active: true, pin: '1111' }, // 관리자 만들기
    { action: 'user_save', name: '조사자', admin: true, is_surveyor: true, active: true }, // 조사자를 관리자로
    { action: 'user_save', name: '배준호', admin: false, is_surveyor: true, active: true }, // 소유자 해제
    { action: 'user_save', name: '배준호', admin: true, is_surveyor: true, active: false }, // 소유자 비활성화
    { action: 'user_save', name: '관리2', admin: true, is_surveyor: true, active: true }, // 관리자 행(본인 포함) 수정
    { action: 'user_set_pin', name: '배준호', pin: '5678' },
  ];
  for (const body of bodies) {
    const res = await call(handler, admin2Token, body);
    assert.equal(res.status, 403, JSON.stringify(body));
    assert.deepEqual(await res.json(), { error: 'forbidden' });
  }
});

test('non_owner_admin_manages_surveyors: 소유자 아닌 관리자도 조사자 추가·수정·PIN·비활성화는 200', async (t) => {
  const { handler, admin2Token } = await secondAdmin(t);

  const add = await call(handler, admin2Token, { action: 'user_save', name: '새조사자', admin: false, is_surveyor: true, active: true, pin: '0' });
  assert.equal(add.status, 200);
  assert.equal((await call(handler, admin2Token, { action: 'user_set_pin', name: '새조사자', pin: '4321' })).status, 200);
  const off = await call(handler, admin2Token, { action: 'user_save', name: '새조사자', admin: false, is_surveyor: true, active: false });
  assert.equal(off.status, 200);
  assert.deepEqual(await off.json(), { name: '새조사자', is_admin: false, is_surveyor: true, active: false, is_field: false, is_viewer: false });
});

test('owner_removes_admin: 소유자는 다른 관리자를 해제·비활성화할 수 있다', async (t) => {
  const { handler, adminToken } = await secondAdmin(t);

  const demote = await call(handler, adminToken, { action: 'user_save', name: '관리2', admin: false, is_surveyor: false, active: false });
  assert.equal(demote.status, 200);
  assert.deepEqual(await demote.json(), { name: '관리2', is_admin: false, is_surveyor: false, active: false, is_field: false, is_viewer: false });
  assert.equal((await call(handler, adminToken, { action: 'user_set_pin', name: '배준호', pin: '1111' })).status, 200);
});

test('self_pin: 누구나 자기 PIN은 바꾼다 — 소유자 아닌 관리자·조사자 모두 200, 새 PIN으로 로그인', async (t) => {
  const { handler, admin2Token, surveyorToken } = await secondAdmin(t);

  assert.equal((await call(handler, admin2Token, { action: 'user_set_pin', name: '관리2', pin: '8080' })).status, 200);
  assert.equal((await call(handler, surveyorToken, { action: 'user_set_pin', name: '조사자', pin: '9090' })).status, 200);
  for (const [name, pin] of [['관리2', '8080'], ['조사자', '9090']]) {
    assert.equal((await handler(request({ action: 'login', name, pin }))).status, 200, name);
  }
});

test('create_only: create:true면 이미 있는 이름은 409 — 역할·PIN을 덮어쓰지 않는다(관리자도)', async (t) => {
  const { handler, adminToken, admin2Token } = await secondAdmin(t);

  for (const [token, name] of [[adminToken, '관리2'], [adminToken, '조사자'], [admin2Token, '조사자']] as const) {
    const res = await call(handler, token, { action: 'user_save', name, admin: false, is_surveyor: true, active: true, pin: '0', create: true });
    assert.equal(res.status, 409, name);
    assert.deepEqual(await res.json(), { error: 'conflict' });
  }
  const list = (await (await call(handler, adminToken, { action: 'users' })).json()) as { users: { name: string; is_admin: boolean }[] };
  assert.equal(list.users.find((u) => u.name === '관리2')?.is_admin, true); // 관리자가 그대로
  assert.equal((await handler(request({ action: 'login', name: '조사자', pin: '0' }))).status, 401); // PIN도 그대로

  const fresh = await call(handler, admin2Token, { action: 'user_save', name: '새사람', admin: false, is_surveyor: true, active: true, pin: '0', create: true });
  assert.equal(fresh.status, 200);
});

test('user_name_nfc: NFD로 보낸 이름도 NFC로 저장돼 같은 사람으로 잡힌다', async (t) => {
  const { handler, adminToken } = await fullSetup(t, NOW);

  const nfd = '한'.normalize('NFD');
  const save = await call(handler, adminToken, { action: 'user_save', name: nfd, admin: false, is_surveyor: true, active: true, pin: '1', create: true });
  assert.equal(save.status, 200);
  assert.equal(((await save.json()) as { name: string }).name, '한');
  const again = await call(handler, adminToken, { action: 'user_save', name: '한', admin: false, is_surveyor: true, active: true, pin: '1', create: true });
  assert.equal(again.status, 409);
});

test('me_owner_flag: me의 owner는 소유자만 true', async (t) => {
  const { handler, adminToken, admin2Token } = await secondAdmin(t);

  const owner = (await (await call(handler, adminToken, { action: 'me' })).json()) as { owner: boolean };
  const other = (await (await call(handler, admin2Token, { action: 'me' })).json()) as { owner: boolean };
  assert.equal(owner.owner, true);
  assert.equal(other.owner, false);
});

test('bad_name_rejected: 경로에 안전하지 않은 이름(a/b)은 400', async (t) => {
  const { handler, adminToken } = await fullSetup(t, NOW);

  const res = await call(handler, adminToken, {
    action: 'user_save',
    name: 'a/b',
    admin: false,
    is_surveyor: true,
    active: true,
    pin: '1234',
  });

  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'bad_request' });
});

test('bad_pin_rejected: 1~6자리 ASCII 숫자가 아닌 PIN은 400', async (t) => {
  const { handler, adminToken } = await fullSetup(t, NOW);

  for (const pin of ['', '1234567', 'abcd', ' 1234', '١٢٣٤']) {
    const res = await call(handler, adminToken, {
      action: 'user_save',
      name: '새조사자',
      admin: false,
      is_surveyor: true,
      active: true,
      pin,
    });
    assert.equal(res.status, 400, pin);
  }
});

test('deadline_validation: 잘못된 값은 400, 올바른 값은 200·대시보드에 반영', async (t) => {
  const { handler, adminToken } = await fullSetup(t, NOW);

  const bad = await call(handler, adminToken, { action: 'settings_set', key: 'deadline', value: '25:00' });
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), { error: 'bad_request' });

  const ok = await call(handler, adminToken, { action: 'settings_set', key: 'deadline', value: '16:30' });
  assert.equal(ok.status, 200);

  const dash = await call(handler, adminToken, { action: 'dashboard' });
  const body = (await dash.json()) as { deadline: string };
  assert.equal(body.deadline, '16:30');
});

test('settings_set rejects any key other than deadline', async (t) => {
  const { handler, adminToken } = await fullSetup(t, NOW);

  const res = await call(handler, adminToken, { action: 'settings_set', key: 'other', value: '16:30' });

  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'bad_request' });
});

test('user_set_pin on an unknown name is 404', async (t) => {
  const { handler, adminToken } = await fullSetup(t, NOW);

  const res = await call(handler, adminToken, { action: 'user_set_pin', name: '없음', pin: '1234' });

  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'not_found' });
});

test('the secret PIN never appears in logs', async (t) => {
  resetTokenCache();
  const eAdmin = await pinEntry('1111');
  const e: Env = { ...env(), SURVEYOR_PINS: JSON.stringify({ 배준호: eAdmin }) };
  const pg = await makePg(new FakeDrive().fetch);
  t.after(() => pg.close());
  const logs: unknown[][] = [];
  const handler = makeHandler(e, pg.fetch, () => NOW, (...args: unknown[]) => logs.push(args));
  const adminToken = await tokenFor(e, '배준호', eAdmin);
  await handler(request({ action: 'me' }, { Authorization: `Bearer ${adminToken}` }));

  await call(handler, adminToken, {
    action: 'user_save',
    name: '새조사자',
    admin: false,
    is_surveyor: true,
    active: true,
    pin: '9876',
  });
  await call(handler, adminToken, { action: 'user_set_pin', name: '새조사자', pin: '5555' });

  const text = JSON.stringify(logs);
  for (const secret of ['9876', '5555']) assert.ok(!text.includes(secret), secret);
});

// 6차 B: 지도 스타일·구글 키 — 관리자만 쓰고(settings_set), 로그인한 누구나 읽는다(map_settings).
const AREA = (color: string, width: number, fill: number) => ({ color, width, fill });
const STYLE = {
  alley: { planned: AREA('#6B7684', 1.5, 0.06), doing: AREA('#8A5300', 2, 0.3), done: AREA('#1E7445', 2.5, 0.45) },
  main: { planned: AREA('#6B7684', 3.5, 0.03), doing: AREA('#8A5300', 3.5, 0.15), done: AREA('#1E7445', 3.5, 0.225) },
  link: { main: { color: '#1B2430', width: 3 }, alley: { color: '#5B6B7F', width: 1.2 }, done: { color: '#1E7445' } },
  label: { color: '#1B2430' },
};

test('map_settings: 기본은 스타일 null·키 빈 값, 관리자가 쓰면 조사자도 같은 값을 읽는다', async (t) => {
  const { handler, adminToken, surveyorToken } = await fullSetup(t, NOW);

  const before = await call(handler, surveyorToken, { action: 'map_settings' });
  assert.equal(before.status, 200);
  assert.deepEqual(await before.json(), { map_style: null, maps_api_key: '', map_centers: {}, map_order: {}, map_stroke: {} }); // 45차 map_centers · 49차 map_order · 58차 map_stroke

  assert.equal((await call(handler, adminToken, { action: 'settings_set', key: 'map_style', value: STYLE })).status, 200);
  assert.equal((await call(handler, adminToken, { action: 'settings_set', key: 'maps_api_key', value: 'AIzaSyA-test_key0123456789' })).status, 200);
  const after = await call(handler, surveyorToken, { action: 'map_settings' });
  assert.deepEqual(await after.json(), { map_style: STYLE, maps_api_key: 'AIzaSyA-test_key0123456789', map_centers: {}, map_order: {}, map_stroke: {} });

  const denied = await call(handler, surveyorToken, { action: 'settings_set', key: 'map_style', value: STYLE });
  assert.equal(denied.status, 403);
});

test('map_style validation: 색·굵기·채움 범위와 키 모양을 엄격하게 본다', async (t) => {
  const { handler, adminToken } = await fullSetup(t, NOW);
  const bad = [
    { ...STYLE, label: { color: 'red' } },
    { ...STYLE, label: { color: '#12345' } },
    { ...STYLE, link: { ...STYLE.link, main: { color: '#000000', width: 0.4 } } },
    { ...STYLE, link: { ...STYLE.link, main: { color: '#000000', width: 12.5 } } },
    { ...STYLE, alley: { ...STYLE.alley, done: AREA('#000000', 2, 1.1) } },
    { ...STYLE, alley: { ...STYLE.alley, done: AREA('#000000', 2, -0.1) } },
    { ...STYLE, alley: { ...STYLE.alley, done: { ...AREA('#000000', 2, 0.5), extra: 1 } } },
    { ...STYLE, extra: {} },
    { alley: STYLE.alley },
    { ...STYLE, label: { color: '#000000', width: 'x' } },
    { ...STYLE, link: { ...STYLE.link, done: { color: '#000000', width: 2 } } }, // 완료 링크는 색만
    // 27차 이름 크기: 0(숨김) 또는 10~20 정수
    ...[9, 21, 12.5, -1, '12', null].map((size) => ({ ...STYLE, label: { color: '#000000', size } })),
    { ...STYLE, label: { size: 12 } }, // 색은 빠지면 안 됨
    // 리뷰 M3: 프로토타입 이름 키(in은 통과시킨다)도 모르는 키
    ...['constructor', 'toString', '__proto__', 'hasOwnProperty'].map((k) => JSON.parse(JSON.stringify({ ...STYLE, label: { color: '#000000' } }).replace('"label":{', `"label":{"${k}":1,`))),
    JSON.parse(JSON.stringify(STYLE).replace('{"alley"', '{"constructor":{},"alley"')),
    [],
    'x',
  ];
  for (const value of bad) {
    const res = await call(handler, adminToken, { action: 'settings_set', key: 'map_style', value });
    assert.equal(res.status, 400, JSON.stringify(value));
  }
  for (const value of ['has space', 'a'.repeat(101), 'key<script>', 42]) {
    const res = await call(handler, adminToken, { action: 'settings_set', key: 'maps_api_key', value });
    assert.equal(res.status, 400, String(value));
  }
  const edge = { ...STYLE, link: { ...STYLE.link, main: { color: '#abcdef', width: 12 } }, alley: { ...STYLE.alley, done: AREA('#ABCDEF', 0.5, 1) } };
  assert.equal((await call(handler, adminToken, { action: 'settings_set', key: 'map_style', value: edge })).status, 200);
  for (const size of [0, 10, 20]) {
    const value = { ...STYLE, label: { color: '#000000', size } };
    assert.equal((await call(handler, adminToken, { action: 'settings_set', key: 'map_style', value })).status, 200, String(size));
  }
  assert.equal((await call(handler, adminToken, { action: 'settings_set', key: 'maps_api_key', value: '' })).status, 200);
});

// 43차 휴무일 — 관리자만 쓰고(settings_set 'holidays'), 대시보드(전체·가벼운 것) 응답 holidays로 누구나 읽는다. 기본 = 일·월.
test('holidays: 기본 일·월, 관리자가 쓰면 조사자 대시보드에도, 조사자는 못 씀', async (t) => {
  const { handler, adminToken, surveyorToken } = await fullSetup(t, NOW);
  const before = await (await call(handler, surveyorToken, { action: 'dashboard' })).json();
  assert.deepEqual(before.holidays, { weekly: [0, 1], dates: [] });

  const value = { weekly: [5], dates: [{ day: '2026-11-11', note: '국경일' }] };
  assert.equal((await call(handler, adminToken, { action: 'settings_set', key: 'holidays', value })).status, 200);
  assert.deepEqual((await (await call(handler, surveyorToken, { action: 'dashboard' })).json()).holidays, value);
  assert.deepEqual((await (await call(handler, surveyorToken, { action: 'dashboard', polygons: false })).json()).holidays, value);

  assert.equal((await call(handler, surveyorToken, { action: 'settings_set', key: 'holidays', value })).status, 403);
});

test('12-13 city holidays: 도시마다 따로(없으면 기본 일·월), 대시보드는 그 도시 값, 계산 러너도 도시별, 관리자만', async (t) => {
  const { pg, handler, adminToken, surveyorToken } = await fullSetup(t, NOW);
  const [{ id: a }] = (await pg.query("insert into cities (name) values ('가시') returning id::int as id")) as { id: number }[];
  const [{ id: b }] = (await pg.query("insert into cities (name) values ('나시') returning id::int as id")) as { id: number }[];
  const dash = async (city_id: number) => (await call(handler, surveyorToken, { action: 'dashboard', city_id })).json();
  const DEF = { weekly: [0, 1], dates: [] };
  assert.deepEqual([(await dash(a)).holidays, (await dash(a)).holidays_city, (await dash(a)).holidays_default], [DEF, null, DEF]);

  const own = { weekly: [5, 6], dates: [{ day: '2026-12-18', note: '국경일' }] };
  assert.equal((await call(handler, adminToken, { action: 'city_holidays_set', city_id: a, value: own })).status, 200);
  assert.deepEqual([(await dash(a)).holidays, (await dash(a)).holidays_city], [own, own]);
  assert.deepEqual((await dash(b)).holidays, DEF); // 다른 도시는 기본 그대로
  const rpc = async (id: number) => ((await pg.query('select compute_holidays($1::bigint) as h', [id])) as { h: unknown }[])[0].h;
  assert.deepEqual([await rpc(a), await rpc(b)], [own, DEF]);

  assert.equal((await call(handler, surveyorToken, { action: 'city_holidays_set', city_id: a, value: null })).status, 403);
  for (const body of [{ city_id: a, value: { weekly: [7], dates: [] } }, { value: null }, { city_id: a, value: { weekly: [0, 1, 2, 3, 4, 5, 6], dates: [] } }]) {
    assert.equal((await call(handler, adminToken, { action: 'city_holidays_set', ...body })).status, 400, JSON.stringify(body));
  }
  assert.equal((await call(handler, adminToken, { action: 'city_holidays_set', city_id: a, value: null })).status, 200); // 기본 따르기로
  assert.deepEqual([(await dash(a)).holidays, (await dash(a)).holidays_city], [DEF, null]);
});

test('holidays validation: 요일 0~6 중복 없음·전부 휴무 금지·날짜·메모 40자·같은 날 두 번 금지', async (t) => {
  const { handler, adminToken } = await fullSetup(t, NOW);
  const bad = [
    null, [], { weekly: [0, 1] }, { dates: [] },
    { weekly: [7], dates: [] }, { weekly: [0, 0], dates: [] }, { weekly: [0, 1, 2, 3, 4, 5, 6], dates: [] }, { weekly: ['0'], dates: [] },
    { weekly: [], dates: [{ day: '2026-02-30', note: '' }] }, { weekly: [], dates: [{ day: '2026-11-11' }] },
    { weekly: [], dates: [{ day: '2026-11-11', note: 'x'.repeat(41) }] },
    { weekly: [], dates: [{ day: '2026-11-11', note: '' }, { day: '2026-11-11', note: '' }] },
    { weekly: [], dates: [], extra: 1 }, { weekly: [], dates: [{ day: '2026-11-11', note: '', x: 1 }] },
  ];
  for (const value of bad) {
    assert.equal((await call(handler, adminToken, { action: 'settings_set', key: 'holidays', value })).status, 400, JSON.stringify(value));
  }
  assert.equal((await call(handler, adminToken, { action: 'settings_set', key: 'holidays', value: { weekly: [], dates: [] } })).status, 200);
});
