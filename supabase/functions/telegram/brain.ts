// 12-16 텔레그램 비서 두뇌(사용자 「opus가 지시하고 작업은 sonnet이 하게」): 실행 모델 Sonnet 5.5 + advisor 도구 Opus 5.5(계획·판단 —
// 조언은 암호화돼 와서 Sonnet만 읽는다, 강제 호출이 안 돼 프롬프트로 부탁) + 코드 실행(집계·엑셀). 도구 루프 최대 8번.
// 명령 도구를 부르면 실행하지 않고 pending으로 끝낸다(사람 "예" 뒤 runCommand). 키·토큰은 로그에 남기지 않는다.
import Anthropic from '@anthropic-ai/sdk';
import { riyadhToday } from '../upload-session/validate.ts';
import type { FetchFn, Logger } from '../upload-session/google_token.ts';
import type { Brain, BrainOut, Turn, BotUser } from './handler.ts';
import { COMMAND_TOOLS, PC_GET_TOOL, PC_UPLOAD_TOOL, READ_TOOLS, WEEKLY_TOOL, errText, isCommand, pendingFor, type ToolDef } from './tools.ts';
import { HttpError } from '../upload-session/errors.ts';

export const EXECUTOR = 'claude-sonnet-5-5';
export const ADVISOR = 'claude-opus-5-5';
const MAX_LOOPS = 8;
// 리뷰: 뒤 작업(waitUntil)은 벽시계 상한이 있다(Free 약 150초·유료 약 400초) — 넘으면 답 없이 죽는다. 전체를 이 안에서 끝낸다.
// ponytail: 고정값 — 유료로 올리면 300초까지 늘려도 된다.
const DEADLINE_MS = 120_000;
const MAX_RESULT = 60_000; // 도구 결과 글 상한(토큰 아끼기) — 12-17 대시보드 한 도시(바운더리 수백 줄)가 들어가게 3만→6만

type Block = { type: string; [k: string]: unknown };
type Msg = { role: 'user' | 'assistant'; content: string | Block[] };
type Resp = { content: Block[]; stop_reason: string | null; container?: { id: string } | null };
export type ReadTool = (user: BotUser, name: string, input: Record<string, unknown>) => Promise<unknown>;
/** 12-19 전체 권한 도구(full/confirm.ts Full의 일부) — full_control 사람의 1:1에서만 모델에 준다 */
export type BrainFull = {
  tools: ToolDef[];
  isChange(name: string): boolean;
  read: ReadTool;
  preview(user: BotUser, name: string, input: Record<string, unknown>, chat: number, tg: string): Promise<{ id: number; text: string }>;
};

