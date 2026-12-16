import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex, timingSafeEqual, pinRoster, verifyPin, tokenFor, surveyorFor, makePinEntry } from '../auth.ts';
import type { Env } from '../auth.ts';
import { makeDb, type Db } from '../db.ts';
import { env, pinEntry } from './helpers.ts';
import { makePg, type Pg } from './pg.ts';

const NAME = '배준호';
const ENTRY = await pinEntry('1234');

async function envWithPins(names: string[]): Promise<Env> {
  const pins: Record<string, string> = {};
  for (const name of names) pins[name] = ENTRY;
  return { ...env(), SURVEYOR_PINS: JSON.stringify(pins) };
}

// 빈 users 표의 새 DB. 명단은 SURVEYOR_PINS에서 처음 읽을 때 옮겨진다.
async function freshDb(t: TestContext): Promise<{ pg: Pg; db: Db }> {
  const pg = await makePg();
  t.after(() => pg.close());
  return { pg, db: makeDb(env(), pg.fetch, () => {}) };
}

test('timingSafeEqual matches equal strings and detects differences', () => {
  assert.equal(timingSafeEqual('abcd', 'abcd'), true);
  assert.equal(timingSafeEqual('abcd', 'abce'), false);
  assert.equal(timingSafeEqual('abc', 'abcd'), false); // 길이 다름
});

test('sha256Hex produces 64-char lowercase hex', async () => {
  assert.match(await sha256Hex('hello'), /^[0-9a-f]{64}$/);
});

test('tokenFor is base64url HMAC-SHA256 of "v1:"+name+":"+entry, distinct per name, entry and secret', async () => {
  const e = env();
  const token = await tokenFor(e, NAME, ENTRY);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(await tokenFor(e, NAME, ENTRY), token);
  assert.notEqual(await tokenFor(e, '김철수', ENTRY), token);
  assert.notEqual(await tokenFor(e, NAME, await pinEntry('1234', 'cd'.repeat(16))), token); // 같은 숫자, 새 salt
  assert.notEqual(await tokenFor({ ...e, TOKEN_SECRET: `${e.TOKEN_SECRET}x` }, NAME, ENTRY), token);
});

test('tokenFor refuses a missing or short TOKEN_SECRET with 500', async () => {
  for (const secret of [undefined, '', 'short']) {
    await assert.rejects(() => tokenFor({ ...env(), TOKEN_SECRET: secret as string }, NAME, ENTRY), { status: 500, code: 'internal' });
  }
});

test('makePinEntry matches scripts/new_pin.py: "<32-hex salt>:<64-hex sha256(salt+pin)>", verifiable, new salt each time', async () => {
  const entry = await makePinEntry('1234');
  assert.match(entry, /^[0-9a-f]{32}:[0-9a-f]{64}$/);
  const [salt, hash] = entry.split(':');
  assert.equal(hash, await sha256Hex(salt + '1234'));
  assert.equal(await verifyPin(entry, '1234'), true);
  assert.equal(await verifyPin(entry, '1235'), false);
  assert.notEqual((await makePinEntry('1234')).split(':')[0], salt); // 매번 새 salt
});

test('verifyPin accepts only the matching pin and a well-formed entry', async () => {
  const entry = await pinEntry('1234');
  assert.equal(await verifyPin(entry, '1234'), true);
  assert.equal(await verifyPin(entry, '1235'), false);
  assert.equal(await verifyPin('no-colon', '1234'), false);
  assert.equal(await verifyPin(`:${await sha256Hex('1234')}`, '1234'), false); // 빈 salt
});

test('pinRoster keeps safe-name string entries and treats malformed JSON as empty', async (t) => {
  for (const bad of [undefined, '{not json', 'null', '[]', '"x"', '7']) {
    const { db } = await freshDb(t);
    assert.equal((await pinRoster({ ...env(), SURVEYOR_PINS: bad }, db)).size, 0, bad);
  }
  const mixed = JSON.stringify({ [NAME]: 5, '../x': await pinEntry('1234'), CON: await pinEntry('1234') });
  assert.equal((await pinRoster({ ...env(), SURVEYOR_PINS: mixed }, (await freshDb(t)).db)).size, 0);
  const { db } = await freshDb(t);
  assert.deepEqual([...(await pinRoster(await envWithPins([NAME]), db)).entries()], [[NAME, ENTRY]]);
  assert.deepEqual([...(await pinRoster(env(), db)).keys()], [NAME]); // 옮긴 뒤엔 env 없이 DB에서
});

test('surveyorFor returns the name whose HMAC token matches', async (t) => {
  const e = await envWithPins(['김철수', NAME, '이영희']);
  assert.equal(await surveyorFor(e, (await freshDb(t)).db, await tokenFor(e, NAME, ENTRY)), NAME);
});

test('unknown, empty or other-secret tokens return null', async (t) => {
  const e = await envWithPins([NAME]);
  const { db } = await freshDb(t);
  assert.equal(await surveyorFor(e, db, 'not-the-token'), null);
  assert.equal(await surveyorFor(e, db, ''), null);
  assert.equal(await surveyorFor(e, db, '   '), null);
  assert.equal(await surveyorFor(e, db, await tokenFor({ ...e, TOKEN_SECRET: `${e.TOKEN_SECRET}x` }, NAME, ENTRY)), null);
});

test('a name removed from users stops its token working', async (t) => {
  const e = await envWithPins([NAME, '김철수']);
  const { pg, db } = await freshDb(t);
  const token = await tokenFor(e, NAME, ENTRY);
  assert.equal(await surveyorFor(e, db, token), NAME);
  await pg.query('delete from users where name = $1', [NAME]);
  assert.equal(await surveyorFor(e, db, token), null);
});

test('malformed SURVEYOR_PINS with no users returns null without throwing', async (t) => {
  const e = await envWithPins([NAME]);
  const token = await tokenFor(e, NAME, ENTRY);
  assert.equal(await surveyorFor({ ...e, SURVEYOR_PINS: '{not valid json' }, (await freshDb(t)).db, token), null);
});

test('a name in users that is not a safe path segment never authenticates', async (t) => {
  const { pg, db } = await freshDb(t);
  const bads = ['../x', 'a/b', 'a\\b', 'CON', ' 배준호', '배준호.', '‮배준호'];
  for (const bad of bads) await pg.query('insert into users (name, pin_entry) values ($1, $2)', [bad, ENTRY]);
  for (const bad of bads) {
    assert.equal(await surveyorFor(env(), db, await tokenFor(env(), bad, ENTRY)), null, JSON.stringify(bad));
  }
});
