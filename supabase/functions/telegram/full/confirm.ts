// 12-19 비서 전체 권한 확인 흐름(사용자 「전체 권한」): 바꾸는 도구는 실행하지 않고 미리보기(bot_changes)만 만든다 →
// 텔레그램 [실행]/[취소] 버튼을 사람이 누르면 그때 실행(10분 안, 한 번만). 종류(kind)별 동작은 registry에 도구 이름으로 등록한다.
import type { Db } from '../../upload-session/db.ts';
import { HttpError } from '../../upload-session/errors.ts';
import type { Logger } from '../../upload-session/google_token.ts';
import type { BotUser } from '../handler.ts';
import { errText, type ToolDef } from '../tools.ts';

export type ChangeKind = 'db' | 'web' | 'drive' | 'recipe' | 'github' | 'code_fix' | 'undo';
export type Change = { id: number; kind: ChangeKind; who: string; tg: string; chat: number; detail: Record<string, unknown>; preview: Record<string, unknown> };
export type ChangeRow = { seq: number; tbl: string; op: 'insert' | 'update' | 'delete'; pk: Record<string, unknown> | null; old_row: unknown; new_row: unknown };
export type Preview = { kind: ChangeKind; summary: string; detail: Record<string, unknown>; preview: Record<string, unknown>; text: string; undoable: boolean };
export type KindOps = {
  preview(user: BotUser, input: Record<string, unknown>): Promise<Preview>; // 실패 = throw(HttpError) → 모델에게 오류 글
  execute(user: BotUser, change: Change): Promise<string>; // 결과 글(한국어)
  undo?(user: BotUser, change: Change): Promise<Preview>; // 되돌리기 미리보기(kind 'undo', detail.target = 원래 change id)
};
export type FullTool = { def: ToolDef; read?: (user: BotUser, input: Record<string, unknown>) => Promise<unknown>; change?: KindOps };
export type Full = {
  tools(): ToolDef[];
  isChange(name: string): boolean;
  read(user: BotUser, name: string, input: Record<string, unknown>): Promise<unknown>;
  preview(user: BotUser, name: string, input: Record<string, unknown>, chat: number, tg: string): Promise<{ id: number; text: string }>;
  execute(user: BotUser, id: number, tg: string): Promise<string>;
  cancel(user: BotUser, id: number, tg: string): Promise<string>;
};

/** ops.execute가 중간에 실패했을 때 무엇이 되고 안 됐는지 알리는 오류 — text = 그 한국어 설명(예: 「일부 되돌림: Drive 2개 되돌림, 1개 못 되돌림」). 글은 「실패: 이유 · {text}」 */
export class PartialFailure extends Error {
  readonly text: string;
  constructor(text: string) {
    super(text);
    this.text = text;
    this.name = 'PartialFailure';
  }
}

export const MSG = {
  expired: '10분이 지나 취소됐습니다 — 다시 말씀해 주세요',
  gone: '이미 처리했습니다',
  forbidden: '권한이 없습니다',
  cancelled: '취소했습니다.',
};
const MAX_PREVIEW = 3900; // 텔레그램 글 4096자 안
const MAX_SUMMARY = 300; // 12-19 최종 리뷰 M4: 요약(모델이 준 이유가 들어감)이 길어도 끝줄 「되돌리기」가 잘리지 않게

export const CHANGE_UNDO_TOOL: ToolDef = {
  name: 'change_undo',
  description: '실행한 바꾸기 기록(change_id)을 되돌린다 — 되돌리기 미리보기를 만들고 사람이 [실행]을 눌러야 된다. 되돌리기 안 된다고 적힌 기록은 안 된다',
  input_schema: { type: 'object', properties: { change_id: { type: 'integer' } }, required: ['change_id'], additionalProperties: false },
};

/** 확인 글 = 요약 + 본문 + 끝줄 「되돌리기: 됨/안 됨」. 3900자 안 — 넘으면 줄 단위로 앞부분만 보이고 「…외 N개」(개수는 그대로 알린다). */
export function renderPreview(p: Preview): string {
  const head = `${p.summary.slice(0, MAX_SUMMARY)}\n\n`;
  const foot = `\n\n되돌리기: ${p.undoable ? '됨' : '안 됨'}`;
  const lines = p.text.split('\n');
  const budget = MAX_PREVIEW - head.length - foot.length - 20; // 「…외 N개」 자리
  const kept: string[] = [];
  let used = 0;
  for (const l of lines) {
    if (used + l.length + 1 > budget) break;
    kept.push(l);
    used += l.length + 1;
  }
  let body = kept.join('\n');
  if (kept.length < lines.length) {
    // 첫 줄부터 넘치면 그 줄을 잘라 보인다
    if (!kept.length) body = `${(lines[0] ?? '').slice(0, budget)}…`;
    body += `\n…외 ${lines.length - Math.max(kept.length, 1)}개`;
  }
  return `${head}${body}${foot}`.slice(0, MAX_PREVIEW);
}

