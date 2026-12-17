// 12-17: docs/domain/*.md → supabase/functions/telegram/docs.gen.ts (텔레그램 비서가 docs 도구로 읽는다 — 함수 배포에 md가 안 실려서 TS로 굳힌다).
// 문서를 고치면: node scripts/gen_bot_docs.mjs  (안 하면 telegram/test/docs.test.ts가 실패한다)
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export function botDocs() {
  const dir = join(root, 'docs', 'domain');
  const docs = {};
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.md')).sort()) docs[f.slice(0, -3)] = readFileSync(join(dir, f), 'utf8').replace(/\r\n/g, '\n');
  return `// 만든 파일 — 고치지 말 것. docs/domain/*.md를 고치고 node scripts/gen_bot_docs.mjs\nexport const DOCS: Record<string, string> = ${JSON.stringify(docs, null, 2)};\n`;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  writeFileSync(join(root, 'supabase', 'functions', 'telegram', 'docs.gen.ts'), botDocs());
}
