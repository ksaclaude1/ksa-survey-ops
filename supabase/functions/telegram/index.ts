// 12-16 텔레그램 + Claude 비서 진입점 — 배포: supabase functions deploy telegram --no-verify-jwt (텔레그램이 부른다, secret_token은 handler가 본다)
import postgres from 'postgres';
import { edgeDefer } from '../upload-session/webhook.ts';
import { makeDb } from '../upload-session/db.ts';
import { makeFull } from './full/confirm.ts';
import { DB_CHANGE_TOOL, dbKind } from './full/db_change.ts';
import { DRIVE_CHANGE_TOOL, DRIVE_FIND_TOOL, driveFind, driveKind } from './full/drive.ts';
import { CODE_FIX_TOOL, fixKind, makeFixes } from './full/fix.ts';
import { githubTools, makeGh } from './full/github.ts';
import { SUBMISSION_DELETE_TOOL, submissionKind } from './full/submission.ts';
import { VIDEO_DELETE_TOOL, videoKind } from './full/video.ts';
import { WEB_ACTION_TOOL, webKind } from './full/web_action.ts';
import { makeBrain } from './brain.ts';
import { makeBotHandler } from './handler.ts';
import type { Begin } from './reader.ts';
import { makeTools } from './tools.ts';
import type { BotEnv } from './tg.ts';

const env = Deno.env.toObject() as unknown as BotEnv;
const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, { max: 1, prepare: false, idle_timeout: 20 });
// 한 트랜잭션: 읽기 전용 조회(ai_reader) · 12-19 db_change(ai_writer — 미리보기는 rollback, 값은 params로)
const begin: Begin = (fn) => sql.begin((tx) => fn((q, params) => tx.unsafe(q, params as never) as unknown as Promise<unknown[]>)) as never;
const tools = makeTools(env, fetch, console.error, begin);
// 12-19 전체 권한: 종류별 도구는 여기에 등록한다(change_undo는 늘 있음)
const fullDb = makeDb(env as never, fetch, console.error);
const driveStorage = tools.ctxFor('').storage; // Drive 도구는 같은 저장소 하나를 쓴다
const gh = makeGh(env as { GITHUB_TOKEN?: string; GITHUB_REPO?: string }, fetch);
const fixes = makeFixes({ db: fullDb, gh, env, fetchFn: fetch, log: console.error });
const full = makeFull(fullDb, {
  db_change: { def: DB_CHANGE_TOOL, change: dbKind(begin, fullDb) },
  web_action: { def: WEB_ACTION_TOOL, change: webKind(tools.ctxFor) },
  drive_find: { def: DRIVE_FIND_TOOL, read: (_user, input) => driveFind(driveStorage, input) },
  drive_change: { def: DRIVE_CHANGE_TOOL, change: driveKind(driveStorage) },
  submission_delete: { def: SUBMISSION_DELETE_TOOL, change: submissionKind({ db: fullDb, storage: driveStorage, env: tools.ctxFor('').env, fetchFn: fetch, now: () => new Date() }) },
  video_delete: { def: VIDEO_DELETE_TOOL, change: videoKind({ db: fullDb, storage: driveStorage, env: tools.ctxFor('').env, fetchFn: fetch, log: console.error }) },
  ...githubTools(gh), // gh_runs·gh_run_log·gh_rerun·gh_cancel·gh_dispatch
  code_fix: { def: CODE_FIX_TOOL, change: fixKind({ db: fullDb, env: env as never, fetchFn: fetch }) }, // 12-19 코드 고치기 맡기기(결과·버튼은 fixes)
}, console.error);
const brain = makeBrain(env.ANTHROPIC_API_KEY ?? '', fetch, tools.readTool, console.error, undefined,
  { tools: full.tools(), isChange: full.isChange, read: full.read, preview: full.preview });

Deno.serve(makeBotHandler(env, fetch, { brain, full, fixes, runCommand: tools.runCommand, cands: tools.cands, cities: tools.cities, pcPeople: tools.pcPeople, defer: edgeDefer }));
