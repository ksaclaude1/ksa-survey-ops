// 바운더리(링크 구간) 배분 — 순수 함수, DOM 없음. 설계서 §8.

/**
 * name이 담당 중인 status='진행중' 바운더리들의 남은 연장(carry_m) 합.
 * 바운더리 하나당 max(0, length_m - done_m).
 */
export function carryOf(boundaries, name) {
  let sum = 0;
  for (const b of boundaries) {
    if (b.assignee === name && b.status === '진행중') {
      sum += Math.max(0, b.length_m - b.done_m);
    }
  }
  return sum;
}

function isBetterTie(candidate, current) {
  if (candidate.days !== current.days) return candidate.days > current.days; // days 큰 사람
  return candidate.name < current.name; // 이름 오름차순
}

/**
 * 바운더리를 사람들에게 기간 비례로 배분한다.
 * days > 0인 사람만 대상(그 외는 결과에서도 제외). 대상이 없으면 Error('no_people').
 * 바운더리는 length_m 내림차순(동률이면 bid 오름차순)으로 정렬해 하나씩,
 * (carry_m + assigned_m + length_m) / days가 가장 작은 사람에게 배정한다.
 */
export function distribute(boundaries, people) {
  const active = people
    .filter((p) => p.days > 0)
    .map((p) => ({ name: p.name, days: p.days, carry_m: p.carry_m ?? 0, assigned_m: 0, count: 0 }));
  if (active.length === 0) throw new Error('no_people');

  const sorted = [...boundaries].sort((a, b) => {
    if (b.length_m !== a.length_m) return b.length_m - a.length_m;
    return a.bid < b.bid ? -1 : a.bid > b.bid ? 1 : 0;
  });

  const items = [];
  for (const boundary of sorted) {
    let best = active[0];
    let bestProjected = (best.carry_m + best.assigned_m + boundary.length_m) / best.days;
    for (let i = 1; i < active.length; i++) {
      const p = active[i];
      const projected = (p.carry_m + p.assigned_m + boundary.length_m) / p.days;
      if (projected < bestProjected || (projected === bestProjected && isBetterTie(p, best))) {
        best = p;
        bestProjected = projected;
      }
    }
    best.assigned_m += boundary.length_m;
    best.count += 1;
    items.push({ bid: boundary.bid, name: best.name });
  }

  const perPerson = active.map((p) => ({
    name: p.name,
    days: p.days,
    carry_m: p.carry_m,
    assigned_m: p.assigned_m,
    count: p.count,
    per_day_m: (p.carry_m + p.assigned_m) / p.days,
  }));

  return { items, perPerson };
}