type Row = { id: number | string; kind: ChangeKind; who: string; tg_id: string; chat: number | string; status?: string; detail?: Record<string, unknown>; preview?: Record<string, unknown> };
const toChange = (r: Row): Change => ({ id: Number(r.id), kind: r.kind, who: r.who, tg: r.tg_id, chat: Number(r.chat), detail: r.detail ?? {}, preview: r.preview ?? {} });
const why = (e: unknown) => `${errText(e)}${e instanceof HttpError && e.detail ? ` — ${e.detail}` : ''}`;

export function makeFull(db: Db, registry: Record<string, FullTool>, log: Logger): Full {
  const reg: Record<string, FullTool> = { ...registry };
  const opsOf = (tool: unknown) => (typeof tool === 'string' ? reg[tool]?.change : undefined);

  return {
    tools: () => [CHANGE_UNDO_TOOL, ...Object.values(reg).map((t) => t.def)],
    isChange: (name) => name === CHANGE_UNDO_TOOL.name || !!reg[name]?.change,
    async read(user, name, input) {
      const fn = reg[name]?.read;
      if (!fn) throw new HttpError(404, 'not_found');
      return fn(user, input);
    },
    async preview(user, name, input, chat, tg) {
      let p: Preview;
      let tool = name;
      let undoOf: number | null = null;
      if (name === CHANGE_UNDO_TOOL.name) {
        const cid = Number(input.change_id);
        if (!Number.isInteger(cid) || cid <= 0) throw new HttpError(400, 'bad_ops', 'change_id가 숫자가 아닙니다');
        const got = await db.rpc<{ change: Row } | null>('bot_change_get', { p_id: cid });
        const c = got?.change;
        if (!c) throw new HttpError(404, 'not_found', '그 번호의 기록이 없습니다');
        if (c.who !== user.name || c.status !== 'executed') throw new HttpError(400, 'bad_ops', '실행이 끝난 내 기록만 되돌릴 수 있습니다');
        tool = String(c.detail?._tool ?? '');
        const ops = opsOf(tool);
        if (!ops?.undo) throw new HttpError(400, 'bad_ops', '이 기록은 되돌리기가 없습니다');
        p = await ops.undo(user, toChange(c));
        undoOf = cid;
      } else {
        const ops = opsOf(name);
        if (!ops) throw new HttpError(404, 'not_found');
        p = await ops.preview(user, input);
      }
      const id = await db.rpc<number | string>('bot_change_create', {
        p_who: user.name, p_tg: tg, p_chat: chat, p_kind: p.kind, p_summary: p.summary,
        p_detail: { ...p.detail, _tool: tool }, p_preview: p.preview, p_undo_of: undoOf, // _tool = 실행할 때 어느 도구의 ops인지
      });
      return { id: Number(id), text: renderPreview(p) };
    },
    async execute(user, id, tg) {
      const r = await db.rpc<{ status: string; change?: Row }>('bot_change_take', { p_id: id, p_tg: tg });
      if (r.status === 'expired') return MSG.expired;
      if (r.status === 'forbidden') return MSG.forbidden;
      if (r.status !== 'ok' || !r.change) return MSG.gone;
      const c = toChange(r.change);
      let out: string;
      try {
        const ops = opsOf(c.detail._tool);
        if (!ops) throw new HttpError(500, 'not_found', '실행 방법을 찾지 못했습니다');
        out = await ops.execute(user, c);
      } catch (e) {
        log('bot_full', 'execute_failed', c.kind);
        const left = e instanceof PartialFailure ? e.text : '바뀐 것 없음';
        const msg = `${why(e)} · ${left}`;
        await db.rpc('bot_change_finish', { p_id: id, p_status: 'failed', p_result: msg }).catch(() => log('bot_full', 'finish_failed'));
        return `실패: ${msg}`;
      }
      // 기록 번호를 글에 넣는다 — 모델이 change_undo에 쓸 번호(버튼 글·대화 기록으로 간다)
      const shown = `${out} (기록 #${id})`;
      try {
        await db.rpc('bot_change_finish', { p_id: id, p_status: 'executed', p_result: out });
        if (c.kind === 'undo' && c.detail.target != null) {
          await db.rpc('bot_change_finish', { p_id: Number(c.detail.target), p_status: 'undone', p_result: `#${id}로 되돌림` });
        }
      } catch {
        log('bot_full', 'finish_failed');
        return `${shown}\n실행됨, 기록 저장 실패 #${id}`; // 바뀐 건 그대로 — 실패로 알리지 않는다
      }
      return shown;
    },
    async cancel(_user, id, tg) {
      return (await db.rpc<boolean>('bot_change_cancel', { p_id: id, p_tg: tg })) ? MSG.cancelled : MSG.gone;
    },
  };
}

export { why as changeErrText };
