// 테스트 전용 공용 헬퍼.
import { sha256Hex, type Env } from '../auth.ts';

export const SERVICE_KEY = 'service-role-key-for-tests';

export function env(): Env {
  return {
    GOOGLE_CLIENT_ID: 'id',
    GOOGLE_CLIENT_SECRET: 'secret',
    GOOGLE_REFRESH_TOKEN: 'refresh',
    TOKEN_SECRET: 'test-token-secret-0123456789-abcdefghijklmnopq',
    SUPABASE_URL: 'https://proj.supabase.test',
    SUPABASE_SERVICE_ROLE_KEY: SERVICE_KEY,
  };
}

// scripts/new_pin.py가 출력하는 값과 같은 모양: "<salt hex>:<sha256 hex(salt + pin)>".
export async function pinEntry(pin: string, salt = 'ab'.repeat(16)): Promise<string> {
  return `${salt}:${await sha256Hex(salt + pin)}`;
}
