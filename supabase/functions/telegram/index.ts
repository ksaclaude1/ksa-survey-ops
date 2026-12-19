// 12-16 텔레그램 + Claude 비서 진입점 — 배포: supabase functions deploy telegram --no-verify-jwt (텔레그램이 부른다, secret_token은 handler가 본다)
import postgres from 'postgres';
import { edgeDefer } from '../upload-session/webhook.ts';
import { makeDb } from '../upload-session/db.ts';
import { makeFull } from './full/confirm.ts';
import { makeBrain } from './brain.ts';
import { makeBotHandler } from './handler.ts';
import type { Begin } from './reader.ts';
import { makeTools } from './tools.ts';
import type { BotEnv } from './tg.ts';

const env = Deno.env.toObject() as unknown as BotEnv;
const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { max: 1, prepare: false, idle_timeout: 20 });
// 읽기 전용 조회: 한 트랜잭션(끝나면 되돌림 — 읽기 전용이라 바뀌는 것도 없다)
const begin: Begin = (fn) => sql.begin((tx) => fn((q) => tx.unsafe(q) as unknown as Promise<unknown[]>)) as never;
const tools = makeTools(env, fetch, console.error, begin);
// 12-19 전체 권한: 종류별 도구는 여기에 등록한다(없으면 change_undo만)
const full = makeFull(makeDb(env as never, fetch, console.error), {}, console.error);
const brain = makeBrain(env.ANTHROPIC_API_KEY ?? '', fetch, tools.readTool, console.error, undefined,
  { tools: full.tools(), isChange: full.isChange, read: full.read, preview: full.preview });

Deno.serve(makeBotHandler(env, fetch, { brain, full, runCommand: tools.runCommand, cands: tools.cands, cities: tools.cities, pcPeople: tools.pcPeople, defer: edgeDefer }));