function system(user: BotUser, today: string, fullOn: boolean): string {
  return [
    `너는 KSA 조사관리(사우디 도로 조사) 운영 비서다. 텔레그램으로 ${user.name}${user.is_admin ? '(관리자)' : ''}와 이야기한다. 오늘(리야드) ${today}.`,
    '한국어로 짧게 답한다. 글은 서식 없이 그대로 보인다 — 줄바꿈과 - 목록만 쓰고 *·#·마크다운 표는 쓰지 않는다. 단톡방이면 여러 사람이 함께 본다.',
    // 12-17 사용자 「답변이 너무 길고 정리가 안되어있어」
    '답은 물은 것만, 결론 숫자 먼저, 10줄 안쪽. 묻지 않은 확인 사항·제안·「~해 드릴까요?」는 붙이지 않는다(정말 잘못된 값이 보일 때만 한 줄). 실적·진행 질문은 이 틀로:\n{도시} {MM-DD} [전체 계산 미완료 — 지금 값]\n- 누적: 완료 X km / 총 Y km (Z%)\n- 그날: 메인도로 A km · 골목길 B km · 합계 C km\n- 조사자: 이름 C km, …\n- 완료 구역: …',
    '여러 단계가 필요한 질문, 데이터 분석, 명령을 부르기 전에는 먼저 advisor 도구에 계획을 물어본다.',
    '사실은 도구로 확인한 것만 말한다. 모르면 모른다고 한다. 자유 조회(query) 전에는 db_schema로 표·칸을 먼저 본다.',
    // 12-17(사용자 「대시보드 등 우리 전체 프로세스 및 데이터를 안 보고 있어」): 업무 지도와 도구 순서
    [
      '업무 지도: 도시(cities)마다 조사 구역 = 바운더리(boundaries, bid 예 ZD_155). kind main = 메인도로, alley = 골목길. 연장은 m.',
      '바운더리 상태(status) = 진행예정·진행중·완료(사람이 고친 값이 이기면 status_by_hand). done_m_shown = 화면에 보이는 완료 연장, length_m = 전체 연장, start_date·end_date = 시작·완료일, assignee = 담당 조사자, week = 계획 주차.',
      '하루 흐름: 조사자가 업로더로 조사DB(submissions)를 올림 → 매일 계산(compute_runs, GitHub 러너)이 링크를 세어(counted_links) 바운더리 완료 연장·상태를 정함(daily_km·daily_done) → ETC 병합(etc_merges) → iWizard 업로드(iwizard_requests, 회사 랩탑 실행기) → N1 업로드(n1_requests). 통제정보 = control_info, 공지 = notices, 계획 = plan_daily·assign_runs, 영상조사 = video_uploads, PC 받기 = pc_jobs, 문제 기록 = app_errors.',
      // 12-17 사용자 「연장은 위클리 계산법으로 통일 · 링크 완료 연장이 기본 · 답변이 너무 길고 정리가 안 돼」
      '연장·진행률·완료 연장·그날(오늘) 실적·조사자별 실적은 반드시 report 도구 값을 그대로 쓴다. 바운더리 done_m·length_m을 직접 더하거나 다른 식으로 다시 계산하지 않는다(위클리 계산법 = 대시보드 완료 연장과 같다). km는 소수 2자리, 진행률은 소수 1자리 %.',
      '연장은 늘 링크 완료 연장이다. 일일 조사거리(주행 거리, daily_km)는 그걸 콕 집어 물을 때만 말하고, 한 답에 둘을 같이 내지 않는다. 구역별 done_m 합 같은 다른 기준 숫자도 묻지 않으면 말하지 않는다.',
      'report의 computed가 false(전 도시면 전체_계산_완료 false)면 숫자 앞에 「전체 계산 미완료 — 지금 값」을 붙인다.',
      '용어·계산 규칙·계획·배분 방식 질문은 docs 도구(연장·계획·바운더리_분배)를 읽고 그 문서대로 답한다.',
      '그 밖: 남은 구역·상태는 dashboard, 그날 제출·업무 상황은 day_status, 그 밖은 db_schema → query.',
      'overview·dashboard의 표는 {cols, rows} 모양(칸 이름 목록 + 줄마다 값)이다.',
    ].join('\n'),
    '표·엑셀이 필요하면 code_execution으로 파일(xlsx·csv)을 만들어 /tmp/outputs 아래 저장한다 — 그 파일이 텔레그램으로 간다.',
    user.can_command
      ? '명령 도구 계산 다시는 부르면 사람에게 "실행할까요?"를 묻는다 — 날짜가 분명할 때만 부른다. iWizard·ETC 병합·N1은 부르면 사람이 버튼으로 날짜·조사자를 고르니 날짜가 불분명해도 오늘로 바로 부르고, 답은 짧게(버튼이 따로 뜬다).'
      : '이 사람은 명령 권한이 없다. 계산·병합·업로드 요청을 원하면 관리자에게 부탁하라고 안내한다.',
    '대시보드 위클리(주간 보고 지도) 캡처·사진을 원하면 weekly_shot을 바로 부른다(버튼이 뜨고 1~2분 뒤 사진이 온다).',
    'ETC 병합본·통제정보·iWizard SHP·위클리 이미지를 PC(업로더 받는 곳이나 말한 폴더)에 저장해 달라면 pc_get을 바로 부른다 — 기본은 그 사람 PC, 다른 사람 PC는 관리자만.',
    '조사DB를 올려 달라면 pc_upload를 바로 부른다 — 그 사람 본인 PC 업로더가 올린다(다른 사람 PC로는 안 된다고 안내).',
    // 12-16 사용자 「위클리 캡쳐해서 보내달라니까 이해를 못하네」: 못 하는 일은 돌려 말하지 말고 분명히
    ...(fullOn ? [
      '너는 데이터베이스 읽기와 위 도구, 그리고 바꾸기 도구(미리보기 뒤 사람이 [실행] 버튼을 눌러야 실제로 바뀐다)를 쓸 수 있다. 위클리 말고 대시보드의 다른 화면 캡처, 사진·음성·파일 읽기는 못 한다 — 못 하는 일은 지어내지 말고 "지금은 못 합니다"라고 한 줄로 분명히 말한다.',
      // 12-19 전체 권한(스펙 6.10) — 도구 순서
      [
        '바꾸기 도구 사용 순서:',
        '- 앱에 규칙이 있는 값(바운더리 상태·완료일·도시 설정·공지·사용자 관리)은 web_action으로 한다.',
        '- 조사DB 삭제는 submission_delete로 한다(그날 그 조사자의 기록·Drive·계산을 한 번에).',
        '- 영상조사DB 삭제는 video_delete로 한다(그날 그 이름의 영상조사DB 기록·Drive 폴더·ETC 복사본을 한 번에).',
        // 12-20 「했다」 거짓말 막기: 도구를 불렀다고 바뀐 게 아니다
        `- 바꾸는 도구를 불렀다고 바뀐 것이 아니다. ${user.name}이(가) [실행]을 눌러야 바뀐다. 실행 결과는 (기록 #번호)가 붙은 글로만 확인된다. 그 전에는 「했다」고 말하지 않는다.`,
        '- 날 DB 바꾸기(db_change)는 위 도구로 안 되는 일에만, 맨 마지막에 쓴다.',
        '- 무엇이든 바꾸기 전에는 그 바꾸기 도구를 불러 미리보기를 만든다 — 미리보기가 뜨면 사람이 [실행]·[취소]를 누르니 「했습니다」라고 말하지 말고 짧게만 답한다. 한 번에 미리보기는 하나.',
        '- 실행한 것을 되돌리려면 change_undo를 쓴다(되돌리기 안 되는 기록도 있다).',
        '- DB 구조(표·칸) 변경은 code_fix로 코드 고침을 GitHub에 맡기되, 그 고침은 컴퓨터에서 합쳐야 한다고 미리 알린다.',
        '- 오류가 나면 일시적 문제(잠시 뒤 다시)·데이터 문제·코드 문제로 나눠 말한다.',
      ].join('\n'),
    ] : [
      '너는 데이터베이스(읽기)와 위 도구만 쓸 수 있다(대시보드 숫자는 overview·dashboard로 읽을 수 있다). 위클리 말고 대시보드의 다른 화면 캡처, 구글 드라이브 파일 찾기·보내기, 사진·음성·파일 읽기, 데이터 고치기(바운더리 완료·배정·사용자 관리)는 못 한다 — 그런 요청이면 "지금은 못 합니다 — 필요하면 관리자(배준호)에게 부탁해 주세요"라고 한 줄로 분명히 말한다. 없는 기능을 안내하지 않는다.',
    ]),
    '토큰·PIN·PAR 주소·키 같은 비밀값은 절대 말하지 않는다.',
  ].join('\n');
}

