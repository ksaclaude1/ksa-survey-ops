// 14차: [설정] 대화상자의 'Drive 폴더' 칸(관리자만) — 옮겨 가는 다섯 폴더가 지금 어디 있는지, 같은 이름이 여럿인지,
// [시스템 폴더 만들기](이미 있으면 꺼짐). 옮긴 뒤 확인도 여기서(docs/drive-folders.md).
import { el, button } from './dom.js';
import { call } from '../api.js';
import { apiErrorText } from './errors.js';

const PLACE = { system: '시스템 안', old: '예전 자리', elsewhere: '다른 곳', none: '없음' };

/** drive_folders 응답 → { system, lines, warnings, canMake } (DOM 없이). */
export function driveFoldersView(info) {
  const warnings = [];
  if (!info.root) warnings.push('Google Drive에 KSA_조사관리 폴더가 없습니다 — 관리자(개발자)에게 알려 주세요');
  if (info.systems > 1) warnings.push(`시스템 폴더가 ${info.systems}개입니다 — 폴더를 옮기지 말고 관리자(개발자)에게 알려 주세요`);
  for (const f of info.folders) {
    if (f.count > 1) warnings.push(`${f.name} 폴더가 ${f.count}개 보입니다 — 옮기지 말고 관리자(개발자)에게 알려 주세요`);
    if (f.place === 'elsewhere') warnings.push(`${f.name} 폴더가 앱이 만든 시스템 폴더 밖에 있습니다(손으로 만든 시스템 폴더?) — 앱이 만든 시스템 폴더로 옮겨 주세요`);
  }
  return {
    system: `시스템 폴더: ${info.systems ? `${info.systems}개` : '아직 없음'}`,
    lines: info.folders.map((f) => `${f.name}: ${PLACE[f.place] ?? f.place}`),
    warnings,
    canMake: info.root && info.systems === 0,
  };
}

/** [설정] 대화상자에 넣을 칸. */
export function driveFoldersField() {
  const wrap = el('div', 'field drive-folders');
  wrap.append(el('label', null, 'Drive 폴더'));
  const sys = el('p', 'field-note', 'Drive 폴더: 확인 중…');
  const list = el('ul', 'field-note');
  const warn = el('div');
  const msg = el('p', 'dlg-msg');
  msg.setAttribute('role', 'alert');
  const make = button('시스템 폴더 만들기', () => run('drive_folders_make_system'));
  make.style.display = 'none'; // .btn이 display를 정해 hidden이 안 먹는다
  wrap.append(sys, list, warn, make, msg);

  function show(info) {
    const v = driveFoldersView(info);
    sys.textContent = v.system;
    list.replaceChildren(...v.lines.map((t) => el('li', null, t)));
    warn.replaceChildren(...v.warnings.map((t) => el('p', 'dlg-msg drive-warn', t)));
    make.style.display = v.canMake ? '' : 'none';
  }
  async function run(action) {
    make.disabled = true;
    msg.textContent = '';
    try {
      show(await call(action));
    } catch (e) {
      msg.textContent = apiErrorText(e, { forbidden: '관리자만 할 수 있습니다', no_root: 'KSA_조사관리 폴더가 안 보여 만들지 않았습니다 — 관리자(개발자)에게 알려 주세요', fallback: 'Drive 폴더를 확인하지 못했습니다 — 다시 시도해 주세요' });
      sys.textContent = 'Drive 폴더: 정보를 못 읽었습니다';
    } finally {
      make.disabled = false;
    }
  }
  run('drive_folders');
  return wrap;
}
