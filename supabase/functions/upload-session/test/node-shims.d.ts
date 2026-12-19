// Node 내장 모듈의 최소 타입 선언. @types/node를 설치하지 않고도 `npx -p typescript@5.9.3 tsc`만으로 테스트까지
// 타입체크하기 위한 셈 — 실제로 쓰는 것만 선언한다(전체 @types/node를 흉내내지 않는다).
declare module 'node:test' {
  export type TestContext = { after(fn: () => unknown): void };
  export default function test(name: string, fn: (t: TestContext) => void | Promise<void>): void;
  export default function test(name: string, options: { skip?: boolean | string }, fn: (t: TestContext) => void | Promise<void>): void;
}

declare module 'node:fs' {
  export function existsSync(path: URL | string): boolean;
  export function readdirSync(path: URL | string): string[];
  export function readFileSync(path: URL | string, encoding: 'utf8'): string;
}

declare module 'node:assert/strict' {
  interface Assert {
    equal(actual: unknown, expected: unknown, message?: unknown): void;
    notEqual(actual: unknown, expected: unknown, message?: unknown): void;
    deepEqual(actual: unknown, expected: unknown, message?: unknown): void;
    ok(value: unknown, message?: unknown): asserts value;
    match(value: string, regexp: RegExp, message?: unknown): void;
    doesNotThrow(fn: () => unknown, message?: unknown): void;
    throws(fn: () => unknown, error?: unknown, message?: unknown): void;
    rejects(block: Promise<unknown> | (() => Promise<unknown>), error?: unknown, message?: unknown): Promise<void>;
  }
  const assert: Assert;
  export default assert;
}

declare module 'node:crypto' {
  export function createHash(algorithm: string): {
    update(data: string | Uint8Array): { digest(encoding: string): string };
  };
  export function createHmac(algorithm: string, key: string): {
    update(data: string | Uint8Array): { digest(encoding: string): string };
  };
}

declare const Buffer: {
  byteLength(input: string, encoding?: string): number;
  from(data: Uint8Array): { toString(encoding: string): string };
};

// 이 TypeScript 버전의 lib.dom.d.ts엔 Fetch의 duplex 옵션이 아직 없다(Node 런타임은 지원함) — 전역
// RequestInit에 보강한다. 테스트에서 스트림 본문의 Request를 만들 때 필요하다.
interface RequestInit {
  duplex?: 'half' | 'full';
}
