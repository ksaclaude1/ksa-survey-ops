// 이름·PIN 로그인과 토큰 인증 (S2, S3). `--no-verify-jwt`로 배포하므로 names·login 밖의 모든 액션은 이걸 먼저 통과한다 (S11).
// 토큰은 저장하지 않는다: HMAC(TOKEN_SECRET, "v1:"+이름+":"+그 이름의 PIN 항목)이라 그 사람을 users에서 지우거나
// 비활성으로 돌리거나 PIN을 새로 발급하면(new_pin.py는 매번 새 salt라 같은 숫자여도 항목이 바뀐다) 그 사람의 모든 기기
// 토큰이 끝, TOKEN_SECRET을 바꾸면 전원 토큰이 끝난다. 명단은 users 표(마이그레이션 20261103000100)에 있고,
// 표가 비어 있으면 예전 secret SURVEYOR_PINS를 한 번 옮겨 넣는다 — 항목이 같으니 기존 토큰이 그대로 통한다.
import { HttpError } from './errors.ts';
import { validSegment } from './validate.ts';
import type { Db } from './db.ts';

export type Env = {
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  GOOGLE_REFRESH_TOKEN: string;
  TOKEN_SECRET: string; // 32바이트 이상 난수의 base64url
  SURVEYOR_PINS?: string; // 예전 명단(users가 비어 있을 때 한 번만 옮긴다). JSON: { "<조사자 이름>": "<salt hex>:<sha256 hex(salt hex + pin)>" } — scripts/new_pin.py
  SUPABASE_URL: string; // Supabase가 함수에 자동 주입
  SUPABASE_SERVICE_ROLE_KEY: string; // Supabase가 함수에 자동 주입
  APP_ORIGINS?: string; // 홈페이지 CORS 허용 Origin(쉼표 목록). 없으면 어떤 Origin도 허용하지 않는다.
  GITHUB_REPO?: string; // 'owner/name' — 매일 계산 repository_dispatch 대상(compute.ts). 없으면 run을 failed로 남긴다.
  GITHUB_TOKEN?: string; // fine-grained, 그 저장소 Actions: Read/Write
  ANTHROPIC_API_KEY?: string; // 12-18 배분 지시 읽기(assign_ai.ts) — telegram 함수와 같은 프로젝트 비밀값
  RST_CLEANUP_OFF?: string; // 106차: '1'이면 업로드가 옛 rst 날짜 폴더를 지우지 않는다(전체 다시 계산 동안만)
};

const MIN_SECRET_CHARS = 43; // base64url 32바이트

export async function sha256Hex(s: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

const PIN_SALT_BYTES = 16;

// scripts/new_pin.py와 같은 모양("<salt hex>:<sha256 hex(salt hex + pin)>")의 pin_entry를 만든다. 매번 새 salt라
// 같은 PIN을 다시 발급해도 항목이 달라져 그 사람의 기존 토큰(서명이 pin_entry 전체를 묶는다)은 끝난다.
export async function makePinEntry(pin: string): Promise<string> {
  const salt = Array.from(crypto.getRandomValues(new Uint8Array(PIN_SALT_BYTES)))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `${salt}:${await sha256Hex(salt + pin)}`;
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const MAX_NAME_CHARS = 20; // users.name check와 같다

// 이름은 Drive 폴더 이름이 되므로 경로 한 칸으로 안전하지 않은 이름은 잘못 등록된 항목으로 보고 뺀다.
function goodName(name: string): boolean {
  return validSegment(name) && name.length <= MAX_NAME_CHARS;
}

// SURVEYOR_PINS의 쓸 만한 항목. 없거나 JSON이 깨졌거나 객체가 아니면 빈 것.
function envPins(env: Env): Record<string, string> {
  let pins: unknown;
  try {
    pins = JSON.parse(env.SURVEYOR_PINS ?? '');
  } catch {
    return {};
  }
  if (pins === null || typeof pins !== 'object' || Array.isArray(pins)) return {};
  return Object.fromEntries(
    Object.entries(pins).filter((e): e is [string, string] => typeof e[1] === 'string' && goodName(e[0])),
  );
}

async function readRoster(db: Db): Promise<Map<string, string>> {
  const rows = await db.rpc<unknown>('app_roster', {});
  if (!Array.isArray(rows)) throw new HttpError(500, 'internal');
  return new Map(
    rows
      .filter((r): r is { name: string; pin_entry: string } => typeof r?.name === 'string' && typeof r?.pin_entry === 'string')
      .filter((r) => goodName(r.name))
      .map((r) => [r.name, r.pin_entry]),
  );
}

// 이름 → PIN 항목(활성 사용자). 비어 있고 SURVEYOR_PINS가 있으면 한 번 옮긴 뒤 다시 읽는다 — 옮기기는 표가 비어
// 있을 때만 넣으므로(app_seed_users) 동시 요청이 겹쳐도, 전원이 비활성이라 매번 불려도 안전하다.
export async function pinRoster(env: Env, db: Db): Promise<Map<string, string>> {
  const roster = await readRoster(db);
  if (roster.size > 0) return roster;
  const pins = envPins(env);
  if (Object.keys(pins).length === 0) return roster;
  await db.rpc('app_seed_users', { p_entries: pins });
  return readRoster(db);
}

export async function verifyPin(entry: string, pin: string): Promise<boolean> {
  const sep = entry.indexOf(':');
  if (sep < 1) return false;
  return timingSafeEqual(await sha256Hex(entry.slice(0, sep) + pin), entry.slice(sep + 1));
}

async function hmacKey(env: Env): Promise<CryptoKey> {
  if ((env.TOKEN_SECRET ?? '').length < MIN_SECRET_CHARS) throw new HttpError(500, 'internal');
  const raw = new TextEncoder().encode(env.TOKEN_SECRET);
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

async function sign(key: CryptoKey, name: string, entry: string): Promise<string> {
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`v1:${name}:${entry}`)));
  return btoa(String.fromCharCode(...mac)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function tokenFor(env: Env, name: string, entry: string): Promise<string> {
  return sign(await hmacKey(env), name, entry);
}

// 명단 전원의 토큰을 계산해 상수 시간으로 비교한다 — 일치해도 끝까지 돈다.
export async function surveyorFor(env: Env, db: Db, token: string): Promise<string | null> {
  if (!token.trim()) return null;

  const key = await hmacKey(env);
  let match: string | null = null;
  for (const [name, entry] of await pinRoster(env, db)) {
    if (timingSafeEqual(await sign(key, name, entry), token)) match = name;
  }
  return match;
}
