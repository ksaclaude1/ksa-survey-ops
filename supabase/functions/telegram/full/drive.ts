// 12-19 비서 전체 권한 Drive(설계 §3·§6.6): drive_find(읽기) + drive_change(휴지통·꺼내기·옮기기·이름 바꾸기, 되돌리기 포함).
// 영구 삭제(remove·removeFolder)는 이 파일에서 절대 부르지 않는다 — 지우기는 휴지통(30일 안에 되살림)뿐.
// 되돌리기에 쓸 값(원래 부모·원래 이름)은 미리보기 때 meta로 읽어 detail.done에 둔다(bot_changes.detail은 실행 뒤엔 못 바꿔서).
import type { Storage } from '../../upload-session/drive.ts';
import { HttpError } from '../../upload-session/errors.ts';
import { ROOT } from '../../upload-session/paths.ts';
import type { ToolDef } from '../tools.ts';
import { PartialFailure, type KindOps } from './confirm.ts';

export type DriveItem = { id: string; path: string; size: number; files?: number; folder: boolean };
type Op = 'trash' | 'untrash' | 'move' | 'rename';
type Step = { id: string; op: Op; from_parent: string; old_name: string; to?: string; name?: string };
const OPS: readonly Op[] = ['trash', 'untrash', 'move', 'rename'];
const LABEL: Record<Op, string> = { trash: '휴지통 보내기', untrash: '휴지통에서 꺼내기', move: '옮기기', rename: '이름 바꾸기' };
const MAX_FIND = 100, MAX_IDS = 20, MAX_DEPTH = 8, MAX_TREES = 10; // ponytail: 폴더 크기 계산은 앞 10개만(listTree가 폴더마다 Drive를 훑어서)

export const DRIVE_FIND_TOOL: ToolDef = {
  name: 'drive_find',
  description: 'Drive에서 경로(예: 조사DB/20261218)·이름 일부·날짜로 파일·폴더를 찾는다(최대 100개). 이름 검색은 단어 앞부분이 맞아야 잡힌다(Drive name contains — 글자 중간 일부는 안 잡힘). path와 name·day를 같이 주면 그 폴더 밑에서만. 폴더면 안의 파일 수·크기. 바꾸기 전에 id를 얻는 용도',
  input_schema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '루트부터 폴더 경로(슬래시로 구분)' },
      name: { type: 'string', description: '이름에 들어간 글자' },
      day: { type: 'string', description: '날짜 글자(예: 20261218) — 이름에 들어간 것' },
    },
    required: [], additionalProperties: false,
  },
};

export const DRIVE_CHANGE_TOOL: ToolDef = {
  name: 'drive_change',
  description: 'Drive 파일·폴더를 휴지통에 보내기(trash)·꺼내기(untrash)·옮기기(move, to=폴더 id)·이름 바꾸기(rename, 하나씩). 영구 삭제는 없다. id는 drive_find로 먼저 얻는다. 사람이 [실행]을 눌러야 된다',
  input_schema: {
    type: 'object',
    properties: {
      op: { type: 'string', enum: [...OPS] },
      ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_IDS },
      to: { type: 'string', description: 'move: 옮겨 갈 폴더 id' },
      name: { type: 'string', description: 'rename: 새 이름' },
      reason: { type: 'string', description: '왜 하는지 한 줄' },
    },
    required: ['op', 'ids', 'reason'], additionalProperties: false,
  },
};

const bad = (why: string) => new HttpError(400, 'bad_request', why);
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const cause = (e: unknown) => (e instanceof HttpError ? `Drive ${e.status}` : '알 수 없는 오류');

// 루트 쪽으로 parents를 따라 올라가 경로를 만든다(최대 8단). 앱에 안 보이는 부모에서 멈춘다.
async function pathOf(storage: Storage, id: string, cache: Map<string, string>): Promise<string> {
  const names: string[] = [];
  let cur: string | undefined = id;
  for (let i = 0; i < MAX_DEPTH && cur; i++) {
    const hit = cache.get(cur);
    if (hit !== undefined) { names.push(hit); break; }
    const m = await storage.meta(cur);
    if (!m) break;
    names.push(m.name);
    cur = m.parents[0];
  }
  const path = names.reverse().join('/');
  cache.set(id, path);
  return path;
}

// id의 조상 중에 folder가 있나(자기 자신 포함, 최대 12단)
async function isUnder(storage: Storage, id: string, folder: string): Promise<boolean> {
  let cur: string | undefined = id;
  for (let i = 0; i < 12 && cur; i++) {
    if (cur === folder) return true;
    cur = (await storage.meta(cur))?.parents[0];
  }
  return false;
}

