// 12-16(사용자 「텔레그램에서 iwizard 업로드랑 병합 요청하면 내가 날짜랑 올릴 조사자 선택할 수 있게」): 버튼으로 고르기.
// iWizard = 날짜 ◀▶ + 그날 조사DB·영상조사DB 이름마다 ✅/⬜(업로더 요청 창과 같은 기본 — 조사DB의 일반 조사자만 체크, 현장 조사자·영상은 안 체크)
// ETC 병합 = 날짜 ◀▶(병합은 그날 올린 사람 전원 — 고르는 칸 없음, 누가 올렸는지만 보여 줌). 상태는 bot_pending.args에 둔다.
// N1 = 날짜 ◀▶만(_R 규칙은 업로더 기본 그대로).
// 위클리 캡처 = 날짜 ◀▶ + 도시 하나 + 메인도로·골목길(둘 다 가능) — 사용자 「위클리 캡쳐해서 보내」, 등록된 사람 누구나.
// 내 PC로 받기(pc_get, 12-16 사용자 「텔레그램으로 파일 저장 요청 → 업로더 받는 곳에」) = 무엇(ETC 병합본·통제정보·SHP·위클리) + 날짜
// (+ 위클리면 도시·종류, 관리자면 받을 PC). 폴더는 글로(/받기 D:\보고서) — 버튼으로는 못 적는다.
// 조사DB 올리기(pc_upload, 12-16 사용자 「텔레그램으로 조사db 업로드도 되게. 본인 컴퓨터에서만」) = 날짜만(14일 안) — 내 업로더가 [조사DB 올리기].
export const PICK_TOOLS = new Set(['iwizard_request', 'etc_merge_request', 'n1_request', 'weekly_shot', 'pc_get', 'pc_upload']);
export const PC_KINDS: [string, string][] = [['etc', 'ETC 병합본'], ['control', '통제정보'], ['shp', 'iWizard SHP'], ['weekly', '위클리 캡처']];

export type Cand = { names: string[]; videos: string[]; field: string[] };
export type Button = { text: string; callback_data: string };
export type View = { text: string; keyboard: Button[][] };
export type PickArgs = {
  day: string; names: string[]; videos: string[]; // 고른 것(runCommand가 그대로 쓴다)
  all_names: string[]; all_videos: string[]; field: string[]; msg?: number;
  cities?: { id: number; name: string }[]; city?: number; tabs?: string[]; // 위클리 캡처만
  kind?: string; target?: string; people?: string[]; folder?: string | null; // 내 PC로 받기만
  // 12-17 사용자 「채팅으로 받을지 컴퓨터로 받을지 선택 · 컴퓨터면 업로더 지정 폴더랑 내가 저장한 폴더」: to = 'chat' | 'pc',
  // folders = 고를 수 있는 내 폴더(저장한 것·/받기 D:\…로 적은 것), folder = 고른 것(null = 업로더 폴더, 항목별로 나눠 받음)
  to?: 'chat' | 'pc'; folders?: string[];
};

export function loadPc(cities: { id: number; name: string }[], me: string, people: string[], day: string,
                       want: { kind?: unknown; target?: unknown; folder?: unknown; city_id?: unknown; saved?: string | null }): PickArgs {
  const a = loadWeekly(cities, day, want.city_id);
  const all = [me, ...people.filter((n) => n !== me)];
  const typed = typeof want.folder === 'string' && want.folder.trim() ? want.folder.trim() : null;
  const folders = [...new Set([want.saved, typed].filter((f): f is string => !!f))];
  return { ...a, kind: PC_KINDS.some(([k]) => k === want.kind) ? String(want.kind) : 'etc', people: all,
    target: all.includes(String(want.target)) ? String(want.target) : me, folder: typed, folders, to: 'pc' };
}

export function loadWeekly(cities: { id: number; name: string }[], day: string, want?: unknown): PickArgs {
  const city = cities.find((c) => c.id === Number(want))?.id ?? cities[0]?.id;
  return { day, names: [], videos: [], all_names: [], all_videos: [], field: [], cities, city, tabs: ['main'] };
}

const shift = (day: string, d: number) => new Date(Date.parse(`${day}T00:00:00Z`) + d * 86_400_000).toISOString().slice(0, 10);

export async function load(cands: (day: string) => Promise<Cand>, day: string): Promise<PickArgs> {
  const c = await cands(day);
  const field = new Set(c.field);
  return { day, names: c.names.filter((n) => !field.has(n)), videos: [], all_names: c.names, all_videos: c.videos, field: c.field };
}

