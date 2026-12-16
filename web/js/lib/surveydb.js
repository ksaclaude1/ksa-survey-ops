// 69차 [조사DB 내려받기]: 오늘 제출 줄 조사자 고르기(기본 = 그날 '완료' = 올림, 없음·미완료는 안 고름) + 사람이 누른 것(덮어쓰기)은
// 사용자·도시·날짜마다 localStorage. 덮어쓰기가 없으면 매번 기본을 다시 계산하므로 새로 올린 사람은 저절로 골라진다(직접 끈 사람만 빼고).

export const pickKey = (me, cityId, day) => `ksa.surveyPick.${me}.${cityId}.${day}`;

/** 저장된 덮어쓰기 {이름: true|false} — 못 읽으면 {}. */
export function loadPicks(key, store = globalThis.localStorage) {
  try {
    const v = JSON.parse(store.getItem(key) ?? '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

export function savePicks(key, picks, store = globalThis.localStorage) {
  try {
    store.setItem(key, JSON.stringify(picks));
  } catch {}
}

const uploaded = (submissions, name) => submissions.some((s) => s.name === name && s.state === '완료');

/** 고른 조사자(명단 순) — 덮어쓰기가 있으면 그것, 없으면 그날 올렸는가. */
export function pickedNames(surveyors, submissions, picks) {
  return surveyors.filter((n) => (typeof picks[n] === 'boolean' ? picks[n] : uploaded(submissions, n)));
}

/** 버튼이 꺼지는 이유(켜지면 null). 올린 사람이 하나도 없으면 받을 파일이 없다. */
export function surveyDbBlock(picked, submissions) {
  if (picked.length === 0) return '조사자를 고르세요';
  if (!picked.some((n) => uploaded(submissions, n))) return '고른 조사자가 올린 조사DB가 없습니다';
  return null;
}

/** survey_db_list의 people → 받을 것 [{name, rel, size, path: '{YYYYMMDD}_{이름}(조사DB)/{rel}'}] — path = zip 안 폴더(116차 사용자
 * 「각 사용자 폴더명을 해당 날짜_이름(조사DB)」 예: 20261124_배준호(조사DB)). 서버에는 name·rel만 간다. */
export function surveyItems(people, day) {
  const d = String(day).replaceAll('-', '');
  return people.flatMap((p) => p.files.map((f) => ({ name: p.name, rel: f.rel, size: f.size, path: `${d}_${p.name}(조사DB)/${f.rel}` })));
}

/** '{도시}_조사DB_{YYYYMMDD}.zip'(도시 이름을 모르면 앞을 뺀다). */
export function surveyZipName(city, day) {
  return `${city ? `${city}_` : ''}조사DB_${day.replaceAll('-', '')}.zip`;
}