export async function driveFind(storage: Storage, input: { path?: string; name?: string; day?: string }): Promise<DriveItem[]> {
  for (const k of ['path', 'name', 'day'] as const) if (input[k] !== undefined && typeof input[k] !== 'string') throw bad(`${k}는 글자여야 합니다`);
  const path = str(input.path), name = str(input.name), day = str(input.day);
  if (!path && !name && !day) throw bad('path·name·day 중 하나는 있어야 합니다');
  const cache = new Map<string, string>();
  let ids: string[] = [];
  // 경로는 앱 루트(KSA_조사관리)부터 — 안 적었으면 붙인다. findPath가 시스템 폴더로 옮겨 간 폴더도 알아서 찾는다.
  const segs = path.split('/').map((s) => s.trim()).filter(Boolean);
  const under = segs.length ? await storage.findPath(segs[0] === ROOT ? segs : [ROOT, ...segs]) : null;
  if (name || day) {
    if (path && !under) return []; // 그 경로가 없으면 그 밑에서 찾을 것도 없다
    const hits = await storage.searchByName(name || day, MAX_FIND);
    ids = hits.filter((h) => !day || h.name.includes(day)).map((h) => h.id);
  } else if (under) {
    ids = [under];
  }
  const items: DriveItem[] = [];
  let trees = 0;
  for (const id of ids.slice(0, MAX_FIND)) {
    const m = await storage.meta(id);
    if (!m || m.trashed) continue;
    const p = await pathOf(storage, id, cache);
    if ((name || day) && under && !(await isUnder(storage, id, under))) continue; // path + 이름·날짜 = 그 폴더 밑에서만(폴더 id로 — 시스템 옮김에 안 흔들림)
    const item: DriveItem = { id, path: p, size: m.size, folder: m.folder };
    if (m.folder && trees++ < MAX_TREES) {
      const tree = await storage.listTree(id);
      item.files = tree.size;
      item.size = [...tree.values()].reduce((a, f) => a + f.size, 0);
    }
    items.push(item);
  }
  return items;
}

// 한 동작을 한다 / 그 반대 동작(되돌림·되돌리기용): trash↔untrash, move는 to↔from_parent, rename은 name↔old_name
async function apply(storage: Storage, s: Step): Promise<void> {
  if (s.op === 'trash') return storage.trash(s.id);
  if (s.op === 'untrash') return storage.untrash(s.id);
  if (s.op === 'move') return storage.move(s.id, s.from_parent, s.to!);
  return storage.rename(s.id, s.name!);
}
function invert(s: Step): Step {
  if (s.op === 'trash') return { ...s, op: 'untrash' };
  if (s.op === 'untrash') return { ...s, op: 'trash' };
  if (s.op === 'move') return { ...s, from_parent: s.to!, to: s.from_parent };
  return { ...s, name: s.old_name, old_name: s.name! };
}

// 지금 Drive가 step이 기대하는 모습(휴지통 여부·부모·이름)인지 — 아니면 아무것도 안 바꾸고 거절(미리보기 뒤 누가 바꿈).
async function verify(storage: Storage, steps: Step[]): Promise<void> {
  for (const s of steps) {
    const m = await storage.meta(s.id);
    if (!m) throw new HttpError(409, 'stale', `Drive에 이제 없는 항목입니다(${s.id}) — 다시 찾아 주세요`);
    if (m.trashed !== (s.op === 'untrash') || (m.parents[0] ?? '') !== s.from_parent || m.name !== s.old_name) {
      throw new HttpError(409, 'stale', `미리보기 뒤 Drive가 바뀌었습니다(${m.name}) — 다시 찾아 주세요`);
    }
  }
}

function stepsOf(done: unknown): Step[] {
  const ok = Array.isArray(done) && done.length > 0 && done.every((s) => s && typeof s === 'object' && OPS.includes((s as Step).op) && typeof (s as Step).id === 'string');
  if (!ok) throw new HttpError(500, 'not_found', '실행할 Drive 동작 기록이 없습니다');
  return done as Step[];
}

