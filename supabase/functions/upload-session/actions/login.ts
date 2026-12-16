// login 액션: 이름·PIN을 확인해 토큰을 내준다. 5회 시도마다 잠기고, 잠길 때마다 더 길게 잠긴다(login_charge).
// 모르는 이름과 틀린 PIN은 같은 401이다 — login으로 이름을 떠볼 수 없게.
import { tokenFor, verifyPin, type Env } from '../auth.ts';
import { HttpError } from '../errors.ts';
import type { Lockout } from '../lockout.ts';
import { asObject } from '../validate.ts';

const PIN_RE = /^\d{1,6}$/;

export async function login(
  env: Env,
  roster: Map<string, string>,
  lockout: Lockout,
  body: unknown,
  now: Date,
): Promise<{ token: string }> {
  const { name, pin } = asObject(body);
  if (typeof name !== 'string' || !roster.has(name) || typeof pin !== 'string' || !PIN_RE.test(pin)) {
    throw new HttpError(401, 'unauthorized');
  }

  // PIN을 보기 전에 시도를 센다 — 동시에 몰려온 오답도 DB가 하나씩 세서 잠금을 넘지 못한다.
  if (!(await lockout.charge(name, now))) throw new HttpError(429, 'locked');

  const entry = roster.get(name)!;
  if (!(await verifyPin(entry, pin))) throw new HttpError(401, 'unauthorized');

  await lockout.reset(name);
  return { token: await tokenFor(env, name, entry) };
}