export function view(tool: string, a: PickArgs, today: string): View {
  const dayRow: Button[] = [
    { text: '◀ 전날', callback_data: 'k:d-' },
    { text: a.day, callback_data: 'k:nop' },
    ...(a.day < today ? [{ text: '다음날 ▶', callback_data: 'k:d+' }] : []),
  ];
  const end: Button[] = [{ text: '요청', callback_data: 'k:go' }, { text: '취소', callback_data: 'k:no' }];
  if (tool === 'pc_get') {
    const rows: Button[][] = [dayRow];
    const kinds = PC_KINDS.map(([k, l]) => ({ text: `${a.kind === k ? '🔘' : '⚪'} ${l}`, callback_data: `k:k${k}` }));
    rows.push(kinds.slice(0, 2), kinds.slice(2));
    if (a.kind === 'weekly') {
      const cityRow = (a.cities ?? []).map((c) => ({ text: `${c.id === a.city ? '🔘' : '⚪'} ${c.name}`, callback_data: `k:c${c.id}` }));
      for (let i = 0; i < cityRow.length; i += 3) rows.push(cityRow.slice(i, i + 3));
      rows.push([['main', '메인도로'], ['alley', '골목길']].map(([k, l]) => ({ text: `${a.tabs?.includes(k) ? '✅' : '⬜'} ${l}`, callback_data: `k:r${k}` })));
    }
    const chat = a.to === 'chat';
    rows.push([{ text: `${chat ? '🔘' : '⚪'} 💬 이 채팅으로`, callback_data: 'k:wc' }, { text: `${chat ? '⚪' : '🔘'} 🖥 PC로`, callback_data: 'k:wp' }]);
    const people = (a.people ?? []).map((n, i) => ({ text: `${n === a.target ? '🖥' : '⚪'} ${n}`, callback_data: `k:p${i}` }));
    if (!chat) {
      rows.push([{ text: `${a.folder ? '⚪' : '🔘'} 업로더 폴더(항목별)`, callback_data: 'k:f0' }]);
      (a.folders ?? []).forEach((f, i) => rows.push([{ text: `${a.folder === f ? '🔘' : '⚪'} 📁 ${f}`.slice(0, 60), callback_data: `k:f${i + 1}` }]));
      if (people.length > 1) for (let i = 0; i < people.length; i += 3) rows.push(people.slice(i, i + 3));
    }
    rows.push([{ text: '받기', callback_data: 'k:go' }, { text: '취소', callback_data: 'k:no' }]);
    const what = PC_KINDS.find(([k]) => k === a.kind)?.[1] ?? '';
    const extra = a.kind === 'weekly' ? `(${a.cities?.find((c) => c.id === a.city)?.name ?? ''} · ${(a.tabs ?? []).map((k) => (k === 'main' ? '메인도로' : '골목길')).join('·') || '없음'})` : '';
    const where = chat ? '이 채팅방(파일로)' : `${a.target} PC · ${a.folder ?? '업로더 폴더(항목별)'}`;
    const hint = !chat && !(a.folders ?? []).length ? '\n(내 폴더를 저장하려면: /받는폴더 D:\\경로)' : '';
    return { text: `받기 — 무엇·날짜·받을 곳을 고르고 [받기]\n${a.day} · ${what}${extra} → ${where}${hint}`, keyboard: rows };
  }
  if (tool === 'weekly_shot') {
    const cityRow = (a.cities ?? []).map((c) => ({ text: `${c.id === a.city ? '🔘' : '⚪'} ${c.name}`, callback_data: `k:c${c.id}` }));
    const rows: Button[][] = [dayRow];
    for (let i = 0; i < cityRow.length; i += 3) rows.push(cityRow.slice(i, i + 3));
    rows.push([['main', '메인도로'], ['alley', '골목길']].map(([k, l]) => ({ text: `${a.tabs?.includes(k) ? '✅' : '⬜'} ${l}`, callback_data: `k:r${k}` })));
    rows.push([{ text: '보내기', callback_data: 'k:go' }, { text: '취소', callback_data: 'k:no' }]);
    const city = a.cities?.find((c) => c.id === a.city)?.name ?? '도시 없음';
    const tabs = (a.tabs ?? []).map((k) => (k === 'main' ? '메인도로' : '골목길')).join('·') || '없음';
    return { text: `위클리 캡처 — 날짜·도시·종류를 고르고 [보내기](1~2분 뒤 사진)\n${a.day} · ${city} · ${tabs}`, keyboard: rows };
  }
  if (tool === 'pc_upload') {
    const back = a.day > shift(today, -14) ? [{ text: '◀ 전날', callback_data: 'k:d-' }] : [];
    return { text: `조사DB 올리기 — 날짜를 고르고 [올리기](내 PC 업로더가 올립니다)\n${a.day} · ${a.target ?? ''} PC`,
      keyboard: [[...back, dayRow[1], ...dayRow.slice(2)], [{ text: '올리기', callback_data: 'k:go' }, { text: '취소', callback_data: 'k:no' }]] };
  }
  if (tool === 'n1_request') return { text: `N1 업로드 요청 — 날짜를 고르고 [요청]\n${a.day}`, keyboard: [dayRow, end] };
  if (tool === 'etc_merge_request') {
    const who = a.all_names.length ? a.all_names.join(', ') : '아직 없음';
    return { text: `ETC 병합 요청 — 날짜를 고르고 [요청]\n${a.day} 조사DB 올린 사람: ${who}`, keyboard: [dayRow, end] };
  }
  const field = new Set(a.field);
  const items = [
    ...a.all_names.map((n, i) => ({ text: `${a.names.includes(n) ? '✅' : '⬜'} ${n}${field.has(n) ? '(현장)' : ''}`, callback_data: `k:t${i}` })),
    ...a.all_videos.map((n, i) => ({ text: `${a.videos.includes(n) ? '✅' : '⬜'} ${n}(영상)`, callback_data: `k:t${a.all_names.length + i}` })),
  ];
  const rows: Button[][] = [dayRow];
  for (let i = 0; i < items.length; i += 2) rows.push(items.slice(i, i + 2));
  rows.push(end);
  const picked = [...a.names, ...a.videos.map((v) => `${v}(영상)`)];
  const body = items.length ? `고른 사람: ${picked.join(', ') || '없음'}` : '그날 올린 조사DB·영상조사DB가 없습니다 — 날짜를 바꿔 보세요';
  return { text: `iWizard 업로드 요청 — 날짜와 올릴 조사자를 고르고 [요청]\n${a.day} · ${body}`, keyboard: rows };
}