async function run(storage: Storage, steps: Step[]): Promise<void> {
  await verify(storage, steps);
  const applied: Step[] = [];
  for (let i = 0; i < steps.length; i++) {
    try {
      await apply(storage, steps[i]);
      applied.push(steps[i]);
    } catch (e) {
      let back = 0, stuck = 0;
      for (const s of [...applied].reverse()) {
        try { await apply(storage, invert(s)); back++; } catch { stuck++; }
      }
      const head = `${i + 1}번째 파일 ${LABEL[steps[i].op]} 실패(${cause(e)})`;
      const tail = applied.length === 0 ? '바뀐 것 없음'
        : `앞의 ${back}개 되돌림${stuck ? `, 되돌리지 못한 ${stuck}개` : ''}, 남은 ${steps.length - i - 1}개`;
      throw new PartialFailure(`${head} — ${tail}`);
    }
  }
}

async function describe(storage: Storage, steps: Step[]): Promise<string> {
  const cache = new Map<string, string>();
  const lines: string[] = [];
  for (const [i, s] of steps.entries()) {
    const at = `${i + 1}) ${LABEL[s.op]} — ${await pathOf(storage, s.id, cache)}`;
    lines.push(s.op === 'move' ? `${at} → ${await pathOf(storage, s.to!, cache)}` : s.op === 'rename' ? `${at} → ${s.name}` : at);
  }
  return lines.join('\n');
}

export function driveKind(storage: Storage): KindOps {
  return {
    async preview(_user, input) {
      const op = input.op as Op;
      if (!OPS.includes(op)) throw bad(`op는 ${OPS.join('·')} 중 하나여야 합니다`);
      const ids = input.ids;
      if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_IDS || ids.some((x) => typeof x !== 'string' || !x.trim())) throw bad(`ids는 id 글자의 배열(1~${MAX_IDS}개)이어야 합니다`);
      if (new Set(ids).size !== ids.length) throw bad('같은 id가 두 번 들어 있습니다');
      const reason = str(input.reason).slice(0, 200); // 12-19 최종 리뷰 M4: 모델이 준 글 — 요약·기록이 끝없이 길어지지 않게
      if (!reason) throw bad('reason(왜 하는지)이 필요합니다');
      let to = '', name = '';
      if (op === 'move') {
        to = str(input.to);
        const dest = to ? await storage.meta(to) : null;
        if (!dest || !dest.folder || dest.trashed) throw bad('to는 Drive에 있는 폴더 id여야 합니다');
      }
      if (op === 'rename') {
        name = str(input.name);
        if (ids.length !== 1) throw bad('이름 바꾸기는 한 번에 하나씩입니다');
        if (!name || /[\\/]/.test(name)) throw bad('name이 비었거나 / \\ 가 들어 있습니다');
      }
      const done: Step[] = [];
      for (const id of ids as string[]) {
        const m = await storage.meta(id);
        if (!m) throw bad(`Drive에 없는 id입니다: ${id}`);
        if (op === 'trash' && m.trashed) throw bad(`이미 휴지통에 있습니다: ${m.name}`);
        if (op === 'untrash' && !m.trashed) throw bad(`휴지통에 없습니다: ${m.name}`);
        if (op === 'move' && (m.trashed || m.parents.length !== 1)) throw bad(`옮길 수 없는 항목입니다(휴지통이거나 폴더가 하나가 아님): ${m.name}`);
        if (op === 'move' && (m.parents[0] === to || m.id === to)) throw bad(`이미 그 폴더에 있거나 자기 자신입니다: ${m.name}`);
        done.push({ id, op, from_parent: m.parents[0] ?? '', old_name: m.name, ...(op === 'move' ? { to } : {}), ...(op === 'rename' ? { name } : {}) });
      }
      return {
        kind: 'drive', summary: `Drive ${LABEL[op]} ${done.length}개 — ${reason}`,
        detail: { op, ids, to: to || undefined, name: name || undefined, reason, done },
        preview: { op, count: done.length }, text: await describe(storage, done), undoable: true,
      };
    },
    async execute(_user, change) {
      const steps = stepsOf(change.detail.done);
      await run(storage, steps);
      return change.kind === 'undo' ? `되돌렸습니다 — Drive ${steps.length}개` : `Drive ${LABEL[steps[0].op]} ${steps.length}개 했습니다`;
    },
    async undo(_user, change) {
      const steps = stepsOf(change.detail.done).map(invert).reverse();
      await verify(storage, steps); // 그 뒤에 Drive가 또 바뀌었으면 미리보기 단계에서 거절
      return {
        kind: 'undo', summary: `되돌리기 #${change.id} — Drive ${steps.length}개`,
        detail: { target: change.id, done: steps }, preview: { count: steps.length }, text: await describe(storage, steps), undoable: false,
      };
    },
  };
}
