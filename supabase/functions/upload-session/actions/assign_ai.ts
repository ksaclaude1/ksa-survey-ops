// 12-18 구역 자동 배분 지시(사용자 「A는 북쪽 위주로, D는 이번 주 빼 이런 거 — 지시만 api 쓰면 되잖아」): 관리자가 쓴 글을
// Claude가 조건(사람별 제외 기간 · 선호 방향)으로 바꿔 준다. 배분 계산은 화면(lib/assignweeks)이 그대로 한다 — 여기선 글 읽기만.
// 한 번에 몇 센트(한 달 5번 남짓). 키는 telegram 함수와 같은 ANTHROPIC_API_KEY(프로젝트 비밀값). 키·원문은 로그에 남기지 않는다.
import Anthropic from '@anthropic-ai/sdk';
import { HttpError } from '../errors.ts';
import type { AppCtx } from './app.ts';

export const MODEL = 'claude-opus-5-5';
export const DIRS = ['N', 'S', 'E', 'W', 'NE', 'NW', 'SE', 'SW', 'C'] as const;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TEXT = 1000;

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['people', 'unknown'],
  properties: {
    people: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'exclude', 'prefer'],
        properties: {
          name: { type: 'string' },
          exclude: {
            type: 'array',
            items: { type: 'object', additionalProperties: false, required: ['from', 'to'], properties: { from: { type: 'string' }, to: { type: 'string' } } },
          },
          prefer: { type: 'string', enum: ['', ...DIRS] },
        },
      },
    },
    unknown: { type: 'array', items: { type: 'string' } },
  },
} as const;

function system(today: string): string {
  return [
    '너는 사우디 도로 조사 구역 배분 도우미다. 관리자가 쓴 한국어 지시를 조건 JSON으로 바꾼다. 계산은 하지 않는다.',
    `오늘(리야드) ${today}. 주차는 화~토(일·월 휴무). 주어진 weeks 목록으로 「이번 주」「다음 주」「2주차」 같은 말을 날짜로 바꾼다.`,
    '조건은 두 가지뿐이다:',
    '- exclude: 그 사람을 그 기간(from~to, YYYY-MM-DD, 양 끝 포함) 배분에서 뺀다. 「빼」「쉼」「휴가」「안 나옴」. 기간 말이 없으면 배분 기간 전체(period).',
    '- prefer: 그 사람이 도시의 어느 쪽 구역 위주로 받을지 — N 북 · S 남 · E 동 · W 서 · NE 북동 · NW 북서 · SE 남동 · SW 남서 · C 가운데(시내). 없으면 "".',
    'people에는 지시에 나온 사람만, 이름은 people 목록의 이름 그대로 쓴다(성·호칭 없이 부르면 가장 맞는 이름). 목록에 없는 사람은 넣지 않는다.',
    '두 조건으로 담을 수 없는 지시(특정 바운더리·연장·순서 지정 등)나 누구인지 모를 사람은 unknown에 원문 그대로 짧게 넣는다. 추측해서 다른 조건으로 바꾸지 않는다.',
  ].join('\n');
}

type Want = { name: string; exclude: { from: string; to: string }[]; prefer: string };
export type Instr = { people: Want[]; unknown: string[] };

/** Claude 답을 믿지 않고 다시 거른다 — 목록 밖 이름·틀린 날짜·모르는 방향은 버리고 unknown으로. */
export function cleanInstr(raw: unknown, names: string[]): Instr {
  const o = (raw ?? {}) as { people?: unknown; unknown?: unknown };
  const unknown = Array.isArray(o.unknown) ? o.unknown.filter((s): s is string => typeof s === 'string').map((s) => s.slice(0, 200)).slice(0, 20) : [];
  const out = new Map<string, Want>();
  for (const p of Array.isArray(o.people) ? o.people.slice(0, 100) : []) {
    const name = typeof p?.name === 'string' ? p.name : '';
    if (!names.includes(name)) {
      if (name) unknown.push(`${name}(명단에 없음)`);
      continue;
    }
    const w: Want = out.get(name) ?? { name, exclude: [], prefer: '' };
    for (const e of Array.isArray(p.exclude) ? p.exclude : []) {
      if (DAY.test(e?.from) && DAY.test(e?.to) && e.from <= e.to) w.exclude.push({ from: e.from, to: e.to });
    }
    if ((DIRS as readonly string[]).includes(p.prefer)) w.prefer = p.prefer;
    out.set(name, w);
  }
  return { people: [...out.values()].filter((w) => w.exclude.length || w.prefer), unknown };
}

type Fetchy = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** 글 → 조건. ask는 시험에서 바꿔 끼운다(기본 = Anthropic API). */
export async function readInstr(
  key: string, fetchFn: Fetchy, input: { text: string; names: string[]; today: string; period: { from: string; to: string }; weeks: unknown[] },
): Promise<Instr> {
  const client = new Anthropic({ apiKey: key, fetch: fetchFn as never, maxRetries: 1 });
  const res = await client.messages.create({
    model: MODEL,
    max_tokens: 4000,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
    system: system(input.today),
    messages: [{ role: 'user', content: JSON.stringify({ people: input.names, period: input.period, weeks: input.weeks, 지시: input.text }) }],
  } as never, { timeout: 60_000 }) as unknown as { stop_reason: string | null; content: { type: string; text?: string }[] };
  if (res.stop_reason === 'refusal') throw new HttpError(422, 'ai_refused');
  const text = res.content.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new HttpError(502, 'ai_bad_answer');
  }
  return cleanInstr(raw, input.names);
}

export async function assignInstruct(ctx: AppCtx, body: Record<string, unknown>): Promise<Instr> {
  const me = await ctx.db.rpc<{ is_admin?: boolean }>('app_me', { p_actor: ctx.name });
  if (me?.is_admin !== true) throw new HttpError(403, 'forbidden');
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  const names = Array.isArray(body.names) ? body.names.filter((n): n is string => typeof n === 'string' && n.length <= 60) : [];
  const period = body.period as { from?: unknown; to?: unknown } | undefined;
  const weeks = Array.isArray(body.weeks) ? body.weeks.slice(0, 60) : [];
  const today = typeof body.today === 'string' && DAY.test(body.today) ? body.today : ctx.now.toISOString().slice(0, 10);
  if (!text || text.length > MAX_TEXT || !names.length || names.length > 60) throw new HttpError(400, 'bad_request');
  if (!DAY.test(String(period?.from)) || !DAY.test(String(period?.to))) throw new HttpError(400, 'bad_request');
  const key = ctx.env.ANTHROPIC_API_KEY;
  if (!key) throw new HttpError(503, 'ai_unavailable');
  try {
    return await readInstr(key, ctx.fetchFn as Fetchy, { text, names, today, period: { from: String(period!.from), to: String(period!.to) }, weeks });
  } catch (e) {
    if (e instanceof HttpError) throw e;
    ctx.log('assign_instruct', e instanceof Error ? e.name : 'error'); // 원문·키는 안 남김
    throw new HttpError(503, 'ai_unavailable');
  }
}
