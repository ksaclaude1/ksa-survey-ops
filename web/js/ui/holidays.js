// 43차 관리자 [설정] '휴무일' 칸 — 요일 휴무 체크 7개(기본 일·월) + 지정 휴무일(날짜·짧은 메모 [추가], 줄마다 [삭제]).
// [휴무일 저장]이 따로 바로 저장한다(settings_set 'holidays' — 마감 시각 [저장]과 독립). 바꾼 값은 앞으로의 배분·화면 표시에만 쓰인다.
// 12-13(사용자 「휴무일도 도시마다 … 디폴트는 일,월로 냅두고 도시마다 따로」): [적용 범위] 모든 도시 기본 | 지금 도시만 따로.
// 도시는 [기본 따르기]가 켜져 있으면 기본 휴무(city_holidays_set value null), 끄면 그 도시 값. 대시보드 holidays = 그 도시 값.
import { el, button } from './dom.js';
import { call } from '../api.js';
import { apiErrorText } from './errors.js';
import { REFRESH_EVENT } from './dashboard.js';
import { holidaysOf, validHolidays, MAX_NOTE } from '../lib/holidays.js';

const LABELS = ['일', '월', '화', '수', '목', '금', '토'];

/** 칸의 값 → 저장할 값(요일 오름차순, 날짜 오름차순). 순수 — 테스트용. */
export function holidaysValue(weekly, dates) {
  return {
    weekly: [...new Set(weekly)].sort((a, b) => a - b),
    dates: [...dates].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0)).map((x) => ({ day: x.day, note: x.note })),
  };
}

/** 대시보드 응답 → {def: 모든 도시 기본, own: 이 도시 값 | null, cityId, cityName}. 옛 응답(holidays_default 없음)은 holidays가 기본. 순수. */
export function holidayScope(dash) {
  const def = validHolidays(dash?.holidays_default) ? dash.holidays_default : holidaysOf(dash);
  const own = validHolidays(dash?.holidays_city) ? dash.holidays_city : null;
  const cityId = Number.isInteger(dash?.city_id) ? dash.city_id : null;
  const cityName = (dash?.cities ?? []).find((c) => c.id === cityId)?.name ?? '';
  return { def, own, cityId, cityName };
}

/** 요일·지정일 편집기. save(value) = 저장 요청, follow = {checked} 이면 [기본 따르기] 체크(켜면 칸을 잠그고 null로 저장). */
function editor(init, save, saveLabel, follow = null) {
  const weekly = new Set(init.weekly);
  let dates = init.dates.map((x) => ({ ...x }));
  const box = el('div', 'holiday-editor');
  const inputs = [];

  const days = el('div', 'assign-weekdays');
  LABELS.forEach((label, i) => {
    const lab = el('label', 'assign-wd');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.id = `holiday-wd-${i}`;
    cb.checked = weekly.has(i);
    cb.addEventListener('change', () => (cb.checked ? weekly.add(i) : weekly.delete(i)));
    inputs.push(cb);
    lab.append(cb, document.createTextNode(label));
    days.append(lab);
  });

  const day = el('input');
  day.type = 'date';
  day.id = 'holiday-day';
  day.setAttribute('aria-label', '휴무일 날짜');
  const note = el('input');
  note.id = 'holiday-note';
  note.maxLength = MAX_NOTE;
  note.placeholder = '메모(선택)';
  note.setAttribute('aria-label', '휴무일 메모');
  const addRow = el('div', 'holiday-add');
  const list = el('ul', 'holiday-list');
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  const following = () => Boolean(follow?.checked);

  function paint() {
    list.replaceChildren(...holidaysValue([], dates).dates.map((x) => {
      const li = el('li', null, x.note ? `${x.day} · ${x.note}` : x.day);
      const del = button('삭제', () => {
        dates = dates.filter((d) => d.day !== x.day);
        paint();
      }, 'btn sm');
      del.disabled = following();
      li.append(del);
      return li;
    }));
  }

  const add = button('추가', () => {
    msg.textContent = '';
    if (!day.value) return void (msg.textContent = '날짜를 골라 주세요');
    if (dates.some((d) => d.day === day.value)) return void (msg.textContent = '이미 넣은 날짜입니다');
    dates.push({ day: day.value, note: note.value.trim() });
    day.value = '';
    note.value = '';
    paint();
  }, 'btn sm');
  inputs.push(day, note, add);
  addRow.append(day, note, add);

  function lock() {
    for (const x of inputs) x.disabled = following();
    paint();
  }

  const saveBtn = button(saveLabel, async () => {
    msg.textContent = '';
    const value = following() ? null : holidaysValue(weekly, dates);
    if (value && value.weekly.length === 7) return void (msg.textContent = '근무하는 요일이 하루는 있어야 합니다');
    if (value && !validHolidays(value)) return void (msg.textContent = '휴무일 값을 다시 확인해 주세요');
    saveBtn.disabled = true;
    try {
      await save(value);
      msg.textContent = '저장했습니다';
      document.dispatchEvent(new CustomEvent(REFRESH_EVENT));
    } catch (e) {
      msg.textContent = apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', bad_request: '휴무일 값을 다시 확인해 주세요' });
    } finally {
      saveBtn.disabled = false;
    }
  });

  follow?.addEventListener('change', lock);
  lock();
  box.append(days, addRow, list, saveBtn, msg);
  return box;
}

export function holidaysAdminField(dash) {
  const { def, own, cityId, cityName } = holidayScope(dash);
  const wrap = el('div', 'field holidays');
  wrap.append(el('label', null, '휴무일'));
  const body = el('div');

  const saveDefault = (value) => call('settings_set', { key: 'holidays', value }, { key: 'settings_set_holidays' });
  const saveCity = (value) => call('city_holidays_set', { city_id: cityId, value }, { key: 'city_holidays_set' });

  function show(scope) {
    if (scope !== 'city') {
      body.replaceChildren(editor(def, saveDefault, '휴무일 저장'),
        el('p', 'field-note', '따로 정하지 않은 도시는 모두 이 휴무일을 씁니다'));
      return;
    }
    const lab = el('label', 'holiday-follow');
    const follow = document.createElement('input');
    follow.type = 'checkbox';
    follow.id = 'holiday-follow';
    follow.checked = own === null;
    lab.append(follow, document.createTextNode(' 모든 도시 기본을 따르기'));
    body.replaceChildren(lab, editor(own ?? def, saveCity, `${cityName} 휴무일 저장`, follow));
  }

  if (cityId !== null) {
    const scope = el('select');
    scope.id = 'holiday-scope';
    scope.setAttribute('aria-label', '휴무일 적용 범위');
    scope.append(new Option('모든 도시 기본', 'default'), new Option(`${cityName}만 따로`, 'city'));
    scope.addEventListener('change', () => show(scope.value));
    wrap.append(scope);
  }
  show('default');
  wrap.append(body, el('p', 'field-note', '바꾸면 앞으로의 배분과 화면 표시에만 쓰입니다(지난 기록은 그대로)'));
  return wrap;
}