/** 버튼 하나 → 바뀐 상태. go·no는 handler가 처리. 날짜를 바꾸면 그날 후보로 다시(기본 체크). */
export async function apply(cands: (day: string) => Promise<Cand>, a: PickArgs, data: string, today: string): Promise<PickArgs> {
  if (data === 'k:d-' || data === 'k:d+') {
    const day = shift(a.day, data === 'k:d-' ? -1 : 1);
    if (day > today || (a.target && !a.people && day < shift(today, -14))) return a; // 올리기는 14일 안
    if (a.cities) return { ...a, day }; // 위클리 = 후보 없이 날짜만
    return { ...(await load(cands, day)), msg: a.msg };
  }
  const c = /^k:c(\d+)$/.exec(data);
  if (c && a.cities?.some((x) => x.id === Number(c[1]))) return { ...a, city: Number(c[1]) };
  const k = /^k:k(etc|control|shp|weekly)$/.exec(data);
  if (k && a.people) return { ...a, kind: k[1] };
  if ((data === 'k:wc' || data === 'k:wp') && a.people) return { ...a, to: data === 'k:wc' ? 'chat' : 'pc' };
  const ff = /^k:f(\d+)$/.exec(data);
  if (ff && a.people) {
    const i = Number(ff[1]);
    if (i === 0) return { ...a, folder: null };
    if (a.folders?.[i - 1]) return { ...a, folder: a.folders[i - 1] };
    return a;
  }
  const pp = /^k:p(\d+)$/.exec(data);
  if (pp && a.people?.[Number(pp[1])]) return { ...a, target: a.people[Number(pp[1])] };
  const r = /^k:r(main|alley)$/.exec(data);
  if (r && a.cities) return { ...a, tabs: ['main', 'alley'].filter((k) => (k === r[1]) !== (a.tabs ?? []).includes(k)) };
  const m = /^k:t(\d+)$/.exec(data);
  if (!m) return a;
  const i = Number(m[1]);
  const flip = (list: string[], n: string) => (list.includes(n) ? list.filter((x) => x !== n) : [...list, n]);
  if (i < a.all_names.length) return { ...a, names: a.all_names.filter((n) => flip(a.names, a.all_names[i]).includes(n)) };
  const v = a.all_videos[i - a.all_names.length];
  return v === undefined ? a : { ...a, videos: a.all_videos.filter((n) => flip(a.videos, v).includes(n)) };
}