/** 저장된 대화(24시간·20개)를 API 모양으로 — 같은 역할이 이어지면 합치고, 첫 글은 user로 시작. */
export function toMessages(history: Turn[], text: string): Msg[] {
  const out: Msg[] = [];
  for (const t of [...history, { role: 'user' as const, text }]) {
    const last = out.at(-1);
    if (last && last.role === t.role) last.content = `${last.content}\n${t.text}`;
    else if (out.length || t.role === 'user') out.push({ role: t.role, content: t.text });
  }
  return out;
}

function fileIds(content: Block[]): string[] {
  const ids: string[] = [];
  for (const b of content) {
    const r = b.content as Block | undefined;
    if (b.type === 'bash_code_execution_tool_result' && r?.type === 'bash_code_execution_result') {
      for (const f of (r.content as Block[] | undefined) ?? []) if (f.type === 'bash_code_execution_output' && typeof f.file_id === 'string') ids.push(f.file_id);
    }
  }
  return ids;
}

const textOf = (content: Block[]) => content.filter((b) => b.type === 'text').map((b) => String(b.text)).join('\n').trim();

export function makeBrain(apiKey: string, fetchFn: FetchFn, readTool: ReadTool, log: Logger, now: () => Date = () => new Date(), full?: BrainFull): Brain {
  const client = new Anthropic({ apiKey, fetch: fetchFn as never, maxRetries: 1 });

  async function files(ids: string[]): Promise<NonNullable<BrainOut['files']>> {
    const out: NonNullable<BrainOut['files']> = [];
    for (const id of ids.slice(0, 5)) {
      try {
        const meta = await client.files.retrieveMetadata(id);
        const res = await client.files.download(id);
        const name = (meta.filename ?? 'file').split(/[\\/]/).pop() || 'file';
        out.push({ name, bytes: new Uint8Array(await res.arrayBuffer()), type: meta.mime_type || 'application/octet-stream' });
      } catch {
        log('bot_file', 'download_failed');
      }
    }
    return out;
  }

  return async ({ user, history, text, private: priv, chat, tg }) => {
    const fullOn = !!full && !!user.full_control && priv; // 12-19 전체 권한 = 그 사람 + 1:1만
    const tools = [
      { type: 'advisor_20260301', name: 'advisor', model: ADVISOR, max_uses: 3 },
      { type: 'code_execution_20260120', name: 'code_execution' },
      ...READ_TOOLS,
      WEEKLY_TOOL, ...(user.guest ? [] : [PC_GET_TOOL, PC_UPLOAD_TOOL]), // 12-16 등록된 사람 누구나(단톡방 손님은 위클리만)
      ...(user.can_command ? COMMAND_TOOLS : []),
      ...(fullOn ? full!.tools : []),
    ];
    const messages: Msg[] = toMessages(history, text);
    const made: string[] = [];
    let container: string | undefined;
    const until = Date.now() + DEADLINE_MS;
    const tooLong = async () => ({ text: '생각이 너무 길어졌습니다. 질문을 나눠서 다시 보내 주세요.', files: await files(made) });
    for (let loop = 0; loop < MAX_LOOPS; loop++) {
      const left = until - Date.now();
      if (left < 10_000) return tooLong();
      let res: Resp;
      try {
        res = await client.beta.messages.create({
          model: EXECUTOR, max_tokens: 8000, thinking: { type: 'adaptive' }, betas: ['advisor-tool-2026-03-01'],
          system: system(user, riyadhToday(now()), fullOn), tools, messages, ...(container ? { container } : {}),
        } as never, { timeout: left, signal: AbortSignal.timeout(left) }) as unknown as Resp;
      } catch (e) {
        if (Date.now() >= until - 1000) return tooLong(); // 시간 다 씀 — 조용히 죽지 않고 답한다
        throw e;
      }
      container = res.container?.id ?? container;
      made.push(...fileIds(res.content));
      messages.push({ role: 'assistant', content: res.content });
      if (res.stop_reason === 'pause_turn') continue; // 서버 도구(advisor·코드 실행)가 길어 잠깐 멈춤 — 그대로 다시
      if (res.stop_reason !== 'tool_use') {
        const answer = textOf(res.content) || (res.stop_reason === 'refusal' ? '그 요청에는 답할 수 없습니다.' : '(답이 비었습니다)');
        return { text: answer, files: await files(made) };
      }
      const uses = res.content.filter((b) => b.type === 'tool_use');
      const cmd = uses.find((u) => isCommand(String(u.name)));
      if (cmd) return { text: textOf(res.content), pending: pendingFor(String(cmd.name), (cmd.input ?? {}) as Record<string, unknown>), files: await files(made) };
      const results: Block[] = [];
      for (const u of uses) {
        const name = String(u.name), input = (u.input ?? {}) as Record<string, unknown>;
        try {
          if (fullOn && full!.isChange(name)) {
            // 12-19: 바꾸는 도구 = 실행 안 하고 미리보기 → 성공하면 이 턴을 버튼 글로 끝낸다(한 턴에 미리보기 하나). 실패는 오류 글로 모델에게 돌려줘 고쳐 다시 부르게.
            const change = await full!.preview(user, name, input, chat, tg);
            return { text: textOf(res.content), change, files: await files(made) };
          }
          const out = JSON.stringify(await (fullOn && full!.tools.some((t) => t.name === name) ? full!.read : readTool)(user, name, input));
          results.push({ type: 'tool_result', tool_use_id: u.id, content: out.length > MAX_RESULT ? `${out.slice(0, MAX_RESULT)}…(잘림)` : out });
        } catch (e) {
          results.push({ type: 'tool_result', tool_use_id: u.id, is_error: true, content: `${errText(e)}${e instanceof HttpError && e.detail ? ` — ${e.detail}` : ''}` });
        }
      }
      messages.push({ role: 'user', content: results });
    }
    return tooLong();
  };
}
