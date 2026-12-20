// 화면 e2e: dev_server를 자식 프로세스로 띄우고 Edge(playwright-core, channel 'msedge')로 시나리오를 돈다.
//   node tests/e2e/smoke.mjs            # 전부
//   node tests/e2e/smoke.mjs login      # 이름에 'login'이 들어간 것만
//   SHOTS=1 node tests/e2e/smoke.mjs    # docs/ui/*.png 스크린샷도 다시 쓴다
// 작업마다 scenario(name, fn)을 더한다. fn(page)는 새 브라우저 컨텍스트(빈 localStorage)의 페이지를 받는다.
// 서버 상태(PGlite)는 한 번 실행 동안 시나리오끼리 이어진다 — 앞 시나리오가 바꾼 값에 기대지 말 것.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, copyFileSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { parseKsaTxt } from '../../web/js/lib/ksatxt.js';
import { km, pct, combinedKpi, overviewTotals, mmdd } from '../../web/js/lib/format.js';
import { DEFAULT_MAP_STYLE } from '../../web/js/lib/mapstyle.js';
import { isOffDay, holidaysOf } from '../../web/js/lib/holidays.js';
import { STALE_RUN_TEXT as STALE_TEXT, dailyCsv } from '../../web/js/ui/dashboard.js';
import { surveyorProgress } from '../../web/js/lib/reassign.js';
import { packLinks, defaultLinkClasses } from '../../web/js/lib/mapgeo.js';
import { readLinkShp, assignMainLists } from '../../web/js/lib/linkmatch.js';
import { openDbf } from '../../web/js/lib/shp.js';
import { readLineShp } from '../../web/js/lib/linkgroup.js';
import { dailyCounts, dailyLegend, linksLength } from '../../web/js/lib/mapdaily.js';
import { makeZip } from '../zipfixture.mjs';

const require = createRequire(new URL('../../supabase/functions/package.json', import.meta.url)); // Ruling R3
const { chromium } = require('playwright-core');

const BASE = `http://127.0.0.1:${Number(process.env.PORT) || 8787}/`; // PORT = dev_server와 같은 값
const SHOTS = fileURLToPath(new URL('../../docs/ui/', import.meta.url));
const scenarios = [];
const scenario = (name, fn) => scenarios.push({ name, fn });
// /api 요청 본문(JSON) — 업로드 조각(asset_chunk)은 같은 /api로 바이너리 본문을 보내 postDataJSON이 던진다. route 핸들러가
// 던지면 route.continue()가 안 불려 요청이 매달린다(25차 리뷰 M6) — 못 읽으면 {}.
const jsonBody = (req) => {
  try {
    return req.postDataJSON() ?? {};
  } catch {
    return {};
  }
};

// 1280px·390px 폭에서 가로 스크롤 없음 확인(항상) + 스크린샷 docs/ui/web-<name>-<폭>.png(SHOTS=1일 때만 —
// 추적되는 PNG를 매번 다시 쓰지 않게).
// page.screenshot()은 찍기 전에 폰트 로딩을 기다리는데, Pretendard를 CDN에서 받아 느릴 때가 있어
// "waiting for fonts to load"로 가끔 타임아웃났다(page.setDefaultTimeout(5000)이 기본이라 더 쉽게 걸림).
// document.fonts.ready를 먼저(최대 3초만) 기다려 보통은 이미 로딩이 끝난 상태로 만들고, 그래도 느릴 때를
// 위해 스크린샷 자체에 넉넉한 타임아웃 + 재시도를 둔다. (route()로 폰트 요청을 가로채 캐시하는 방법도 해
// 봤지만 — 모든 네트워크 요청에 핸들러가 끼어 타이밍이 바뀌어 전혀 무관한 assign_undo가 깨졌다. 네트워크
// 동작 자체는 그대로 두고 기다리는 시간만 늘리는 쪽이 더 안전하다.)
async function waitFontsReady(page) {
  await page.evaluate(() => Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 5000))])).catch(() => {});
}

async function shots(page, name) {
  const write = !!process.env.SHOTS;
  if (write) mkdirSync(SHOTS, { recursive: true });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.equal(over, 0, `${name} ${width}px 가로 스크롤`);
    if (!write) continue;
    const path = `${SHOTS}web-${name}-${width}.png`;
    let lastErr;
    for (let attempt = 0; attempt < 4; attempt++) {
      await waitFontsReady(page); // 재시도마다 다시 — 느릴 때 누적으로 더 기다리게
      try {
        await page.screenshot({ path, fullPage: true, timeout: 15_000 });
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e; // CDN 폰트가 느릴 때를 위해 최대 네 번
      }
    }
    if (lastErr) throw lastErr;
  }
}

// 39차 A2-1: 결과·오류 대화상자(notice) — 제목(aria-label)으로 찾아 본문 글(문단마다 한 줄)을 돌려주고 [확인]으로 닫는다.
async function closeNotice(page, title) {
  const dlg = page.locator(`dialog.notice[aria-label="${title}"]`);
  await dlg.waitFor();
  const text = (await dlg.locator('.dlg-body > .dlg-text, .dlg-body > a').allTextContents()).join('\n');
  await dlg.getByRole('button', { name: '확인' }).click();
  await dlg.waitFor({ state: 'detached' });
  return text;
}

// 49차: 카드 제목(.lab)으로 — '구분 없음 — 도시 총 연장 기준' 줄이 다른 카드에도 '총 연장' 글자를 넣는다.
// 61차: 카드 대신 진행률 고리 옆 숫자 둘(.kpi-fig '완료' · '총 연장') — 옛 이름 '조사 완료'는 '완료'로 읽는다.
const kpiCard = (page, lab) => page.locator('.kpi-fig').filter({ has: page.locator('.lab', { hasText: new RegExp(`^${lab === '조사 완료' ? '완료' : lab}$`) }) });
// 61차: 메인도로·RK4·골목길 줄은 고리 블록에 하나(줄마다 이름 .k · 완료 b.kd / 총 b.kt)
const kpiSplitBox = (page, scope = '.top') => page.locator(`${scope} .kpi-split`).first();
// 61차: 조사자마다 그날 줄(메인도로·RK4·골목길·주행)은 [날짜별 자세히] 안 — 닫혀 있으면 연다(펼친 채는 60초 새로고침에도 남는다)
async function openDoneDetail(page) {
  const d = page.locator('.done-today .done-detail');
  await d.waitFor();
  if (!(await d.evaluate((e) => e.open))) await d.locator('summary').click();
}

async function login(page, name, pin) {
  await page.goto(BASE);
  await page.getByLabel('이름').selectOption(name);
  await page.getByLabel('PIN').fill(pin);
  await page.getByRole('button', { name: '들어가기' }).click();
}

// 36차: 지도 칸 펼치기(조사자 기본 접힘) — 50차: 알약 [지도 ▸]은 지도가 나타날 자리 위(현황 표 머리줄 오른쪽 끝).
// 53차: [전체]는 지도가 맨 밑이라 알약도 그 자리 위 얇은 줄(.ov-map > .map-dock).
// 60차: 지도는 누구나 기본으로 보인다(지도 중심) — 최소화해 둔 사람만 알약 [지도 ▸](무대 맨 위 .stage > .map-dock)을 누른다.
async function openMap(p) {
  await p.locator('.stage').waitFor();
  const pill = p.locator('.stage > .map-dock').getByRole('button', { name: '지도 펼치기' });
  if (await pill.isVisible()) await pill.click();
  else await p.locator('#map-panel').waitFor();
}

// 41차: [로그아웃]은 사이드바 아래 — 좁은 폭(<1024)에선 서랍 안이라 [메뉴]로 먼저 연다.
// 41차: 지도 도구(레이어·RK·이름 크기·링크 SHP·지도 설정·[링크 보기]·안내)는 [레이어·설정] 팝오버 안 — 닫혀 있으면 연다
// (열린 채는 지도 카드에 남는다 — 60초 새로고침에도. 페이지를 다시 읽으면 닫힌다).
async function mapTools(page) {
  const btn = page.locator('.map-card').getByRole('button', { name: '레이어·설정' });
  await btn.waitFor();
  if ((await btn.getAttribute('aria-expanded')) !== 'true') await btn.click();
  return page.locator('.map-layers');
}

// 60차 Amendment 3: 바운더리 선 칸은 팝오버가 아니라 [지도 설정](관리자) · [바운더리 선 설정](그 밖) 대화상자의 '바운더리 선' 구역
async function strokeRow(page) {
  const dlg = page.locator('dialog.map-style-dlg[open]');
  if (!(await dlg.count())) {
    const tools = await mapTools(page);
    const admin = tools.getByRole('button', { name: '지도 설정' });
    await ((await admin.isVisible()) ? admin : tools.getByRole('button', { name: '바운더리 선 설정' })).click();
  }
  return dlg.locator('.map-stroke-row');
}

async function sideClick(page, name) {
  await page.locator('#app-side').waitFor({ state: 'attached' }); // 로그인 직후 — 헤더가 그려진 뒤에 폭을 본다
  const menu = page.getByRole('button', { name: '메뉴' });
  if (await menu.isVisible()) await menu.click();
  await page.locator('#app-side').getByRole('button', { name, exact: true }).click();
}
const logout = (page) => sideClick(page, '로그아웃');

// 6차 A: 숨은 소유자 admin(dev_server 시드, PIN 9999 — 테스트 값) — 이름 목록에 없어 [admin 로그인]으로 PIN만.
async function loginAdmin(page, pin = '9999') {
  await page.goto(BASE);
  await page.getByLabel('이름').waitFor(); // 보통 화면이 먼저 그려진다
  await page.getByRole('button', { name: 'admin 로그인' }).click();
  await page.getByLabel('admin PIN (숫자 1~6자리)').fill(pin);
  await page.getByRole('button', { name: '들어가기' }).click();
}

// ---- Task 14 ----
scenario('login_wrong_pin_message', async (page) => {
  await login(page, '김봉근', '9999');
  await page.getByRole('alert').getByText('PIN이 맞지 않습니다.').waitFor();
  assert.equal(await page.getByLabel('PIN').inputValue(), '');
  assert.equal(await page.evaluate(() => localStorage.getItem('ksa_token')), null);
});

scenario('login_ok_shows_name', async (page) => {
  await login(page, '배준호', '0000');
  await page.locator('#app-header .who-name', { hasText: '배준호' }).waitFor({ state: 'attached' });
  assert.ok(await page.evaluate(() => localStorage.getItem('ksa_token')));
  await page.reload(); // 토큰이 남아 있으면 로그인 화면 없이 바로
  await page.locator('#app-header .who-name', { hasText: '배준호' }).waitFor({ state: 'attached' });
  assert.equal(await page.getByLabel('PIN').count(), 0);
});

scenario('login_screen_shots', async (page) => {
  await page.goto(BASE);
  await page.getByLabel('이름').selectOption('김봉근');
  await shots(page, '14-login');
});

// ---- Task 15 ----
// 각 시나리오가 테스트 전용 API로 자기 상태를 직접 만든다 — 다른 시나리오가 뭘 했는지에 기대지 않는다
// (파일 상단 규칙). seed: 김봉근 완료(rst 2)·이광수 완료인데 rst 0개('rst 없음' 경고용, 아무도 건드리지
// 않는다)·배준호 미완료. 배준호만 skip_today 대상으로 쓰므로 그 시나리오들은 먼저 __test_reset_submission으로
// 되돌리거나, 바로 skip_today를 불러 원하는 상태로 맞춘다.
async function apiCall(request, action, data, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await request.post(`${BASE}api`, { headers, data: { ...data, action } });
  return res.json();
}

function resetSubmission(request, name) {
  return apiCall(request, '__test_reset_submission', { name }); // 실제 app_* 액션엔 없는 테스트 전용 훅
}

async function markDone(request, name, pin) {
  const { token } = await apiCall(request, 'login', { name, pin });
  await apiCall(request, 'skip_today', {}, token);
}

scenario('header_admin_badge', async (page) => {
  await login(page, '배준호', '0000');
  await page.locator('#app-header').getByText('관리자', { exact: true }).waitFor();

  await logout(page);
  await login(page, '김봉근', '1111');
  assert.equal(await page.locator('#app-header').getByText('관리자', { exact: true }).count(), 0);
});

scenario('submission_labels_only_done_or_not', async (page) => {
  await resetSubmission(page.request, '배준호'); // 이 시나리오는 미완료 배지가 있어야 한다
  await login(page, '배준호', '0000');
  const today = page.locator('.today');
  // 12-20 네 칸: 완료·미완료는 칸이 말한다(배지에 글자 없음)
  await today.getByRole('group', { name: '조사 미완료', exact: true }).locator('.pill.wait', { hasText: '배준호' }).waitFor();
  await today.getByRole('group', { name: '조사 완료', exact: true }).locator('.pill.ok', { hasText: '김봉근' }).waitFor();
  assert.equal(await today.locator('.pill', { hasText: /완료/ }).count(), 0);
  await today.getByRole('group', { name: '영상 조사 완료', exact: true }).waitFor();
  await today.locator('.pill.ok', { hasText: '이광수' }).getByText('rst 없음').waitFor(); // rst_files=0 경고
  assert.equal(await today.locator('.pill', { hasText: /\d/ }).count(), 0); // 배지에 개수 없음(관리자 'n명 남음'은 별개)
});

scenario('skip_today_then_hidden', async (page) => {
  await resetSubmission(page.request, '배준호'); // 이 시나리오의 전제: 아직 미완료
  await login(page, '배준호', '0000'); // 배준호도 조사자
  const today = page.locator('.today');
  await today.getByText('1명 남음').waitFor(); // 전원 완료가 아니라 아직 [내려받기] 없음
  await today.getByRole('button', { name: '오늘 조사 없음' }).click();
  await today.getByRole('button', { name: '확인' }).click();
  await today.getByRole('button', { name: '오늘 조사 없음' }).waitFor({ state: 'detached' });
  await today.locator('.pill.ok', { hasText: '배준호' }).waitFor(); // 본인도 이제 완료
  // 제출 뒤엔 [조사DB 올리기]·[오늘 조사 없음] 대신 상태 + [조사DB 수정]만
  await today.getByText('오늘 조사 없음', { exact: true }).waitFor();
  await today.getByRole('link', { name: '조사DB 수정' }).waitFor();
  assert.equal(await today.getByRole('link', { name: '조사DB 올리기' }).count(), 0);
});

// 96차: 내려받기는 버튼 하나(누구나, 103차: [조사 DB 내려받기] — [다음 날] 옆) — 누르면 대화상자(모달): 조사DB·ETC·공사정보 체크 + 날짜(오늘) 바로 옆 [받기]. 업로더 [내려받기] 링크는 없앰.
scenario('download_button_only_when_all_done', async (page) => {
  await markDone(page.request, '배준호', '0000'); // 전원 완료/없음으로 직접 맞춘다 — 다른 시나리오에 안 기댐
  await login(page, '배준호', '0000');
  const today = page.locator('.today');
  const toggle = today.getByRole('button', { name: '조사 DB 내려받기', exact: true });
  await toggle.waitFor();
  assert.equal(await today.getByRole('link', { name: '내려받기' }).count(), 0);
  assert.equal(await today.getByText(/\d+명 남음/).count(), 0); // 전원 제출
  await toggle.click();
  const pop = page.locator('dialog.dl-dialog');
  await pop.waitFor();
  assert.equal(await pop.evaluate((d) => d.open && d.matches(':modal')), true);
  for (const k of ['조사DB', 'ETC', '공사정보']) assert.equal(await pop.getByLabel(k).isChecked(), true);
  assert.equal(await pop.getByLabel('내려받을 날짜').inputValue(), riyadhDay());
  // 날짜와 [받기]가 바로 옆
  const [d, g] = await Promise.all([pop.getByLabel('내려받을 날짜').boundingBox(), pop.getByRole('button', { name: '받기' }).boundingBox()]);
  assert.ok(g.x - (d.x + d.width) < 16 && Math.abs(g.y - d.y) < 12);
  // 103차: [다음 날] 바로 옆, 같은 크기
  const [tb, nb] = await Promise.all([toggle.boundingBox(), today.getByRole('button', { name: '다음 날' }).boundingBox()]);
  assert.ok(tb.x - (nb.x + nb.width) >= 0 && tb.x - (nb.x + nb.width) < 16 && Math.abs(tb.y - nb.y) < 2 && Math.abs(tb.height - nb.height) < 1, JSON.stringify([tb, nb]));
  await shots(page, 'b96-download-menu');
  // 받을 것을 다 끄면 [받기] 꺼짐
  for (const k of ['조사DB', 'ETC', '공사정보']) await pop.getByLabel(k).uncheck();
  assert.equal(await pop.getByRole('button', { name: '받기' }).isDisabled(), true);
  for (const k of ['조사DB', 'ETC', '공사정보']) await pop.getByLabel(k).check();
  await pop.getByRole('button', { name: '닫기' }).click();
  await pop.waitFor({ state: 'detached' });

  await logout(page);
  await login(page, '김봉근', '1111'); // 관리자 아님 — 'n명 남음'은 안 보이고 [내려받기]는 보인다
  assert.equal(await today.getByText(/\d+명 남음/).count(), 0);
  await today.getByRole('button', { name: '조사 DB 내려받기', exact: true }).waitFor();
});

// ---- 30차 [ETC 내려받기]: 오늘 병합 상태 → 버튼·안내(조사자·관리자), 완료면 받기, 관리자 [다시 병합] ----
const etcSet = (request, data) => apiCall(request, '__test_etc_merge', data); // 테스트 전용 훅(dev엔 러너가 없다)
const riyadhDay = () => new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);

// 96차: ETC·공사정보 받기는 맨 오른쪽 [내려받기]에서 — 받을 것만 체크하고 [받기]
async function dlOnly(page, kinds) {
  const pop = page.locator('dialog.dl-dialog');
  await page.locator('.today').getByRole('button', { name: '조사 DB 내려받기', exact: true }).click();
  await pop.waitFor();
  for (const k of ['조사DB', 'ETC', '공사정보']) await pop.getByLabel(k).setChecked(kinds.includes(k));
  return pop.getByRole('button', { name: '받기' });
}

scenario('etc_download_button_states', async (page) => {
  const today = page.locator('.today');
  try {
    await etcSet(page.request, { status: null });
    await login(page, '김봉근', '1111');
    await today.getByText('ETC 병합 대기 중').waitFor();
    assert.equal(await today.getByRole('button', { name: 'ETC 내려받기' }).count(), 0); // 96차: [내려받기] 하나로 합침
    assert.equal(await today.getByRole('button', { name: 'ETC 병합' }).count(), 0); // 조사자는 없음
    await (await dlOnly(page, ['ETC'])).click();
    assert.equal(await closeNotice(page, '일부를 받지 못했습니다'), `${riyadhDay()} — ETC — 아직 병합 전입니다`);

    await etcSet(page.request, { status: '실패', error: 'merge core 실패' });
    await page.reload();
    await today.getByText('병합 실패 — 관리자에게 알려 주세요').waitFor();

    await etcSet(page.request, { status: '없음' });
    await page.reload();
    await today.getByText('오늘 ETC 없음').waitFor();

    await etcSet(page.request, { status: '완료', files: 2, bytes: [7, 0, 255, 1] });
    await page.reload();
    await today.getByText('2명 병합').waitFor(); // 리뷰 m4
    await today.getByText('ETC 병합 대기 중').waitFor({ state: 'detached' }).catch(() => {});
    const go = await dlOnly(page, ['ETC']);
    const [dl] = await Promise.all([page.waitForEvent('download'), go.click()]);
    // 119차: YYYYMMDD_ETC.zip 안에 YYYYMMDD_ETC/etc.db
    const etcDir = `${riyadhDay().replaceAll('-', '')}_ETC`;
    assert.equal(dl.suggestedFilename(), `${etcDir}.zip`);
    assert.ok((await drivePaths(page.request)).includes(`KSA_조사관리/ETC/ETC_병합/${etcDir}/etc.db`));
    const etcZip = readZipEntries(readFileSync(await dl.path()), true);
    assert.deepEqual([...etcZip.keys()], [`${etcDir}/etc.db`]);
    assert.deepEqual([...etcZip.get(`${etcDir}/etc.db`)], [7, 0, 255, 1]);
    // 96차: 공사정보 = 고른 날의 그날 파일 — 아직 없으면(dev엔 러너가 없다) 안내
    await (await dlOnly(page, ['공사정보'])).click();
    assert.equal(await closeNotice(page, '일부를 받지 못했습니다'), `${riyadhDay()} — 공사정보 — 그날 파일이 없습니다(그날 ETC 병합이 끝난 뒤 생깁니다)`);
    await shots(page, 'etc-download');

    // 관리자: 실패면 [다시 병합] → 대기로(가짜 GitHub는 받기만) → 버튼 꺼짐·[다시 병합] 사라짐
    await etcSet(page.request, { status: '실패', error: 'merge core 실패' });
    await logout(page);
    await login(page, '배준호', '0000');
    await today.getByText('병합 실패 — merge core 실패', { exact: true }).waitFor(); // 리뷰 m7: 글자로
    await today.getByRole('button', { name: 'ETC 병합' }).click();
    assert.equal(await closeNotice(page, '요청했습니다'), '병합을 요청했습니다'); // 39차: 대화상자
    await today.getByText('ETC 병합 대기 중').waitFor();
    assert.equal(await today.getByRole('button', { name: 'ETC 병합' }).count(), 0);
  } finally {
    await etcSet(page.request, { status: null });
  }
});

// 리뷰 m11: [설정] 'ETC 시작 기준 DB 올리기' → Drive ETC/ETC_병합/기준/ETC_start_base.db(이름 고정), 줄이 크기로 바뀜.
scenario('etc_base_admin_upload', async (page) => {
  const dir = mkdtempSync(join(tmpdir(), 'ksa-etcbase-'));
  const path = join(dir, '내 기준.db');
  writeFileSync(path, randomBytes(300_000));
  try {
    await loginAdmin(page);
    await sideClick(page, '설정');
    const dlg = page.locator('dialog.dlg');
    await dlg.getByText('ETC 시작 기준: 없음 — 첫날은 그날 첫 파일이 기준').waitFor();
    await dlg.locator('#settings-etc-base').setInputFiles(path);
    await dlg.getByText(/^ETC 시작 기준: 0\.3 MB · \d{4}-\d{2}-\d{2}$/).waitFor({ timeout: 20_000 });
    assert.ok((await drivePaths(page.request)).includes('KSA_조사관리/ETC/ETC_병합/기준/ETC_start_base.db'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 32차: [설정] → 이전 ETC 들여오기 — 2일 × 2파일 픽스처 폴더(+ ETC 아닌 파일) → 미리보기 → 들여오기 → 날짜 폴더에 놓임 → 병합 요청 한 번(from~to,
// 두 날 다 '대기'). 같은 폴더를 다시 고르면 전부 "이미 있음(같은 파일)"이고 병합을 다시 요청하지 않는다. B32_SHOT=<png>면 미리보기 대화상자를 찍는다.
scenario('etc_import_admin', async (page) => {
  const dir = mkdtempSync(join(tmpdir(), 'ksa-etcimp-'));
  const root = join(dir, 'ETC');
  for (const [d, names] of [['20261001', ['김봉근', '외부인']], ['20261002', ['김봉근', 'USMAN']]]) {
    mkdirSync(join(root, `${d}_ETC`), { recursive: true });
    for (const n of names) writeFileSync(join(root, `${d}_ETC`, `${d}_${n}_etc.db`), randomBytes(5_000));
  }
  writeFileSync(join(root, '20261001_ETC', 'memo.txt'), 'x');
  try {
    await loginAdmin(page);
    await sideClick(page, '설정');
    await page.locator('dialog.dlg').getByRole('button', { name: '이전 ETC 들여오기' }).click();
    const dlg = page.locator('dialog.dlg', { has: page.locator('#etc-imp-title') });
    await dlg.locator('#etc-imp-dir').setInputFiles(root);
    await dlg.getByText('2일 · 파일 4개 — 새로 올릴 것 4개').waitFor({ timeout: 20_000 });
    const row = (d) => dlg.locator(`tr[data-day="${d}"]`);
    assert.equal(await row('2026-10-01').locator('td').nth(1).textContent(), '2');
    assert.match(await row('2026-10-01').locator('td').nth(2).textContent(), /김봉근, 외부인 \(등록 안 된 이름\)/);
    assert.equal(await row('2026-10-02').locator('td').nth(3).textContent(), '새로 올림 2');
    await dlg.getByText('ETC가 아닌 파일 1개는 건너뜀').waitFor();
    if (process.env.B32_SHOT) {
      await waitFontsReady(page);
      await dlg.screenshot({ path: process.env.B32_SHOT, timeout: 30_000 });
    }
    await dlg.getByRole('button', { name: '들여오기', exact: true }).click();
    await dlg.getByText('2일치를 올렸습니다 — 2026-10-01부터 2일 병합을 요청했습니다').waitFor({ timeout: 30_000 });
    assert.equal(await row('2026-10-02').locator('.etc-imp-merge').textContent(), '병합 대기');
    const paths = await drivePaths(page.request);
    for (const p of ['20261001_ETC/20261001_김봉근_etc.db', '20261001_ETC/20261001_외부인_etc.db', '20261002_ETC/20261002_김봉근_etc.db',
      '20261002_ETC/20261002_USMAN_etc.db']) assert.ok(paths.includes(`KSA_조사관리/ETC/${p}`), p);
    assert.ok(!paths.some((p) => p.endsWith('memo.txt')));
    const gh = await apiCall(page.request, '__test_github_dispatches', {});
    assert.deepEqual(gh.dispatches.filter((x) => x.client_payload?.from), [{ event_type: 'etc_merge', client_payload: { from: '2026-10-01', to: '2026-10-02' } }]);
    assert.deepEqual(gh.etc_merges.filter((r) => r.day.startsWith('2026-10')), [{ day: '2026-10-01', status: '대기' }, { day: '2026-10-02', status: '대기' }]);

    // 같은 폴더를 다시: 전부 같은 파일 → 올릴 것 없음, 병합 요청도 다시 안 함(이미 대기)
    await dlg.locator('#etc-imp-dir').setInputFiles(root);
    await dlg.getByText('2일 · 파일 4개 — 새로 올릴 것 0개').waitFor({ timeout: 20_000 });
    assert.equal(await row('2026-10-01').locator('td').nth(3).textContent(), '이미 있음(같은 파일) 2');
    await dlg.getByRole('button', { name: '들여오기', exact: true }).click();
    await dlg.getByText('새로 올린 파일이 없어 병합을 요청하지 않았습니다').waitFor();
    assert.equal((await apiCall(page.request, '__test_github_dispatches', {})).dispatches.filter((x) => x.client_payload?.from).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 34차 [통제정보 내려받기]: 상태별 버튼(없음·PAR 만료·완료) → 받기(최신·날짜 골라), [설정] 통제정보(OCI) PAR 저장(가림)·[지금 받기] ----
// B34_SHOT=<폴더>면 버튼 줄과 [설정] 칸을 찍는다(보고서용).
const ciSet = (request, data) => apiCall(request, '__test_control_info', data); // 테스트 전용 훅(dev엔 러너가 없다)
const CI_PAR = 'https://ns1.objectstorage.me-jeddah-1.oci.customer-oci.com/p/E2E_TOKEN_secret-1/n/ns1/b/prod_partner_common/o/';

// 42차: 폴더 저장이 안 되는 브라우저(Firefox·Safari 흉내)도 같은 길 — zip 그대로 다운로드 폴더로. 고르기 창 0번은 control_info_zip_download_no_picker.
scenario('control_info_download_button', async (page) => {
  await page.addInitScript(() => Object.defineProperty(window, 'showDirectoryPicker', { value: undefined, configurable: true }));
  const today = page.locator('.today');
  const ciBtn = () => today.getByRole('button', { name: '통제정보 내려받기' });
  const day = riyadhDay();
  try {
    await ciSet(page.request, { days: [], run: null });
    await login(page, '김봉근', '1111');
    await today.getByText('아직 받은 통제정보가 없습니다').waitFor();
    assert.equal(await ciBtn().isDisabled(), true);

    await ciSet(page.request, { days: [], run: { status: '실패', error: 'PAR 만료' } });
    await page.reload();
    await today.getByText('PAR 만료 — 관리자에게 알려 주세요').waitFor();
    assert.equal(await ciBtn().isDisabled(), true);

    await ciSet(page.request, { days: [{ day, count: 1234, bytes: [80, 75, 3, 4, 9] }, { day: '2026-11-01', count: 3, bytes: [80, 75, 1] }], run: { status: '완료' } });
    await page.reload();
    await today.getByText(`통제구간 1,234건 · ${day} 기준`).waitFor();
    assert.equal(await ciBtn().isDisabled(), false);
    if (process.env.B34_SHOT) {
      await waitFontsReady(page);
      await today.screenshot({ path: join(process.env.B34_SHOT, 'b34-button.png'), timeout: 30_000 });
    }
    const [dl] = await Promise.all([page.waitForEvent('download'), ciBtn().click()]);
    assert.equal(dl.suggestedFilename(), `테스트시_통제구간_${day.replaceAll('-', '')}.zip`); // 42차: Drive 이름(_공사구간_)과 상관없이
    assert.deepEqual([...readFileSync(await dl.path())], [80, 75, 3, 4, 9]);
    assert.equal(await closeNotice(page, '저장했습니다'), `통제구간 1,234건 · ${day} 기준 — 다운로드 폴더에 zip으로 받았습니다`);

    await today.getByLabel('통제정보 날짜 골라 받기').selectOption('2026-11-01');
    await today.getByText('통제구간 3건 · 2026-11-01 기준').waitFor();
    const [old] = await Promise.all([page.waitForEvent('download'), ciBtn().click()]);
    assert.equal(old.suggestedFilename(), '테스트시_통제구간_20261101.zip'); // 이름 날짜 = 고른 '기준' 날
    assert.deepEqual([...readFileSync(await old.path())], [80, 75, 1]);
    await closeNotice(page, '저장했습니다');
    await shots(page, 'control-info');

    // 파일은 있지만 마지막 받기가 PAR 만료 — 받기는 되고 경고만
    await ciSet(page.request, { days: [{ day: '2026-11-02', count: 5 }], run: { status: '실패', error: 'PAR 만료' } });
    await page.reload();
    await today.getByText('통제구간 5건 · 2026-11-02 기준').waitFor();
    await today.getByText('PAR 만료 — 관리자에게 알려 주세요').waitFor();
    assert.equal(await ciBtn().isDisabled(), false);
    assert.equal(await today.getByLabel('통제정보 날짜 골라 받기').count(), 0); // 하루뿐이면 고르기 없음
  } finally {
    await ciSet(page.request, { days: [], run: null });
  }
});

// 42차(사용자 "통제정보 등 두개 이상의 파일을 받아야 하면 zip 파일로" · "파일명은 {도시}_통제구간_{날짜}.zip"): 38차 A3의 고르기 창·풀기
// 대신 서버 zip 그대로 다운로드 폴더로 — 폴더 고르기를 지원하는 브라우저에서도 고르기 창은 한 번도 안 열린다.
scenario('control_info_zip_download_no_picker', async (page) => {
  await page.addInitScript(() => {
    window.__picks = 0;
    window.showDirectoryPicker = async () => {
      window.__picks++;
      throw new DOMException('닫음', 'AbortError');
    };
  });
  const today = page.locator('.today');
  const ciBtn = () => today.getByRole('button', { name: '통제정보 내려받기' });
  const day = riyadhDay();
  const dday = day.replaceAll('-', '');
  const zip = makeZip([[`테스트시_통제구간_${dday}.shp`, [1, 2, 3], 'store'], ['fields.csv', '필드,설명\n', 'deflate']]);
  try {
    await ciSet(page.request, { days: [{ day, count: 12, bytes: [...zip] }], run: { status: '완료' } });
    await login(page, '김봉근', '1111');
    await today.getByText(`통제구간 12건 · ${day} 기준`).waitFor();
    const [dl] = await Promise.all([page.waitForEvent('download'), ciBtn().click()]);
    assert.equal(dl.suggestedFilename(), `테스트시_통제구간_${dday}.zip`);
    assert.deepEqual([...readFileSync(await dl.path())], [...zip]); // 풀지 않고 받은 그대로
    const saved = page.locator('dialog.notice[aria-label="저장했습니다"]');
    await saved.waitFor();
    assert.equal(await saved.getAttribute('aria-describedby'), await saved.locator('.dlg-text').first().getAttribute('id')); // 리뷰 m5
    assert.equal(await closeNotice(page, '저장했습니다'), `통제구간 12건 · ${day} 기준 — 다운로드 폴더에 zip으로 받았습니다`);
    await page.waitForFunction(() => document.activeElement === document.querySelector('.ci-btn button')); // 리뷰 m5: 포커스 되돌림
    assert.equal(await page.evaluate(() => window.__picks), 0, '고르기 창 0번');
  } finally {
    await ciSet(page.request, { days: [], run: null });
  }
});

// 39차(사용자 "통제정보 내려받기 버튼 제일 오른쪽으로, 밑에 작은 글씨로 최신 업데이트 날짜랑 시간"): 버튼이 그 줄의 마지막·오른쪽 끝,
// 바로 밑 12px 'YYYY-MM-DD HH:mm'(리야드), 390 px도 가로 스크롤 없이 오른쪽. '없음' 이유(아마나)는 그 글 그대로. B39_SHOT=<폴더>면 오늘 카드를 찍는다.
scenario('control_info_button_right_updated', async (page) => {
  await page.addInitScript(() => Object.defineProperty(window, 'showDirectoryPicker', { value: undefined, configurable: true }));
  const today = page.locator('.today');
  const day = riyadhDay();
  const geom = () => page.evaluate(() => {
    const row = document.querySelector('.ci-dl');
    const last = row.lastElementChild;
    const btn = last.querySelector('button');
    const small = last.querySelector('.ci-updated');
    const r = (e) => e.getBoundingClientRect();
    return { lastIsBtn: last.classList.contains('ci-btn') && last.firstElementChild === btn, btnText: btn.textContent,
             rowRight: r(row).right, btnRight: r(btn).right, btnBottom: r(btn).bottom, smallTop: r(small).top, smallRight: r(small).right,
             font: getComputedStyle(small).fontSize, text: small.textContent,
             over: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  });
  try {
    await ciSet(page.request, { days: [{ day, count: 12, finished_at: '2026-11-07T03:30:00Z' }, { day: '2026-11-01', count: 3 }], run: { status: '완료' } });
    await login(page, '김봉근', '1111');
    await today.getByText('최신 업데이트 2026-11-07 06:30').waitFor(); // UTC 03:30 = 리야드 06:30
    await today.getByText(`통제구간 12건 · ${day} 기준`).waitFor(); // 상태 줄은 그대로
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const g = await geom();
      assert.ok(g.lastIsBtn, `${width}: 버튼이 줄의 마지막`);
      assert.equal(g.btnText, '통제정보 내려받기');
      assert.ok(Math.abs(g.rowRight - g.btnRight) <= 1, `${width}: 버튼 오른쪽 끝 ${g.btnRight} vs 줄 ${g.rowRight}`);
      assert.ok(g.smallTop >= g.btnBottom - 1 && Math.abs(g.smallRight - g.btnRight) <= 1, `${width}: 시각은 버튼 바로 밑·오른쪽 맞춤`);
      assert.deepEqual([g.font, g.text, g.over], ['12px', '최신 업데이트 2026-11-07 06:30', 0]);
      if (process.env.B39_SHOT) {
        await waitFontsReady(page);
        await today.screenshot({ path: join(process.env.B39_SHOT, `b39-today-card-${width}.png`), timeout: 30_000 });
      }
    }
    // 고른 날이 지난 날이어도 '최신 업데이트'는 최신 완료 파일 기준
    await today.getByLabel('통제정보 날짜 골라 받기').selectOption('2026-11-01');
    await today.getByText('통제구간 3건 · 2026-11-01 기준').waitFor();
    assert.equal(await today.locator('.ci-updated').textContent(), '최신 업데이트 2026-11-07 06:30');
    // '없음' + 이유: 버튼은 꺼지고 이유 글, 시각 줄은 없음
    await ciSet(page.request, { days: [{ day, status: '없음', error: '통제정보 아마나를 [도시 설정]에서 골라 주세요' }], run: { status: '완료' } });
    await page.reload();
    await today.getByText('통제정보 아마나를 [도시 설정]에서 골라 주세요').waitFor();
    assert.equal(await today.getByRole('button', { name: '통제정보 내려받기' }).isDisabled(), true);
    assert.equal(await today.locator('.ci-updated').count(), 0);
  } finally {
    await ciSet(page.request, { days: [], run: null });
  }
});

// 39차(사용자 "도시 별로 나누는 방식은 ⑥ 아마나"): [도시 설정] "통제정보 아마나" — (자동) + 러너가 본 목록, 고르면 저장되고 다시 열어도 그대로.
scenario('control_info_ammana_city_setting', async (page) => {
  const JED = 'أمانة محافظة جدة';
  await ciSet(page.request, { ammana: [{ value: JED, count: 38825 }, { value: 'أمانة منطقة المدينة المنورة', count: 45222 }] });
  await loginAdmin(page);
  const open = async () => {
    await page.locator('.page-head').getByRole('button', { name: '도시 설정' }).click();
    await page.waitForFunction(() => document.getElementById('city-ci-ammana') && !document.getElementById('city-ci-ammana').disabled);
    return page.locator('#city-ci-ammana');
  };
  let sel = await open();
  assert.equal(await sel.inputValue(), ''); // (자동)
  assert.deepEqual(await sel.locator('option').allTextContents(),
    ['(자동)', 'أمانة منطقة المدينة المنورة (45222건)', `${JED} (38825건)`]);
  await sel.selectOption(JED);
  assert.equal(await closeNotice(page, '저장했습니다'), `통제정보 아마나: ${JED} — 다음 받기부터 적용됩니다`); // 리뷰 m3
  await page.waitForFunction(() => document.activeElement?.id === 'city-ci-ammana');
  await page.locator('dialog').getByRole('button', { name: '닫기' }).click();
  sel = await open();
  assert.equal(await sel.inputValue(), JED);
  await sel.selectOption(''); // 자동으로 되돌림
  assert.equal(await closeNotice(page, '저장했습니다'), '통제정보 아마나: (자동) — 다음 받기부터 적용됩니다');
  await page.locator('dialog').getByRole('button', { name: '닫기' }).click();
  sel = await open();
  assert.equal(await sel.inputValue(), '');
});

scenario('control_info_admin_par', async (page) => {
  try {
    await ciSet(page.request, { days: [], run: null });
    await loginAdmin(page);
    await sideClick(page, '설정');
    const dlg = page.locator('dialog.dlg');
    const field = dlg.locator('.ci-admin');
    await field.getByText(/^PAR: (설정 안 됨|설정됨)/).waitFor();
    const input = dlg.locator('#settings-par');
    assert.equal(await input.getAttribute('type'), 'password'); // 가림
    await input.fill(CI_PAR.replace('prod_', 'stg_'));
    await field.getByRole('button', { name: '링크 적용' }).click();
    assert.match(await closeNotice(page, '저장하지 못했습니다'), /^링크 모양이 맞지 않습니다/); // 39차: 대화상자
    await input.fill(CI_PAR.slice(0, -1)); // 끝 '/' 없이 붙여 넣어도
    await field.getByRole('button', { name: '링크 적용' }).click();
    assert.match(await closeNotice(page, '저장했습니다'), /^PAR를 저장했습니다/);
    await field.getByText(/^PAR: 설정됨$/).waitFor(); // 40차: 저장한 날은 툴팁
    assert.match(await field.locator('.ci-par').getAttribute('title'), /^\d{4}-\d{2}-\d{2} 저장$/);
    assert.equal(await input.inputValue(), ''); // 저장 뒤 비움
    assert.equal((await ciSet(page.request, {})).par, CI_PAR);
    assert.ok(!(await page.content()).includes('E2E_TOKEN_secret')); // 화면 어디에도 PAR가 다시 안 나온다

    await field.getByRole('button', { name: '지금 받기' }).click();
    assert.match(await closeNotice(page, '요청했습니다'), /^받기를 요청했습니다/);
    await field.getByText(`마지막 받기: ${riyadhDay()} · 대기…`).waitFor();
    const gh = await apiCall(page.request, '__test_github_dispatches', {});
    assert.equal(gh.dispatches.filter((x) => x.event_type === 'digging').length, 1);
    await field.getByRole('button', { name: '지금 받기' }).click();
    assert.equal(await closeNotice(page, '요청하지 못했습니다'), '이미 받는 중입니다 — 잠시 뒤 다시 확인하세요');

    await ciSet(page.request, { run: { status: '실패', error: 'PAR 만료' } });
    await dlg.getByRole('button', { name: '닫기' }).click();
    await sideClick(page, '설정');
    await page.locator('dialog.dlg .ci-admin').getByText(`마지막 받기: ${riyadhDay()} · PAR 만료 — 새 링크를 넣어 주세요`).waitFor();
    if (process.env.B34_SHOT) {
      await waitFontsReady(page);
      await page.locator('dialog.dlg .ci-admin').screenshot({ path: join(process.env.B34_SHOT, 'b34-settings.png'), timeout: 30_000 });
    }
  } finally {
    await ciSet(page.request, { days: [], run: null });
  }
});

scenario('home_screen_shots', async (page) => {
  await login(page, '배준호', '0000');
  await page.locator('.daily').waitFor();

  await page.setViewportSize({ width: 390, height: 800 });
  const [ringRight, sideRight] = await page.evaluate(() => [
    document.querySelector('.kpi .ring-wrap').getBoundingClientRect().right,
    document.querySelector('.kpi .kpi-side').getBoundingClientRect().right,
  ]);
  assert.ok(ringRight <= 390 && sideRight <= 390, `390px에서 진행률 고리·숫자가 화면 밖 (${ringRight}, ${sideRight})`); // 61차: 카드 → 고리

  await shots(page, '15-home');
});

scenario('empty_city_message', async (page) => {
  await page.goto(`${BASE}?empty_city=1`);
  await page.getByLabel('이름').selectOption('배준호');
  await page.getByLabel('PIN').fill('0000');
  await page.getByRole('button', { name: '들어가기' }).click();
  await page.getByText('관리자가 도시를 추가하면 여기에 보입니다').waitFor();
});

// ---- Task 16 ----
// 바운더리 현황 리스트는 고정 시드(ZD_001·ZD_002, Task 11 fixtures)만 쓴다 — 다른 시나리오가 set_assignee·
// set_manual_done·set_dates로 이 둘의 값을 바꿔 놓을 수 있으니(파일 상단 격리 규칙), 각 시나리오가 먼저
// resetBoundaries로 알려진 상태(ZD_001=김봉근·진행중, ZD_002=배준호·진행예정, 수동완료 없음, 완료일 없음)로
// 되돌린 뒤 자기가 필요한 값만 다시 올린다.
async function adminLogin(request) {
  const { token } = await apiCall(request, 'login', { name: '배준호', pin: '0000' });
  return token;
}

async function cityIdAndToday(request, token) {
  const dash = await apiCall(request, 'dashboard', {}, token);
  return { cityId: dash.city_id, today: dash.today };
}

function setAssignee(request, token, cityId, bid, name) {
  return apiCall(request, 'set_assignee', { city_id: cityId, bid, name }, token);
}
function setManualDone(request, token, cityId, bid, done) {
  return apiCall(request, 'set_manual_done', { city_id: cityId, bid, done }, token);
}
function setDates(request, token, cityId, bid, which, date) {
  return apiCall(request, 'set_dates', { city_id: cityId, bid, which, date }, token);
}

async function resetBoundaries(request, token, cityId) {
  for (const bid of ['ZD_001', 'ZD_002']) {
    await setDates(request, token, cityId, bid, 'end', null);
    await setManualDone(request, token, cityId, bid, false);
  }
  await setAssignee(request, token, cityId, 'ZD_001', '김봉근');
  await setAssignee(request, token, cityId, 'ZD_002', '배준호');
}

scenario('today_done_toggle_pressed_style', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await setDates(page.request, token, cityId, 'ZD_002', 'end', today); // 완료 처리 전에 완료일을 오늘로 고정
  await setManualDone(page.request, token, cityId, 'ZD_002', true);
  await apiCall(page.request, '__test_set_last_processed_day', { city_id: cityId, day: today });

  await login(page, '배준호', '0000');
  const toggle = page.locator('.list').getByRole('button', { name: '오늘 완료' }); // 골목길 표(메인도로 표에도 하나 있다)
  await toggle.waitFor();
  assert.equal(await toggle.isDisabled(), false);
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');

  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(await toggle.evaluate((e) => getComputedStyle(e).backgroundColor), 'rgb(22, 112, 77)'); // R19: 솔리드 --ok(60차: 시안 B 색 #16704D)

  const tbody = page.locator('.list tbody');
  await tbody.locator('tr', { hasText: 'ZD_002' }).waitFor();
  assert.equal(await tbody.locator('tr', { hasText: 'ZD_001' }).count(), 0);

  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
  await tbody.locator('tr', { hasText: 'ZD_001' }).waitFor();
});

scenario('filter_combination_counts', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId); // ZD_001=진행중·김봉근, ZD_002=진행예정·배준호

  await login(page, '배준호', '0000');
  const list = page.locator('.list');
  await list.locator('tbody tr').nth(1).waitFor();

  await list.getByRole('button', { name: '전체 2', exact: true }).waitFor();
  await list.getByRole('button', { name: '진행중 1', exact: true }).waitFor();
  await list.getByRole('button', { name: '진행예정 1', exact: true }).waitFor();
  await list.getByRole('button', { name: '완료 0', exact: true }).waitFor();

  await list.locator('#list-search').fill('ZD_001');
  await list.locator('#list-assignee-filter').selectOption('김봉근');
  await list.getByText('필터 결과 합계: 1개').waitFor();
  assert.equal(await list.locator('tbody tr').count(), 1);

  await list.locator('#list-assignee-filter').selectOption('배준호'); // 검색은 ZD_001 유지, 조사자만 바꿈 → 0건
  await list.getByText('필터 결과 합계: 0개').waitFor();
  assert.equal(await list.locator('tbody tr').count(), 1); // 빈 상태 안내 1행(colspan)
  await list.getByText('조건에 맞는 바운더리가 없습니다').waitFor();
});

scenario('surveyor_edits_own_only', async (page) => {
  const adminToken = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, adminToken);
  await resetBoundaries(page.request, adminToken, cityId); // ZD_001 = 김봉근 담당

  await login(page, '김봉근', '1111');
  const list = page.locator('.list');
  const mine = list.locator('tbody tr', { hasText: 'ZD_001' });
  const theirs = list.locator('tbody tr', { hasText: 'ZD_002' });
  await mine.waitFor();

  await mine.locator('select.row-status').waitFor(); // T2b: [완료 처리] 버튼 → 상태 고르기(권한 같음)
  assert.equal(await mine.locator('input[type=date]').count(), 2);
  assert.equal(await mine.locator('select:not(.row-status)').count(), 0); // 배정은 조사자도 못 바꿈(관리자만)
  assert.equal(await theirs.locator('select').count(), 0); // 남의 것은 상태도 못 바꿈

  assert.equal(await theirs.locator('button:not(.bid-dl)').count(), 0); // ID 눌러 txt 받기는 누구나
  assert.equal(await theirs.locator('input[type=date]').count(), 0);
  await theirs.getByText('배준호').waitFor();
});

scenario('list_screen_shots', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);

  await login(page, '배준호', '0000');
  await page.locator('.list tbody tr').nth(1).waitFor();
  await shots(page, '16-list');
});

scenario('edit_fails_shows_error', async (page) => {
  const adminToken = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, adminToken);
  await resetBoundaries(page.request, adminToken, cityId);

  await page.goto(`${BASE}?fail=set_dates`);
  await page.getByLabel('이름').selectOption('배준호');
  await page.getByLabel('PIN').fill('0000');
  await page.getByRole('button', { name: '들어가기' }).click();

  const row = page.locator('.list tbody tr', { hasText: 'ZD_001' });
  const endInput = row.locator('input[type=date]').nth(1);
  await endInput.waitFor();
  const before = await endInput.inputValue();

  await endInput.fill('2026-01-01');
  await endInput.press('Tab'); // blur → change

  // 40차: 칸 밑 오류 줄 대신 대화상자(39차 A2 규칙) — 칸에는 글자 줄이 생기지 않는다
  assert.equal(await closeNotice(page, '저장하지 못했습니다'), 'ZD_001 — 저장하지 못했습니다');
  assert.equal(await page.locator('.list .cell-error').count(), 0);
  assert.equal(await endInput.inputValue(), before); // 값이 되돌아감(성공처럼 남지 않음)
});

// T2b: [완료 처리]/[되돌리기] 버튼이 상태 고르기로 바뀌었다 — 완료 선택 = 예전 완료 처리(빈 날짜 오늘로),
// 진행예정 선택 = 완료 처리가 채운 날짜를 지움(예전 되돌리기 자리). 확인하는 것은 그대로.
scenario('manual_done_sets_today', async (page) => {
  const adminToken = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, adminToken);
  await resetBoundaries(page.request, adminToken, cityId);

  await login(page, '배준호', '0000');
  const row = page.locator('.list tbody tr', { hasText: 'ZD_002' });
  await row.locator('select.row-status').selectOption('완료');

  await row.locator('.status-pill.by-hand[title="사람이 고른 상태"]', { hasText: '완료' }).waitFor(); // 38차: '· 수동' 글자 대신 툴팁
  const endInput = row.locator('input[type=date]').nth(1);
  assert.equal(await endInput.inputValue(), today);
  assert.equal(await row.locator('input[type=date]').nth(0).inputValue(), today); // 비어 있던 시작일도 오늘

  // 진행예정으로 내리면 → 완료 처리가 채운 날짜는 지워지고 [되돌리기]도 사라진다
  await row.locator('select.row-status').selectOption('진행예정');
  await row.locator('.status-pill', { hasText: '진행예정' }).waitFor();
  assert.equal(await endInput.inputValue(), '');
  assert.equal(await row.getByRole('button', { name: /자동 날짜로 되돌리기/ }).count(), 0); // 38차: ↺ 아이콘 버튼
});

// T2b: 완료로 올렸다가 진행중으로 내리면 완료 연장 = RK4 센 연장만(KPI '조사 완료'도 그 값으로).
scenario('status_select_lowers_and_excludes_done', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  const dash0 = await apiCall(page.request, 'dashboard', {}, token);
  const len = dash0.boundaries.find((b) => b.bid === 'ZD_002').length_m;
  await apiCall(page.request, '__test_set_done', { city_id: cityId, bid: 'ZD_002', done_m: len, done_rk4_m: 300 });
  const kpiText = (dash) => {
    const main = dash.boundaries.filter((b) => b.kind === 'main');
    const alley = dash.boundaries.filter((b) => b.kind !== 'main');
    return km(combinedKpi(alley, main, dash.total_m, dash.total_src).done_m);
  };
  try {
    await login(page, '배준호', '0000');
    const row = page.locator('.list tbody tr', { hasText: 'ZD_002' });
    const done = kpiCard(page, '조사 완료').locator('.val');
    await row.locator('select.row-status').selectOption('완료');
    await row.locator('.status-pill.by-hand[title="사람이 고른 상태"]', { hasText: '완료' }).waitFor(); // 38차: '· 수동' 글자 대신 툴팁
    const up = await apiCall(page.request, 'dashboard', {}, token);
    assert.equal(up.boundaries.find((b) => b.bid === 'ZD_002').done_m, len);
    // 행 저장은 리스트만 다시 그린다 — KPI는 60초 폴링 몫이라 main.js와 같은 refresh() 경로를 태운다.
    const refresh = () => page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await refresh();
    await done.filter({ hasText: new RegExp(`^${kpiText(up)}km$`) }).waitFor();

    await row.locator('select.row-status').selectOption('진행중');
    await row.locator('.status-pill.by-hand[title="사람이 고른 상태"]', { hasText: '진행중' }).waitFor(); // 내린 상태도 사람이 고른 것(38차: 툴팁)
    const down = await apiCall(page.request, 'dashboard', {}, token);
    const z = down.boundaries.find((b) => b.bid === 'ZD_002');
    assert.equal(z.status, '진행중');
    assert.equal(z.done_m, 300); // RK4만 남김
    assert.notEqual(kpiText(down), kpiText(up));
    await refresh();
    await done.filter({ hasText: new RegExp(`^${kpiText(down)}km$`) }).waitFor();
  } finally {
    await apiCall(page.request, '__test_set_done', { city_id: cityId, bid: 'ZD_002', done_m: 0, done_rk4_m: 0 });
    await resetBoundaries(page.request, token, cityId);
  }
});

// T2b: 완료일을 넣으면 날짜 규칙으로 완료(수동 선택 아님 — '· 수동' 없음).
scenario('end_date_entered_makes_done', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  try {
    await login(page, '배준호', '0000');
    const row = page.locator('.list tbody tr', { hasText: 'ZD_001' });
    const endInput = row.locator('input[type=date]').nth(1);
    await endInput.waitFor();
    await endInput.fill(today);
    await row.locator('.status-pill', { hasText: '완료' }).waitFor();
    assert.equal(await row.locator('.status-pill').textContent(), '완료');
    assert.equal(await row.locator('.status-pill.by-hand, select.row-status.by-hand').count(), 0); // 38차: 수동 표시(툴팁·테두리) 없음
    assert.equal(await row.locator('select.row-status').inputValue(), '완료');
  } finally {
    await resetBoundaries(page.request, token, cityId);
  }
});

// fix round 1: 행 안 date input에 id가 없어 60초 폴링(main.js의 refresh())이 중간에 재렌더하면 아직 change가
// 안 난(커밋 안 된) 타이핑이 날아갔다. 값은 .value로 직접 넣는다(.fill()은 date input에 input+change를 함께
// 쏴서 그 자리에서 바로 저장이 걸려 버려 '아직 커밋 안 된 타이핑'을 흉내낼 수 없다 — change 리스너 없이 포커스
// +값만 만든 뒤, visibilitychange로 main.js가 쓰는 것과 같은 refresh() 경로를 태우고, 재렌더로 옛 input DOM
// 노드가 실제로 바뀌는 것을 isConnected로 확인한 뒤 값·포커스가 살아있는지 본다.
scenario('poll_keeps_uncommitted_date', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);

  await login(page, '배준호', '0000');
  const row = page.locator('.list tbody tr', { hasText: 'ZD_001' });
  const endInput = row.locator('input[type=date]').nth(1);
  await endInput.waitFor();
  const oldHandle = await endInput.elementHandle();
  await endInput.evaluate((el) => {
    el.focus();
    el.value = '2026-11-20'; // change 이벤트 없이 값만 — 아직 저장 호출 안 됨
  });
  // 15차: 같은 값이면 새로고침이 다시 그리지 않는다 — 다른 행 값을 바꿔 실제로 다시 그리는 경로를 탄다.
  await setAssignee(page.request, token, cityId, 'ZD_002', '김봉근');

  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange')); // main.js startPolling()의 onVisible → refresh()
  });
  await page.waitForFunction((el) => !el.isConnected, oldHandle); // 실제로 다시 그려질 때까지(옛 노드 분리)

  const after = row.locator('input[type=date]').nth(1);
  assert.equal(await after.inputValue(), '2026-11-20');
  assert.equal(await after.evaluate((el) => el === document.activeElement), true);
});

// ---- Task 17 ----
// 지도는 Leaflet SVG 렌더러가 폴리곤마다 <path>를 그린다 — 타일 이미지(네트워크 의존)는 보지 않고 이 path
// 개수·DOM만으로 검증한다(브리프 지시). 바운더리는 Task 16과 같은 고정 시드(ZD_001·ZD_002) 2개지만, R20(fix
// round 1) 뒤로는 ring마다 별도 path라 개수 = ring 개수 합이다 — ZD_001은 ring 1개, ZD_002는 ring 2개
// (web/js/lib/fixtures/bnd.shp 실측). 그래서 "둘 다"는 3개, "ZD_002만"은 2개가 된다.
const mapPaths = (page) => page.locator('.map-canvas .leaflet-overlay-pane path.bnd-alley');

scenario('map_follows_filter', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId); // ZD_001=김봉근(ring 1), ZD_002=배준호(ring 2)

  await login(page, '배준호', '0000');
  await mapPaths(page).first().waitFor({ timeout: MAP_WAIT });
  assert.equal(await mapPaths(page).count(), 3); // 필터 없음 → ZD_001(1)+ZD_002(2)

  await page.locator('.list #list-assignee-filter').selectOption('김봉근');
  await page.waitForFunction(() => document.querySelectorAll('.map-canvas .leaflet-overlay-pane path.bnd-alley').length === 1); // ZD_001만
});

// fix round 1(R20 리뷰): ZD_002 픽스처는 ring 2개(서로 떨어진 별도 파트, engine/boundary.py "구멍 무시" —
// Leaflet에 그대로 넣으면 2번째 ring이 "구멍"으로 빠져 채움이 비게 됨). 완료(채움 있는 상태)로 만들어 링마다
// 따로 그려지고 둘 다 채워지는지 확인한다. ZD_001(1-ring)은 검색으로 걸러 섞이지 않게 한다.
scenario('map_multi_ring_boundary_fills_each_part', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await setDates(page.request, token, cityId, 'ZD_002', 'end', today); // 완료 처리 전에 완료일 고정(Task16과 동일 패턴)
  await setManualDone(page.request, token, cityId, 'ZD_002', true); // ZD_002 → 완료(채움 있는 상태), ring 2개

  await login(page, '배준호', '0000');
  await page.locator('.list #list-search').fill('ZD_002');
  await page.waitForFunction(() => document.querySelectorAll('.map-canvas .leaflet-overlay-pane path.bnd-alley').length === 2);

  const paths = mapPaths(page);
  assert.equal(await paths.count(), 2); // 링마다 별도 L.polygon(구멍 아님) — 하나로 합쳐 그렸으면 1개였을 것
  const filled = await paths.evaluateAll((els) => els.filter((e) => parseFloat(getComputedStyle(e).fillOpacity) > 0).length);
  assert.equal(filled, 2); // 두 ring 다 채워짐 — 한쪽이 "구멍"으로 비면 1이 나와 실패
});

scenario('map_show_all_toggle', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);

  await login(page, '배준호', '0000');
  await mapPaths(page).first().waitFor({ timeout: MAP_WAIT });
  await page.locator('.list #list-assignee-filter').selectOption('김봉근'); // ZD_001만(ring 1개) → 지도도 1개
  await page.waitForFunction(() => document.querySelectorAll('.map-canvas .leaflet-overlay-pane path.bnd-alley').length === 1);

  const toggle = page.getByRole('button', { name: '전체 바운더리 보기' });
  await toggle.click(); // 필터 무시하고 전체(ZD_001 ring 1 + ZD_002 ring 2)
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
  await page.waitForFunction(() => document.querySelectorAll('.map-canvas .leaflet-overlay-pane path.bnd-alley').length === 3);

  await toggle.click(); // 다시 누르면 필터 결과로
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
  await page.waitForFunction(() => document.querySelectorAll('.map-canvas .leaflet-overlay-pane path.bnd-alley').length === 1);

  await toggle.click(); // 전체 보기 다시 켜고
  await page.waitForFunction(() => document.querySelectorAll('.map-canvas .leaflet-overlay-pane path.bnd-alley').length === 3);
  await page.locator('.list #list-assignee-filter').selectOption('배준호'); // 리스트 필터가 바뀌면 자동으로 필터 모드로(ZD_002만, ring 2개)
  await page.waitForFunction(() => document.querySelectorAll('.map-canvas .leaflet-overlay-pane path.bnd-alley').length === 2);
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
});

scenario('map_load_failure_isolated', async (page) => {
  await page.route('**/vendor/leaflet/**', (route) => route.abort()); // 36차: Leaflet은 같은 출처 vendor에서
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);

  await login(page, '배준호', '0000');
  await page.getByText('지도를 불러오지 못했습니다').waitFor();
  await page.locator('.list tbody tr').nth(1).waitFor(); // 리스트는 정상
  assert.equal(await mapPaths(page).count(), 0);
});

scenario('map_screen_shots', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);

  await login(page, '배준호', '0000');
  await mapPaths(page).first().waitFor({ timeout: MAP_WAIT });
  await shots(page, '17-map');
});

// fix round 1(컨트롤러 리뷰 — 스크린샷): 1280px에서 행 날짜 입력이 넓어 '비고' 열이 리스트 칸 밖으로
// 밀려났었다. 좁힌 날짜 입력(.row-date)·줄임표 비고(td.note)로 고쳤다 — 칸 안에 다 들어오고(가로 스크롤
// 불필요), ≤900px에서만 필요하면 가로 스크롤이 나오는 걸로 충분(.scroll은 overflow-x:auto 그대로).
scenario('list_note_column_fits_at_1280', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);

  await login(page, '배준호', '0000'); // 새 컨텍스트 기본 뷰포트가 이미 1280×800(실행부 참고)
  await page.locator('.list tbody tr').nth(1).waitFor();

  const { headRight, scrollRight, scrollWidth, clientWidth } = await page.evaluate(() => {
    const scroll = document.querySelector('.list .scroll');
    const th = document.querySelector('.list thead th:last-child'); // 맨 끝 열(53차: 비고 — txt 칸 없음)
    return {
      headRight: th.getBoundingClientRect().right,
      scrollRight: scroll.getBoundingClientRect().right,
      scrollWidth: scroll.scrollWidth,
      clientWidth: scroll.clientWidth,
    };
  });
  assert.ok(headRight <= scrollRight + 1, `맨 끝 열 헤더가 리스트 칸 밖으로 나감(${headRight} > ${scrollRight})`);
  assert.ok(scrollWidth <= clientWidth + 1, `1280px에서 가로 스크롤이 필요함(scrollWidth ${scrollWidth} > clientWidth ${clientWidth})`);
});

// 현황 txt 받기: 가져오기 때 올린 txt가 있으면 원래 이름 그대로(조사자도). dev_server 시드 = ZD_001.txt만.
// 53차: [txt] 칸 없이 ID 칸이 버튼(aria-label "{ID} txt 내려받기") — 행 고르기(지도 강조)를 누르는 시나리오는 ID 말고 연장 칸(nth(3))을 누른다.
const dlBtn = (page, bid) => page.getByRole('button', { name: `${bid} txt 내려받기`, exact: true });
const waitDlReady = (page, bid) =>
  page.waitForFunction((b) => {
    const el = document.querySelector(`button[aria-label="${b} txt 내려받기"]`);
    return el && !el.disabled;
  }, bid);
const FIXTURE_TXT = () => readFileSync(new URL('../../web/js/lib/fixtures/ZD_001.txt', import.meta.url), 'utf8');

scenario('list_txt_download', async (page) => {
  await login(page, '김봉근', '1111');
  await waitDlReady(page, 'ZD_001');
  assert.equal(await dlBtn(page, 'ZD_001').textContent(), 'ZD_001');
  assert.equal(await dlBtn(page, 'ZD_001').getAttribute('title'), '누르면 txt를 내려받습니다');
  assert.equal(await page.locator('.list-kind thead th', { hasText: /^txt$/ }).count(), 0); // [txt] 칸 없음
  assert.equal(await page.locator('.txt-dl').count(), 0);
  const [dl] = await Promise.all([page.waitForEvent('download'), dlBtn(page, 'ZD_001').click()]);
  assert.equal(dl.suggestedFilename(), 'ZD_001.txt');
  assert.equal(readFileSync(await dl.path(), 'utf8'), FIXTURE_TXT());
  assert.equal(await page.locator('.list tbody tr.selected').count(), 0); // ID를 눌러도 행 고르기(지도 강조)로 안 번진다
  await waitDlReady(page, 'ZD_001');
  await dlBtn(page, 'ZD_001').focus();
  const [dl2] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('Enter')]); // 키보드 Enter로도
  assert.equal(dl2.suggestedFilename(), 'ZD_001.txt');
  // ID 말고 다른 칸을 누르면 행 고르기는 그대로
  await page.locator('.list tbody tr', { hasText: 'ZD_002' }).locator('td').nth(3).click();
  await page.locator('.list tbody tr.selected', { hasText: 'ZD_002' }).waitFor();
});

// 159차: txt를 받는 데 오래 걸려 누른 뒤 시간이 지나면(브라우저가 자동 다운로드로 보고 막을 수 있음) [내려받기] 창 → 그 클릭으로 받는다
scenario('b159_slow_txt_download_asks', async (page) => {
  await login(page, '김봉근', '1111');
  await waitDlReady(page, 'ZD_001');
  const slow = async (route) => {
    if (route.request().postDataJSON()?.action !== 'asset_get') return route.fallback();
    await new Promise((r) => setTimeout(r, 6500)); // 브라우저 '누른 직후'(약 5초)가 지나게
    return route.fallback();
  };
  await page.route('**/api', slow);
  await dlBtn(page, 'ZD_001').click();
  const dlg = page.getByRole('dialog', { name: '내려받기 준비됨' });
  await dlg.waitFor({ timeout: 30_000 });
  const [dl] = await Promise.all([page.waitForEvent('download'), dlg.getByRole('button', { name: '내려받기' }).click()]);
  assert.equal(dl.suggestedFilename(), 'ZD_001.txt');
  assert.equal(readFileSync(await dl.path(), 'utf8'), FIXTURE_TXT());
  await page.unroute('**/api', slow);
  await waitDlReady(page, 'ZD_001'); // 빠르면 예전처럼 창 없이 바로
  const [dl2] = await Promise.all([page.waitForEvent('download'), dlBtn(page, 'ZD_001').click()]);
  assert.equal(dl2.suggestedFilename(), 'ZD_001.txt');
  assert.equal(await page.getByRole('dialog', { name: '내려받기 준비됨' }).count(), 0);
});

// txt가 없는 바운더리: 바운더리 폴리곤만 담은 KSA txt를 바로 만든다(링크 없음 — 사용자 결정). ZD_002는 ring 2개(넓이 같음) → 하나만.
scenario('list_txt_generated_when_missing', async (page) => {
  await login(page, '배준호', '0000');
  await waitDlReady(page, 'ZD_002');
  assert.equal(await dlBtn(page, 'ZD_002').getAttribute('title'), '누르면 txt를 내려받습니다'); // 53차: 폴리곤만 담아 만든 txt도 같은 버튼
  const [dl] = await Promise.all([page.waitForEvent('download'), dlBtn(page, 'ZD_002').click()]);
  assert.equal(dl.suggestedFilename(), 'ZD_002.txt');
  const got = readFileSync(await dl.path(), 'utf8');
  assert.ok(got.startsWith('# KSA Explorer drive area v2\r\n[Polygon]\r\n') && !got.includes('[SelectedLinkOffsets]'), got); // 88차: 빈 머리줄 = KSA 링크 0개라 안 쓴다
  const t = parseKsaTxt(got);
  assert.deepEqual(t.offsets, []);
  assert.equal(t.polygon.length, 5); // ring 하나(닫힘)
  await waitDlReady(page, MAIN_BIDS[0]);
  const [dlMain] = await Promise.all([page.waitForEvent('download'), dlBtn(page, MAIN_BIDS[0]).click()]);
  assert.equal(dlMain.suggestedFilename(), '9978-7170-14.txt'); // 'M-' 뗌 — 다시 가져오면 같은 bid
  assert.deepEqual(parseKsaTxt(readFileSync(await dlMain.path(), 'utf8')).offsets, []);
});

// 88차: 올린 txt가 없는 바운더리 — 계산 엔진이 만든 링크 txt(txt_auto/, [SelectedLinkOffsets] 채움)가 있으면 ID 클릭·선택 내려받기가 그것을,
// 폴리곤이 그 뒤에 바뀌어 낡았으면 폴리곤만(머리줄 없이). 엔진 쪽 고르기·글자는 pytest(tests/test_autotxt.py)가 데스크톱 골든으로 본다.
scenario('b88_txt_offsets_download', async (page) => {
  const LINES = ['3 24.70150 46.60550', '17 24.70210 46.60620'];
  assert.deepEqual(await apiCall(page.request, '__test_txt_auto', { bid: 'ZD_002', lines: LINES }), { ok: true });
  try {
    await login(page, '배준호', '0000');
    await waitDlReady(page, 'ZD_002');
    const [dl] = await Promise.all([page.waitForEvent('download'), dlBtn(page, 'ZD_002').click()]);
    assert.equal(dl.suggestedFilename(), 'ZD_002.txt');
    const got = readFileSync(await dl.path(), 'utf8');
    assert.ok(got.startsWith('# KSA Explorer drive area v2\r\n[Polygon]\r\n') && got.endsWith(`[SelectedLinkOffsets]\r\n${LINES.join('\r\n')}\r\n`), got);
    assert.deepEqual(parseKsaTxt(got).offsets, [3, 17]);
    assert.equal(parseKsaTxt(got).polygon.length, 5);
    // 선택 내려받기(zip)도 같은 txt — 올린 txt(ZD_001)는 그대로
    const box = (bid) => page.getByRole('checkbox', { name: `${bid} 선택`, exact: true });
    await box('ZD_001').check();
    await box('ZD_002').check();
    await page.locator('.drawer-tab', { hasText: '골목길' }).click();
    await page.waitForFunction(() => document.querySelector('.drawer-tab[aria-current]')?.textContent.startsWith('골목길'));
    const z = await zipFrom(page, () => page.locator('.drawer-tabs > .sel-tools #sel-dl').click());
    assert.equal(z.entries.get('ZD_002.txt'), got);
    assert.equal(z.entries.get('ZD_001.txt'), FIXTURE_TXT());
    assert.doesNotMatch(await closeNotice(page, '내려받았습니다'), /폴리곤만/);
    // 낡은 링크 txt(다른 폴리곤으로 만든 것) → 폴리곤만(빈 머리줄 없이)
    const stale = got.replace(/\[Polygon\]\r\n\d/, '[Polygon]\r\n1');
    await apiCall(page.request, '__test_txt_auto', { bid: 'ZD_002', text: stale });
    await waitDlReady(page, 'ZD_002');
    const [dl2] = await Promise.all([page.waitForEvent('download'), dlBtn(page, 'ZD_002').click()]);
    const got2 = readFileSync(await dl2.path(), 'utf8');
    assert.equal(got2, got.slice(0, got.indexOf('[SelectedLinkOffsets]')), '같은 폴리곤, 링크 줄 없음');
  } finally {
    await apiCall(page.request, '__test_txt_auto', { bid: 'ZD_002', drop: true });
  }
});

scenario('list_txt_download_failure_inline', async (page) => {
  await page.goto(`${BASE}?fail=asset_get`);
  await page.getByLabel('이름').selectOption('배준호');
  await page.getByLabel('PIN').fill('0000');
  await page.getByRole('button', { name: '들어가기' }).click();
  await waitDlReady(page, 'ZD_001');
  await dlBtn(page, 'ZD_001').click();
  assert.match(await closeNotice(page, '내려받지 못했습니다'), /내려받지 못했습니다/); // 39차: 칸 밑 줄 대신 대화상자
  assert.equal(await page.locator('td.bid .cell-error').count(), 0);
});

// [저장 폴더 선택]: showDirectoryPicker를 가짜 폴더로 바꿔 쓰기 경로를 확인한다(진짜 대화상자는 자동화가 못 누른다).
// 가짜 핸들은 IndexedDB에 못 넣지만(복제 불가) 그건 조용히 넘어가고 이 페이지에선 그대로 쓴다.
scenario('list_txt_save_to_chosen_folder', async (page) => {
  await page.addInitScript(() => {
    window.__written = {};
    const handle = {
      name: '바운더리txt',
      queryPermission: async () => 'granted',
      requestPermission: async () => 'granted',
      getFileHandle: async (name) => ({
        createWritable: async () => {
          let text = '';
          return { write: async (blob) => { text = await blob.text(); }, close: async () => { window.__written[name] = text; } };
        },
      }),
    };
    window.__pick = 'ok';
    window.__pickOpts = [];
    window.showDirectoryPicker = async (o) => {
      window.__pickOpts.push(o);
      if (window.__pick === 'abort') throw new DOMException('막힘', 'AbortError'); // 닫기·브라우저가 막은 폴더(C:\ 등) — 같은 오류
      return handle;
    };
  });
  await login(page, '김봉근', '1111');
  const bar = page.locator('.savedir-bar');
  const pickBtn = bar.getByRole('button', { name: /^저장 폴더 선택/ }); // 41차: 저장 위치는 툴팁 첫 줄, 고른 폴더 이름은 버튼 안
  // 42차: 버튼 툴팁(둘째 줄) + 처음 한 번 안내 대화상자 [폴더 고르기] → 창(다운로드 폴더에서, id 'ksa-save')
  const HINT = 'C:\\ 바로 아래나 사용자 폴더 자체는 브라우저가 막습니다 — 그 안에 폴더를 하나 만들어 고르세요 (예: C:\\KSA)';
  assert.equal(await pickBtn.getAttribute('title'), `내려받기 → 기본 다운로드 폴더\n${HINT}`);
  await pickBtn.click();
  const hint = page.locator('dialog.notice[aria-label="저장 폴더 고르기"]');
  assert.equal(await hint.locator('.dlg-text').textContent(), HINT);
  await hint.getByRole('button', { name: '폴더 고르기' }).click();
  await pickBtn.and(page.locator('[title^="내려받기 → 바운더리txt 폴더"]')).waitFor();
  assert.deepEqual(await page.evaluate(() => window.__pickOpts), [{ id: 'ksa-save', mode: 'readwrite', startIn: 'downloads' }]);
  let downloads = 0;
  page.on('download', () => downloads++);
  await waitDlReady(page, 'ZD_001');
  await dlBtn(page, 'ZD_001').click();
  assert.equal(await closeNotice(page, '저장했습니다'), 'ZD_001.txt → 바운더리txt 폴더'); // 39차: "…에 저장" 줄 대신 대화상자
  assert.equal(await page.locator('.bid-dl:disabled').count(), 0);
  assert.equal(await page.evaluate(() => window.__written['ZD_001.txt']), FIXTURE_TXT());
  assert.equal(downloads, 0);
  // 42차: 못 고르면(AbortError) 안내는 다시 안 뜨고 고르기 대화상자 — [취소]는 그대로, [다시 고르기]는 창을 다시, [다운로드 폴더로 받기]는 보통 내려받기로
  await page.evaluate(() => (window.__pick = 'abort'));
  const failDlg = page.locator('dialog.notice[aria-label="폴더를 고르지 못했습니다"]');
  await pickBtn.click();
  assert.equal(await failDlg.locator('.dlg-text').first().textContent(), '폴더를 고르지 않았거나 브라우저가 그 폴더를 막았습니다');
  assert.deepEqual(await failDlg.locator('.dlg-actions button').allTextContents(), ['다시 고르기', '다운로드 폴더로 받기', '취소']);
  await failDlg.getByRole('button', { name: '취소' }).click();
  await failDlg.waitFor({ state: 'detached' });
  await bar.getByRole('button', { name: /^저장 폴더 선택/ }).and(page.locator('[title^="내려받기 → 바운더리txt 폴더"]')).waitFor(); // 41차: 저장 위치는 툴팁 // 그대로
  await pickBtn.click();
  await failDlg.getByRole('button', { name: '다시 고르기' }).click();
  await page.waitForFunction(() => window.__pickOpts.length === 4); // 다시 연 창도 막힘 → 대화상자 한 번 더
  await failDlg.getByRole('button', { name: '다운로드 폴더로 받기' }).click();
  await pickBtn.and(page.locator('[title^="내려받기 → 기본 다운로드 폴더"]')).waitFor(); // 41차: 저장 위치는 툴팁
  const [dl] = await Promise.all([page.waitForEvent('download'), dlBtn(page, 'ZD_001').click()]);
  assert.equal(dl.suggestedFilename(), 'ZD_001.txt');
  assert.equal(await page.locator('dialog.notice[aria-label="저장 폴더 고르기"]').count(), 0); // 안내는 처음 한 번뿐
});

// Firefox·Safari처럼 폴더 지정이 안 되면 안내 한 줄 + 보통 내려받기.
scenario('list_txt_folder_unsupported_falls_back', async (page) => {
  await page.addInitScript(() => Object.defineProperty(window, 'showDirectoryPicker', { value: undefined, configurable: true }));
  await login(page, '김봉근', '1111');
  await page.locator('.savedir-bar').getByText('이 브라우저는 폴더 지정이 안 돼 기본 다운로드 폴더로 받습니다').waitFor();
  assert.equal(await page.getByRole('button', { name: '저장 폴더 선택' }).count(), 0);
  await waitDlReady(page, 'ZD_001');
  const [dl] = await Promise.all([page.waitForEvent('download'), dlBtn(page, 'ZD_001').click()]);
  assert.equal(dl.suggestedFilename(), 'ZD_001.txt');
});

// ---- 메인도로 3단계: 메인도로 표·골목길 표·주차·지도 레이어·링크 SHP ----
// dev_server 시드: 테스트시 메인 칸 M-9978-7170-14(김봉근, 1주차)·M-9979-7170-14(미배정) — mainmesh·mainlink 픽스처.
const MAIN_BIDS = ['M-9978-7170-14', 'M-9979-7170-14'];
const pathCount = (page, cls) => page.locator(`.map-canvas .leaflet-overlay-pane path.${cls}`).count();
const MAP_WAIT = 30_000; // 36차: 지도(Leaflet)는 펼칠 때 받아(map_leaflet.js) 페이지가 다 뜬 뒤에 나온다 — 첫 지도 기다림을 넉넉히
const waitPaths = (page, cls, n) =>
  page.waitForFunction(([c, k]) => document.querySelectorAll(`.map-canvas .leaflet-overlay-pane path.${c}`).length === k, [cls, n], { timeout: MAP_WAIT });
// 8차: 링크는 캔버스 한 장 — map.js가 캔버스 data-links에 묶음별 {n, color, width}를 남긴다(구글·Leaflet 같음).
// sel: 'all' | 'main' | 'alley' | 'done'
const LINK_SUM = `(sel) => {
  const s = JSON.parse(document.querySelector('.map-canvas canvas.map-links')?.dataset.links || '{"n":0}');
  const g = (k) => s[k]?.n ?? 0;
  return sel === 'all' ? s.n : sel === 'done' ? g('alley|1') + g('main|1') : g(sel + '|0') + g(sel + '|1');
}`;
const linkCount = (page, sel) => page.evaluate(([f, a]) => eval(f)(a), [LINK_SUM, sel]);
const waitLinks = (page, sel, n) => page.waitForFunction(([f, a, k]) => eval(f)(a) === k, [LINK_SUM, sel, n], { timeout: MAP_WAIT });
// 21차: 경량 파일(.ksl) — Drive에서 지우기·원본 DBF 바꾸기(dev_server 훅), 브라우저 보관본 이름들, link_files의 compact.
const linkCompact = (request, body) => apiCall(request, '__test_link_compact', body);
const keptNames = (p) => p.evaluate(async () => (await (await caches.open('ksa-links-v1')).keys()).map((r) => decodeURIComponent(new URL(r.url).pathname.split('/').pop())));
// 보관본이 다 쓰였는지(본문까지 읽힐 때) — 키만 보고 바로 reload하면 쓰던 것이 끊길 수 있다.
const waitKeptKsl = (p) =>
  p.waitForFunction(async () => {
    const c = await caches.open('ksa-links-v1');
    for (const r of await c.keys()) if (r.url.includes('.ksl') && (await (await c.match(r))?.arrayBuffer())?.byteLength > 0) return true;
    return false;
  });
async function waitCompact(request, token, cityId, not = null) {
  for (let i = 0; i < 100; i++) {
    const { compact } = await apiCall(request, 'link_files', { city_id: cityId }, token);
    if (compact && compact.name !== not) return compact;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('경량 파일이 안 올라왔다');
}
const assetGets = (page) => {
  const names = [];
  page.on('request', (r) => {
    const b = r.url().endsWith('/api') ? jsonBody(r) : null;
    if (b?.action === 'asset_get') names.push(b.name);
  });
  return names;
};
const linkStyleOf = (page, key) =>
  page.evaluate((k) => JSON.parse(document.querySelector('.map-canvas canvas.map-links')?.dataset.links || '{}')[k] ?? null, key);

scenario('main_road_two_tables_independent_filters', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  for (const bid of MAIN_BIDS) await setManualDone(page.request, token, cityId, bid, false);

  await login(page, '배준호', '0000');
  const main = page.locator('.list-main');
  const alley = page.locator('.list');
  await main.locator('tbody tr').nth(1).waitFor();
  assert.equal(await main.locator('h2').textContent(), '메인도로 현황');
  assert.equal(await alley.locator('h2').textContent(), '골목길 현황');
  // 위 = 메인도로, 아래 = 골목길
  const [mainTop, alleyTop] = await Promise.all([main, alley].map((l) => l.evaluate((e) => e.getBoundingClientRect().top)));
  assert.ok(mainTop < alleyTop);
  assert.equal(await alley.locator('tbody tr').count(), 2);
  await main.getByText('필터 결과 합계: 2개 · 0.39 km').waitFor(); // 150 + 244 m(51차: LINK_K 4인 링크 4 44 m도)

  // 주차 열(조사자 다음): 1주차 칸은 1, 주차 없는 행은 빈 칸
  assert.equal(await main.locator('thead th').nth(3).evaluate((h) => h.querySelector('select')?.options[0].text ?? h.textContent), '주차'); // 103차 머리 칸 고르기
  assert.equal(await main.locator('tbody tr', { hasText: MAIN_BIDS[0] }).locator('td').nth(3).textContent(), '1');
  assert.equal(await main.locator('tbody tr', { hasText: MAIN_BIDS[1] }).locator('td').nth(3).textContent(), '');
  assert.equal(await alley.locator('tbody tr', { hasText: 'ZD_001' }).locator('td').nth(3).textContent(), '');

  // 필터는 표마다 따로 — 메인 검색은 골목 표·골목 지도에 영향 없음
  await main.locator('#main-list-search').fill('M-9979');
  await main.getByText('필터 결과 합계: 1개').waitFor();
  assert.equal(await alley.locator('tbody tr').count(), 2);
  assert.equal(await alley.locator('#list-search').inputValue(), '');
  await waitPaths(page, 'bnd-main', 1);
  assert.equal(await pathCount(page, 'bnd-alley'), 3);
  await alley.locator('#list-assignee-filter').selectOption('김봉근');
  await alley.getByText('필터 결과 합계: 1개').waitFor();
  assert.equal(await main.locator('tbody tr').count(), 1);
  assert.equal(await main.locator('#main-list-assignee-filter').inputValue(), '');

  // KPI: 메인도로·골목길 따로 + 합계(61차: 고리 블록 줄 — 완료 / 총)
  await page.locator('.top .kpi-part[data-k="main_m"]', { hasText: '0.00 / 0.39' }).waitFor();
  await page.locator('.top .kpi-part[data-k="alley_m"]').waitFor();

  // 20차: [구역 자동 배분]은 표마다가 아니라 메인도로 현황 카드 위 한 줄 — 13차: 두 종류 다 진행예정이 있으면 함께가 기본,
  // [대상]으로 한 종류만 고른다
  assert.equal(await page.locator('.assign-bar + .card.list-main').count(), 1); // 41차: 지도는 위 칸 패널
  assert.equal(await page.locator('.list-kind').getByRole('button', { name: '구역 자동 배분' }).count(), 0);
  await page.locator('.assign-bar').getByRole('button', { name: '구역 자동 배분' }).click();
  const dlg = page.locator('dialog.dlg');
  await dlg.getByRole('radio', { name: '메인도로+골목길', exact: true }).waitFor();
  await pickMode(dlg, '메인도로만');
  await dlg.getByRole('heading', { name: '구역 자동 배분 · 메인도로', exact: true }).waitFor();
  await dlg.getByRole('button', { name: '닫기' }).click();
  await page.locator('.assign-bar').getByRole('button', { name: '구역 자동 배분' }).click();
  await pickMode(dlg, '골목길만');
  await dlg.getByRole('heading', { name: '구역 자동 배분 · 골목길', exact: true }).waitFor();
  await dlg.getByRole('button', { name: '닫기' }).click();
});

scenario('main_road_set_assignee_clears_week', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  const row = await setAssignee(page.request, token, cityId, MAIN_BIDS[1], '이광수');
  assert.equal(row.week, null);
  await setAssignee(page.request, token, cityId, MAIN_BIDS[1], null);
});

scenario('main_road_map_layer_toggles', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);

  await login(page, '배준호', '0000');
  await waitPaths(page, 'bnd-main', 2); // 메인 칸 2 + 골목 ring 3 함께
  assert.equal(await pathCount(page, 'bnd-alley'), 3);
  await mapTools(page);
  const btn = (name) => page.locator('.map-layers').getByRole('button', { name, exact: true });
  await (await mapTools(page), page.locator('.map-link-hint-row')).getByText('링크 10개').waitFor(); // 5차 B: 링크는 도시를 열면 자동으로 켜진다

  await btn('메인도로').click();
  assert.equal(await btn('메인도로').getAttribute('aria-pressed'), 'false');
  await waitPaths(page, 'bnd-main', 0);
  assert.equal(await pathCount(page, 'bnd-alley'), 3);
  await btn('골목길').click();
  await waitPaths(page, 'bnd-alley', 0);
  await btn('메인도로').click();
  await btn('골목길').click();
  await waitPaths(page, 'bnd-main', 2);
  await waitPaths(page, 'bnd-alley', 3);
  // 굵기: 메인 칸 선이 골목 바운더리보다 굵다
  const w = (cls) => page.locator(`.map-canvas path.${cls}`).first().evaluate((e) => parseFloat(e.getAttribute('stroke-width')));
  assert.ok((await w('bnd-main')) > (await w('bnd-alley')));
  await shots(page, '27-main-road');
});

// 5차 B: 도시를 열면 가져오기 때 올린 링크 SHP(dev_server FakeDrive의 테스트시 link.*)를 바로 띄운다.
// link.dbf: LINK_K 4·5(인덱스 5·6) 빼고 8개, ROAD_K 2·3·5·6·7·8 — 기본 종별 = main_road_k(1·2·3) ∪ 골목(4~9, 2026-11-04 RK8·9 추가)
// → 전부 켜짐 = 8개, 메인(1·2·3) = 0·3·8.
const linkClass = (page, k) => page.locator('.map-link-classes').getByLabel(`RK${k}`, { exact: true });

scenario('main_road_links_auto_load_and_classes', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);

  await login(page, '배준호', '0000');
  const bar = (await mapTools(page));
  await waitLinks(page, 'all', 10); // 파일을 고르지 않아도
  assert.equal(await linkCount(page, 'main'), 3);
  assert.equal(await bar.getByRole('button', { name: '링크', exact: true }).getAttribute('aria-pressed'), 'true');
  await page.locator('.map-link-hint-row').getByText('링크 10개').waitFor();
  assert.ok((await linkStyleOf(page, 'main|0')).width > (await linkStyleOf(page, 'alley|0')).width);

  // 종별: 데이터에 있는 ROAD_K만, RK8(골목)도 켜진 채
  const labels = await page.locator('.map-link-classes label').allTextContents();
  assert.deepEqual(labels, ['RK2', 'RK3', 'RK4', 'RK5', 'RK6', 'RK7', 'RK8']); // 51차: LINK_K 4·5인 RK4 링크 5·6도 지도에
  assert.equal(await linkClass(page, 8).isChecked(), true);
  await linkClass(page, 8).uncheck();
  await waitLinks(page, 'all', 9);
  await linkClass(page, 3).uncheck(); // 인덱스 0·8
  await waitLinks(page, 'all', 7);
  await linkClass(page, 3).check();
  await linkClass(page, 8).check();
  await waitLinks(page, 'all', 10);

  await bar.getByRole('button', { name: '링크', exact: true }).click();
  await waitLinks(page, 'all', 0);
  await bar.getByRole('button', { name: '링크', exact: true }).click(); // 다시 켜면 그대로(메모리)
  await waitLinks(page, 'all', 10);

  // 수동 대안 [링크 SHP 열기]도 그대로
  await page.locator('#map-link-file').setInputFiles(FIX);
  await waitLinks(page, 'all', 10);
  await shots(page, '27-main-road-links');
});

// R27 §6: 기본 종별이 고정 1~7이 아니라 "이 도시 main_road_k ∪ 골목 등급" — 8을 메인에 넣으면 RK8도 켜진 채로.
scenario('main_road_link_filter_follows_city_main_road_k', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await apiCall(page.request, 'city_set_main_road_k', { city_id: cityId, road_k: [1, 2, 3, 8] }, token);
  try {
    await login(page, '배준호', '0000');
    await waitLinks(page, 'all', 10);
    assert.equal(await linkCount(page, 'main'), 4); // 0·3·4·8
    assert.equal(await linkClass(page, 8).isChecked(), true);
  } finally {
    await apiCall(page.request, 'city_set_main_road_k', { city_id: cityId, road_k: [1, 2, 3] }, token); // 원상복구
  }
});

// R27 §7: 다른 도시로 가면 전 도시 링크를 그대로 두지 않는다 — 그 도시에 올린 링크가 없으면 꺼지고 안내.
// 메인도로 바운더리가 없는 도시는 메인도로 칸이 비어 있다(제목 + 한 줄, 표·[구역 자동 배분] 없음).
scenario('main_road_map_clears_links_on_city_change', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  const cityName = `지도시${Date.now() % 100000}`;
  await apiCall(page.request, 'city_create', { name: cityName }, token);

  await login(page, '배준호', '0000');
  const bar = (await mapTools(page));
  await waitLinks(page, 'all', 10);

  await page.locator('.tab', { hasText: cityName }).click();
  await page.locator('.tab.on', { hasText: cityName }).waitFor();
  await waitLinks(page, 'all', 0);
  await page.locator('.map-link-hint-row').getByText('이 도시에 올린 링크 SHP가 없습니다', { exact: false }).waitFor();
  assert.equal(await bar.getByRole('button', { name: '링크', exact: true }).getAttribute('aria-pressed'), 'false');
  const empty = page.locator('.list-main-empty');
  await empty.getByText('메인도로 바운더리가 없습니다').waitFor();
  assert.equal(await empty.locator('h2').textContent(), '메인도로 현황');
  assert.equal(await empty.locator('table').count(), 0);
  assert.equal(await empty.getByRole('button', { name: '구역 자동 배분' }).count(), 0);
  assert.equal(await page.locator('.top .kpi-part[data-k="main_m"]').count(), 0); // KPI 메인도로 줄도 없음(61차: 바운더리 없는 도시 = '구분 없음'만)

  await page.locator('.tab', { hasText: '테스트시' }).click(); // 돌아오면 이 페이지에서 받아 둔 것 그대로
  await waitLinks(page, 'all', 10);
});

// 5차 B 리뷰 1차 #1: 메인 칸을 고른 뒤에도(맨 위로 안 올림) 그 안 골목길 바운더리를 눌러 고를 수 있다.
// 임시 메인 칸 M-TEST가 ZD_001을 덮는다(가운데 39.15,21.035 — ZD_001·ZD_002 밖이라 이름이 안 겹친다).
scenario('map_main_cell_does_not_block_alley_click', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  const ring = [[38.95, 20.95], [39.35, 20.95], [39.35, 21.12], [38.95, 21.12], [38.95, 20.95]];
  await apiCall(page.request, 'boundaries_upsert', { city_id: cityId, rows: [{ bid: 'M-TEST', polygon: [ring], link_count: 0, length_m: 1, kind: 'main' }] }, token);
  try {
    await login(page, '배준호', '0000');
    await page.locator('.list-main tbody tr', { hasText: 'M-TEST' }).locator('td').nth(3).click();
    await page.locator('.list-main tbody tr.selected', { hasText: 'M-TEST' }).waitFor();
    // 행 클릭 → 지도가 M-TEST로 확대(애니메이션 뒤 moveend마다 이름을 다시 그린다) — 이름이 멈출 때까지 다시 잡는다.
    await page.waitForTimeout(800);
    const label = page.locator('.map-canvas .bnd-label', { hasText: 'ZD_001' }).first().locator('span');
    await label.scrollIntoViewIfNeeded();
    const box = await label.boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.locator('.list tbody tr.selected', { hasText: 'ZD_001' }).waitFor();
  } finally {
    await apiCall(page.request, 'boundaries_delete', { city_id: cityId, bids: ['M-TEST'] }, token);
  }
});

// 5차 B 리뷰 1차 #3: 받은 링크 SHP는 브라우저(Cache API)에 보관 — 다시 열어도 asset_get을 다시 안 부른다.
// 받다 끊기면 원인 문구 + [다시 시도].
scenario('map_links_kept_in_browser_and_retry', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await linkCompact(page.request, { drop: true }); // 경량 파일 없이 시작 — 관리자가 처음 열면 원본을 받고 경량을 만든다
  let gets = 0;
  page.on('request', (r) => r.url().endsWith('/api') && r.postDataJSON?.()?.action === 'asset_get' && gets++);

  await login(page, '배준호', '0000');
  await waitLinks(page, 'all', 10);
  assert.equal(gets, 2); // .shp·.dbf
  await waitKeptKsl(page); // 만든 경량 파일을 올리고 보관(원본 보관본은 그때 지운다)
  await page.reload();
  await waitLinks(page, 'all', 10);
  assert.equal(gets, 2); // 브라우저 보관본

  // 보관본을 지우고 받기를 끊는다 → 회선 문구 + [다시 시도]
  await page.evaluate(() => caches.delete('ksa-links-v1'));
  const cut = (route) => (route.request().postDataJSON()?.action === 'asset_get' ? route.abort() : route.fallback());
  await page.route('**/api', cut);
  await page.reload();
  // 리뷰 I3: 실패 안내·[다시 시도]는 [레이어·설정]을 안 열어도 지도 위에 보인다(터치 기기엔 툴팁이 없다)
  await page.locator('.map-link-hint-row').getByText('회선이 느려 링크를 다 받지 못했습니다').waitFor();
  assert.equal(await page.locator('.map-card').getByRole('button', { name: '레이어·설정' }).getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('.map-layers').isVisible(), false);
  assert.equal(await linkCount(page, 'all'), 0);
  await page.unroute('**/api', cut);
  await page.locator('.map-link-hint-row').getByRole('button', { name: '다시 시도' }).click();
  await waitLinks(page, 'all', 10);
  assert.equal(await page.locator('.map-link-hint-row').getByRole('button', { name: '다시 시도' }).isVisible(), false);
});

// 20차: md5 확인·읽기는 worker에서 — 받다 깨진 바이트(md5 다름)는 회선 문구, 보관도 안 한다. 다시 시도하면 정상.
scenario('map_links_worker_md5_mismatch_not_kept', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  const workers = [];
  page.on('worker', (w) => workers.push(w.url()));
  await login(page, '배준호', '0000');
  await waitLinks(page, 'all', 10);
  assert.ok(workers.some((u) => u.endsWith('/js/lib/linkworker.js')), JSON.stringify(workers));
  await waitCompact(page.request, token, cityId); // 21차: 경량 파일도 깨져 받는다 → 원본으로 → 원본도 깨짐

  await page.evaluate(() => caches.delete('ksa-links-v1'));
  const corrupt = async (route) => {
    if (route.request().postDataJSON()?.action !== 'asset_get') return route.fallback();
    const res = await route.fetch();
    const body = Buffer.from(await res.body());
    body[body.length - 1] ^= 0xff;
    await route.fulfill({ response: res, body });
  };
  await page.route('**/api', corrupt);
  await page.reload();
  const bar = (await mapTools(page));
  await page.locator('.map-link-hint-row').getByText('회선이 느려 링크를 다 받지 못했습니다').waitFor();
  assert.equal(await linkCount(page, 'all'), 0);
  assert.equal(await page.evaluate(async () => (await (await caches.open('ksa-links-v1')).keys()).length), 0);
  await page.unroute('**/api', corrupt);
  await page.locator('.map-link-hint-row').getByRole('button', { name: '다시 시도' }).click();
  await waitLinks(page, 'all', 10);
  await waitKeptKsl(page);
  assert.deepEqual((await keptNames(page)).filter((n) => !n.endsWith('.ksl')), []); // 경량만 보관
});

// 리뷰 M5: worker를 못 쓸 때(Worker 없음 / linkworker.js 로드 실패 → onerror) 화면 스레드에서 읽는다 — 링크가 그려지고 보관도 된다.
scenario('map_links_worker_fallback', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await linkCompact(page.request, { drop: true }); // 21차: 경량 만들기(gzip)·풀기도 화면 스레드에서 되는지
  const clear = (p) => p.evaluate(() => caches.delete('ksa-links-v1'));

  // 1) Worker 자체가 없음
  await page.addInitScript(() => { delete window.Worker; });
  await login(page, '배준호', '0000');
  await waitLinks(page, 'all', 10);
  await waitKeptKsl(page);
  await clear(page);

  // 2) worker 파일을 못 받음 → onerror에서 화면 스레드로
  const p2 = await page.context().newPage();
  const errors = [];
  p2.on('pageerror', (e) => errors.push(e.message));
  let aborted = 0;
  await p2.route('**/linkworker.js', (r) => { aborted++; return r.abort(); });
  await p2.goto(BASE);
  await waitLinks(p2, 'all', 10);
  assert.ok(aborted > 0, 'linkworker.js 요청이 없었다');
  await waitKeptKsl(p2); // 경량 파일을 받아 화면 스레드에서 풀고 보관
  assert.deepEqual(errors, []);
  await p2.close();
});

// 21차: 관리자가 도시를 열면 경량 파일(.ksl)을 만들어 원본 옆에 올린다 → 조사자는 그것만 받고, 같은 링크·같은 색으로 그린다.
// 원본 SHP·DBF는 Drive에 그대로. 화면 버전도 헤더에 보인다.
const linkDraw = (p) => p.evaluate(() => document.querySelector('.map-canvas canvas.map-links')?.dataset.links ?? '');
const waitDone = (p) => p.waitForFunction(([f]) => eval(f)('done') > 0, [LINK_SUM]);

scenario('map_links_compact_admin_then_surveyor', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await setManualDone(page.request, token, cityId, 'ZD_001', true); // 완료 색도 같은지
  try {
    await linkCompact(page.request, { drop: true, tail: false });
    const adminGets = assetGets(page);
    await login(page, '배준호', '0000');
    await waitLinks(page, 'all', 10);
    await waitDone(page);
    const adminDraw = await linkDraw(page);
    assert.deepEqual(adminGets.sort(), ['link.dbf', 'link.shp']);
    const compact = await waitCompact(page.request, token, cityId);
    assert.match(compact.name, /^links-v2-[0-9a-f]{32}-[0-9a-f]{32}\.ksl$/); // 45차 판 2(번호표)
    const paths = await drivePaths(page.request, true);
    for (const n of ['link.shp', 'link.dbf', 'link.shx', compact.name]) assert.ok(paths.some((p) => p.endsWith(`네트워크_링크/테스트시/${n}`)), n); // 원본 그대로 + 옆에 경량
    assert.equal(paths.filter((p) => p.endsWith('.ksl')).length, 1);
    const ver = await page.locator('meta[name="app-version"]').getAttribute('content');
    assert.match(ver, /^v\d+$/);
    await page.locator('.app-ver').getByText(`version.${ver.replace(/^v/, '')}`).waitFor();

    const ctx = await page.context().browser().newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const sv = await ctx.newPage();
      const errors = [];
      sv.on('pageerror', (e) => errors.push(e.message));
      const gets = assetGets(sv);
      await login(sv, '김봉근', '1111');
      await openMap(sv); // 36차: 조사자는 지도가 접혀 시작 — 펼쳐야 지도를 만든다
      await waitLinks(sv, 'all', 10);
      await waitDone(sv);
      assert.deepEqual(gets, [compact.name]); // 경량만 받는다
      assert.equal(await linkDraw(sv), adminDraw); // 같은 링크·같은 색(묶음별 개수·색·굵기)
      await waitKeptKsl(sv);
      assert.deepEqual(await keptNames(sv), [compact.name]);
      await sv.reload(); // 보관본으로 — 다시 안 받는다
      await waitLinks(sv, 'all', 10);
      assert.deepEqual(gets, [compact.name]);
      await sv.locator('.app-ver').getByText(`version.${ver.replace(/^v/, '')}`).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  } finally {
    await setManualDone(page.request, token, cityId, 'ZD_001', false);
  }
});

// 21차: 원본이 바뀌면(DBF md5) 경량은 낡음 → 조사자는 원본으로(지도는 그대로), 관리자가 열면 새로 만들어 옛 것을 지운다.
// 경량이 받다 깨지면(md5 다름)도 원본으로.
scenario('map_links_compact_stale_fallback_regenerated', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  const fresh = async () => {
    const ctx = await page.context().browser().newContext({ viewport: { width: 1280, height: 800 } });
    const p = await ctx.newPage();
    return { ctx, p, gets: assetGets(p) };
  };
  try {
    await linkCompact(page.request, { drop: true, tail: false });
    await login(page, '배준호', '0000');
    await waitLinks(page, 'all', 10);
    const old = await waitCompact(page.request, token, cityId);

    // 받다 깨진 경량 → 원본으로 그린다
    const a = await fresh();
    await a.p.route('**/api', async (route) => {
      if (route.request().postDataJSON()?.name !== old.name) return route.fallback();
      const res = await route.fetch();
      const body = Buffer.from(await res.body());
      body[body.length - 1] ^= 0xff;
      await route.fulfill({ response: res, body });
    });
    await login(a.p, '김봉근', '1111');
    await openMap(a.p); // 36차: 조사자는 지도가 접혀 시작 — 펼쳐야 지도를 만든다
    await waitLinks(a.p, 'all', 10);
    assert.deepEqual(a.gets.sort(), ['link.dbf', 'link.shp', old.name].sort());
    await a.ctx.close();

    await linkCompact(page.request, { tail: true }); // 원본 DBF가 바뀜
    assert.equal((await apiCall(page.request, 'link_files', { city_id: cityId }, token)).compact, null);
    const b = await fresh();
    await login(b.p, '김봉근', '1111');
    await openMap(b.p); // 36차: 조사자는 지도가 접혀 시작 — 펼쳐야 지도를 만든다
    await waitLinks(b.p, 'all', 10);
    assert.deepEqual(b.gets.sort(), ['link.dbf', 'link.shp']); // 낡은 경량은 안 받는다
    await b.ctx.close();

    const c = await fresh(); // 관리자 → 새로 만든다
    await login(c.p, '배준호', '0000');
    await waitLinks(c.p, 'all', 10);
    const now = await waitCompact(page.request, token, cityId, old.name);
    assert.notEqual(now.name, old.name);
    assert.equal((await drivePaths(page.request, true)).filter((p) => p.endsWith('.ksl')).length, 1); // 옛 것은 휴지통으로
    await c.ctx.close();

    const d = await fresh();
    await login(d.p, '김봉근', '1111');
    await openMap(d.p); // 36차: 조사자는 지도가 접혀 시작 — 펼쳐야 지도를 만든다
    await waitLinks(d.p, 'all', 10);
    assert.deepEqual(d.gets, [now.name]);
    await d.ctx.close();
  } finally {
    await linkCompact(page.request, { tail: false, drop: true });
  }
});

// 5차 B: 완료 바운더리·링크는 완료 색(클래스), 바운더리 안쪽을 눌러도 선택(행 강조), 가운데 이름.
scenario('map_done_color_interior_click_label', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await setManualDone(page.request, token, cityId, 'ZD_001', true);
  try {
    await login(page, '배준호', '0000');
    await waitPaths(page, 'bnd-done', 1); // ZD_001(ring 1개)
    assert.equal(await pathCount(page, 'bnd-alley.bnd-planned'), 2); // ZD_002 ring 2개
    await waitLinks(page, 'done', 6); // ZD_001 안 링크 0·1·3·4(RK8 — 이제 기본 종별에 들어감)·5·6(51차: LINK_K 4·5도)
    await page.locator('.map-legend').getByText('완료 링크').waitFor();
    const label = page.locator('.map-canvas .bnd-label', { hasText: 'ZD_002' }).first();
    await label.waitFor();
    await page.locator('.map-canvas .bnd-label', { hasText: 'ZD_001' }).waitFor({ timeout: MAP_WAIT });
    assert.equal(await page.locator('.map-canvas .bnd-label', { hasText: 'M-9978-7170-14' }).count(), 1);

    // 이름 바로 위(= 폴리곤 가운데)를 눌러도 밑 폴리곤이 받는다 → 골목길 표의 ZD_002 행 강조
    await label.scrollIntoViewIfNeeded();
    const box = await label.locator('span').boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.locator('.list tbody tr.selected', { hasText: 'ZD_002' }).waitFor();
    assert.equal(await page.locator('tbody tr.selected').count(), 1);
    // 행을 누르면 강조가 그 행으로
    await page.locator('.list tbody tr', { hasText: 'ZD_001' }).locator('td').nth(3).click();
    await page.locator('.list tbody tr.selected', { hasText: 'ZD_001' }).waitFor();
    assert.equal(await page.locator('tbody tr.selected').count(), 1);
    await shots(page, '28-map-done-label');
  } finally {
    await setManualDone(page.request, token, cityId, 'ZD_001', false);
  }
});

// ---- 8차: 링크 캔버스 — 먼 축척에서도 보인다 ----
// 합성 링크 SHP(PolyLine)+DBF(LINK_LEN·ROAD_K·LINK_K)를 임시 폴더에 쓴다: 테스트시 주변 box에 n개, 링크마다 점 pts개
// (크기 ≈ len도), ROAD_K 2~8 돌려 가며. [링크 SHP 열기](#map-link-file — 폴더 고르기)로 넣는다. 끝나면 rmSync(dir).
function writeManyLinks(n, { box = [38.6, 20.6, 39.8, 21.5], pts = 2, len = 0.002 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ksa-many-'));
  const recBytes = 8 + 44 + 4 + pts * 16;
  const shp = Buffer.alloc(100 + n * recBytes);
  shp.writeInt32BE(9994, 0);
  shp.writeInt32BE(shp.length / 2, 24);
  shp.writeInt32LE(1000, 28);
  shp.writeInt32LE(3, 32);
  box.forEach((v, i) => shp.writeDoubleLE(v, 36 + i * 8));
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  let o = 100;
  for (let i = 0; i < n; i++) {
    const x = box[0] + rnd() * (box[2] - box[0]);
    const y = box[1] + rnd() * (box[3] - box[1]);
    const dx = (rnd() - 0.5) * len * 2;
    const dy = (rnd() - 0.5) * len * 2;
    shp.writeInt32BE(i + 1, o);
    shp.writeInt32BE((recBytes - 8) / 2, o + 4);
    const c = o + 8;
    shp.writeInt32LE(3, c);
    [Math.min(x, x + dx), Math.min(y, y + dy), Math.max(x, x + dx), Math.max(y, y + dy)].forEach((v, k) => shp.writeDoubleLE(v, c + 4 + k * 8));
    shp.writeInt32LE(1, c + 36);
    shp.writeInt32LE(pts, c + 40);
    shp.writeInt32LE(0, c + 44);
    for (let k = 0; k < pts; k++) {
      shp.writeDoubleLE(x + (dx * k) / (pts - 1), c + 48 + k * 16);
      shp.writeDoubleLE(y + (dy * k) / (pts - 1), c + 56 + k * 16);
    }
    o += recBytes;
  }
  const fields = [['LINK_LEN', 8], ['ROAD_K', 2], ['LINK_K', 2]];
  const headerLen = 32 + fields.length * 32 + 1;
  const recLen = 1 + 12;
  const dbf = Buffer.alloc(headerLen + n * recLen + 1, 0x20);
  dbf.fill(0, 0, headerLen);
  dbf[0] = 3;
  dbf.writeUInt32LE(n, 4);
  dbf.writeUInt16LE(headerLen, 8);
  dbf.writeUInt16LE(recLen, 10);
  fields.forEach(([name, l], k) => {
    dbf.write(name, 32 + k * 32, 'latin1');
    dbf[32 + k * 32 + 11] = 'N'.charCodeAt(0);
    dbf[32 + k * 32 + 16] = l;
  });
  dbf[headerLen - 1] = 0x0d;
  for (let i = 0; i < n; i++) dbf.write(`${'200'.padStart(8)}${String(2 + (i % 7)).padStart(2)} 1`, headerLen + i * recLen + 1, 'latin1');
  dbf[dbf.length - 1] = 0x1a;
  writeFileSync(join(dir, 'many_link.shp'), shp);
  writeFileSync(join(dir, 'many_link.dbf'), dbf);
  return dir;
}

// 캔버스에서 칠해진 픽셀 수(알파 > 0)
const linkPixels = (page) =>
  page.locator('.map-canvas canvas.map-links').evaluate((c) => {
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let k = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i]) k++;
    return k;
  });

// 축소: 화면 안 링크 수(data-links n)가 바뀔 때까지 기다린다(확대 애니메이션 뒤 moveend에서 다시 그림).
async function zoomOutUntil(page, done, max = 6) {
  for (let i = 0; i < max && !(await done()); i++) {
    const before = await linkCount(page, 'all');
    await page.locator('.leaflet-control-zoom-out').click();
    await page.waitForFunction(([f, b]) => eval(f)('all') !== b, [LINK_SUM, before]).catch(() => {});
  }
}

// 사용자 요청 "먼 축척에서도 링크가 보여야": 화면 안 4000개가 넘어도 그린다(예전엔 '확대하면 보입니다'로 비움).
// 캔버스는 누를 수 없음 — 링크 위로 바운더리 이름 자리를 눌러도 밑 폴리곤이 받는다. 종별 끄기·링크 끄기도 그대로.
scenario('map_links_canvas_far_zoom', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  const N = 20_000;
  const dir = writeManyLinks(N);
  try {
    await login(page, '배준호', '0000');
    const bar = (await mapTools(page));
    await waitLinks(page, 'all', 10);
    await page.locator('#map-link-file').setInputFiles(dir);
    await page.locator('.map-link-hint-row').getByText(`링크 ${N.toLocaleString('en-US')}개`).waitFor();
    // 링크가 덮은 바운더리: 이름 자리(링크 캔버스·이름 둘 다 누를 수 없음) 클릭 → 밑 바운더리 선택
    assert.ok((await linkCount(page, 'all')) > 100);
    const label = page.locator('.map-canvas .bnd-label', { hasText: 'ZD_002' }).first();
    await label.scrollIntoViewIfNeeded();
    const box = await label.locator('span').boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.locator('.list tbody tr.selected', { hasText: 'ZD_002' }).waitFor();

    await zoomOutUntil(page, async () => (await linkCount(page, 'all')) === N);
    assert.equal(await linkCount(page, 'all'), N); // 전부 화면 안 — 4000개 제한 없음
    assert.equal(await bar.getByText('확대하면 보입니다', { exact: false }).count(), 0);
    await page.locator('.map-link-hint-row').getByText(`링크 ${N.toLocaleString('en-US')}개`).waitFor();
    assert.ok((await linkPixels(page)) > 5000, '캔버스가 칠해짐');
    assert.equal((await linkStyleOf(page, 'alley|0')).width, 1); // 많으면 가늘게(최소 1px)

    // 종별 끄기 → 그만큼 빠짐(RK2~8 7가지 돌려 가며) · 링크 끄기 → 비움
    await linkClass(page, 2).uncheck();
    await waitLinks(page, 'all', N - Math.ceil(N / 7));
    await linkClass(page, 2).check();
    await waitLinks(page, 'all', N);
    await (await mapTools(page)).getByRole('button', { name: '링크', exact: true }).click();
    await waitLinks(page, 'all', 0);
    assert.equal(await linkPixels(page), 0);
    await (await mapTools(page)).getByRole('button', { name: '링크', exact: true }).click();
    await waitLinks(page, 'all', N);

    await shots(page, '31-map-links-far'); // 끝에서 — 390px 폭 검사가 지도 크기(화면 안 링크 수)를 바꾼다
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 리뷰 I3: 선이 지도 위 제자리에 그려지는가 — 이동·확대한 뒤 픽스처 링크 첫 구간의 가운데(Leaflet이 계산한 화면 점)에
// 캔버스 픽셀이 칠해져 있어야 한다(변환 부호·원점·pane 위치가 틀리면 빈 칸). 구글은 가짜 스텁 투영이 메르카토르가 아니라 여기선 못 본다.
scenario('map_links_canvas_aligned', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  const fx = (n) => { const b = readFileSync(join(FIX, n)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); };
  const pk = packLinks(fx('link.shp'), fx('link.dbf'));
  const s0 = pk.partOff[pk.linkPart[0]];
  const mid = [(pk.coords[s0 * 2] + pk.coords[s0 * 2 + 2]) / 2, (pk.coords[s0 * 2 + 1] + pk.coords[s0 * 2 + 3]) / 2]; // [lon, lat]
  await login(page, '배준호', '0000');
  await waitLinks(page, 'all', 10);
  for (const [dx, dy, z] of [[0.004, -0.003, 16], [-0.02, 0.015, 13]]) {
    await page.evaluate(([lon, lat, zz]) => {
      document.querySelector('canvas.map-links').dataset.links = '';
      document.querySelector('.map-canvas').__lmap.setView([lat, lon], zz, { animate: false });
    }, [mid[0] + dx, mid[1] + dy, z]);
    await page.waitForFunction(() => document.querySelector('canvas.map-links').dataset.links !== '');
    const hit = await page.evaluate(([lon, lat]) => {
      const m = document.querySelector('.map-canvas').__lmap;
      const c = document.querySelector('canvas.map-links');
      const pt = m.latLngToContainerPoint([lat, lon]);
      const r = c.width / c.clientWidth;
      const d = c.getContext('2d').getImageData(Math.round(pt.x * r) - 1, Math.round(pt.y * r) - 1, 3, 3).data;
      let a = 0;
      for (let i = 3; i < d.length; i += 4) a = Math.max(a, d[i]);
      // 캔버스 픽셀 (x, y) = 화면 컨테이너 점 (x, y)이려면 캔버스가 지도 컨테이너와 같은 자리에 있어야 한다
      const cr = c.getBoundingClientRect();
      const mr = m.getContainer().getBoundingClientRect();
      return { a, x: pt.x, y: pt.y, w: c.clientWidth, off: Math.max(Math.abs(cr.left - mr.left), Math.abs(cr.top - mr.top)) };
    }, mid);
    assert.ok(hit.x > 0 && hit.x < hit.w, JSON.stringify(hit));
    assert.ok(hit.a > 0, `z${z}: 링크 자리에 픽셀 없음 ${JSON.stringify(hit)}`);
    assert.ok(hit.off < 0.5, `z${z}: 캔버스가 지도와 어긋남 ${JSON.stringify(hit)}`);
  }
});

// 리야드급(약 45만) 성능: 합성 30만 링크(점 4개)를 전부 보이는 축척에서 다시 그리는 시간 — data-ms(고르기+경로+stroke)와
// 다음 프레임까지(래스터 포함). 목표 < 150 ms. PERF=1일 때만(30만 SHP 만들기·읽기가 몇 초 걸린다).
scenario('map_links_canvas_perf_300k', async (page) => {
  if (!process.env.PERF) return;
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  const N = 300_000;
  const dir = writeManyLinks(N, { box: [38.8, 20.7, 39.4, 21.3], pts: 4, len: 0.001 });
  try {
    await login(page, '배준호', '0000');
    await waitLinks(page, 'all', 10);
    await page.locator('#map-link-file').setInputFiles(dir);
    await (await mapTools(page), page.locator('.map-link-hint-row')).getByText(`링크 ${N.toLocaleString('en-US')}개`).waitFor({ timeout: 60_000 });
    await zoomOutUntil(page, async () => (await linkCount(page, 'all')) === N);
    assert.equal(await linkCount(page, 'all'), N);
    const full = Number(await page.locator('canvas.map-links').getAttribute('data-ms'));
    const runs = [];
    for (let i = 0; i < 5; i++) {
      runs.push(await page.evaluate(async () => {
        const box = document.querySelector('.map-link-classes input[value="5"]');
        const t = performance.now();
        box.click(); // 끄기 → 다시 그림(동기)
        const sync = Number(document.querySelector('canvas.map-links').dataset.ms);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const frame = performance.now() - t;
        box.click(); // 원래대로
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        return { sync, frame };
      }));
    }
    console.log(`     perf 300k: full redraw ${full} ms; toggles ${runs.map((r) => `${r.sync}/${r.frame.toFixed(0)}`).join(', ')} ms (sync/frame)`);
    assert.ok(full < 300, `${full} ms`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 6차 B: 지도 색·굵기 설정 · 구글 지도 ----
// 스타일은 DB settings(모든 시나리오 공유)라 시나리오마다 finally에서 기본값으로 되돌린다.
const resetMapStyle = (request, token) => apiCall(request, 'settings_set', { key: 'map_style', value: DEFAULT_MAP_STYLE }, token);
const strokeOf = (page, cls) =>
  page.locator(`.map-canvas path.${cls}`).first().evaluate((e) => [e.getAttribute('stroke').toLowerCase(), parseFloat(e.getAttribute('stroke-width'))]);
const waitStroke = (page, cls, color) =>
  page.waitForFunction(([c, k]) => document.querySelector(`.map-canvas path.${c}`)?.getAttribute('stroke').toLowerCase() === k, [cls, color]);

async function loginAt(page, url, name, pin) {
  await page.goto(url);
  await page.getByLabel('이름').selectOption(name);
  await page.getByLabel('PIN').fill(pin);
  await page.getByRole('button', { name: '들어가기' }).click();
}

// 키 없음 = Leaflet 그대로 + 관리자 한 줄 안내. [지도 설정]: 바꾸면 바로 보이고, 닫으면 되돌리고, 저장하면 새로 열어도 남는다.
scenario('map_style_dialog_preview_save_default', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  try {
    await login(page, '배준호', '0000');
    const bar = (await mapTools(page));
    await mapPaths(page).first().waitFor({ timeout: MAP_WAIT });
    await bar.getByText('구글 지도 키를 넣으면 위성 지도로 바뀝니다').waitFor();
    assert.equal(await bar.getByRole('button', { name: '위성' }).isVisible(), false);
    assert.deepEqual(await strokeOf(page, 'bnd-alley.bnd-planned'), ['#6b7684', 1.5]); // 기본 = 예전 모양(58차 선 색 기본 '상태 색')

    const open = async () => {
      await mapTools(page); // 다시 읽은 뒤엔 팝오버가 닫혀 있다
      await bar.getByRole('button', { name: '지도 설정' }).click();
      const dlg = page.locator('dialog.map-style-dlg');
      await dlg.getByRole('heading', { name: '지도 설정' }).waitFor();
      return dlg;
    };
    let dlg = await open();
    await dlg.locator('#ms-alley-planned-color').fill('#ff0000');
    await dlg.locator('#ms-alley-planned-width').fill('6');
    await waitStroke(page, 'bnd-alley.bnd-planned', '#ff0000'); // 미리보기
    assert.deepEqual(await strokeOf(page, 'bnd-alley.bnd-planned'), ['#ff0000', 6]);
    await shots(page, '29-map-style-dialog');
    await page.setViewportSize({ width: 1280, height: 800 }); // 27차: ≤900px에선 지도 도구가 [지도 도구]로 접힌다
    await dlg.getByRole('button', { name: '닫기' }).click(); // 저장 안 함 → 되돌림
    await waitStroke(page, 'bnd-alley.bnd-planned', '#6b7684');

    dlg = await open();
    await dlg.locator('#ms-alley-planned-width').fill('20');
    await dlg.getByRole('button', { name: '저장' }).click();
    await dlg.getByText('굵기는 0.5~12, 채움은 0~1 사이로 넣어 주세요').waitFor();
    await dlg.locator('#ms-alley-planned-width').fill('5');
    await dlg.locator('#ms-link-main-color').fill('#0000ff');
    await dlg.getByRole('button', { name: '저장' }).click();
    await dlg.waitFor({ state: 'detached' });
    await page.reload();
    await mapPaths(page).first().waitFor({ timeout: MAP_WAIT });
    assert.deepEqual(await strokeOf(page, 'bnd-alley.bnd-planned'), ['#6b7684', 5]); // 저장 = 새로 열어도
    await page.waitForFunction(() => JSON.parse(document.querySelector('.map-canvas canvas.map-links')?.dataset.links || '{}')['main|0']?.color?.toLowerCase() === '#0000ff');

    dlg = await open();
    await dlg.getByRole('button', { name: '기본값으로' }).click();
    assert.equal(await dlg.locator('#ms-alley-planned-width').inputValue(), '1.5');
    await dlg.getByRole('button', { name: '저장' }).click();
    await dlg.waitFor({ state: 'detached' });
    await page.waitForFunction(() => JSON.parse(document.querySelector('.map-canvas canvas.map-links')?.dataset.links || '{}')['main|0']?.color?.toLowerCase() === '#1b2430');
  } finally {
    await resetMapStyle(page.request, token);
  }
});

scenario('map_style_settings_admin_only', async (page) => {
  await login(page, '김봉근', '1111');
  await openMap(page); // 36차: 조사자는 지도가 접혀 시작 — 펼쳐야 지도를 만든다
  await mapPaths(page).first().waitFor({ timeout: MAP_WAIT });
  const bar = (await mapTools(page));
  assert.equal(await bar.getByRole('button', { name: '지도 설정' }).isVisible(), false);
  assert.equal(await bar.getByText('구글 지도 키를 넣으면').count(), 0);
  const { token } = await apiCall(page.request, 'login', { name: '김봉근', pin: '1111' });
  const res = await page.request.post(`${BASE}api`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { action: 'settings_set', key: 'map_style', value: DEFAULT_MAP_STYLE },
  });
  assert.equal(res.status(), 403);
});

// 키가 있으면 구글(dev_server 가짜 스텁 — ?gmaps=fake가 map_settings 키를 채운다): 설정한 색·굵기로 폴리곤·링크, 클릭 선택,
// 레이어 토글, 위성/지도 전환, 이름 라벨. Leaflet은 안 만든다.
scenario('map_google_engine_uses_style', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await setManualDone(page.request, token, cityId, 'ZD_001', true);
  const style = structuredClone(DEFAULT_MAP_STYLE);
  style.alley.done = { color: '#00aa00', width: 3, fill: 0.5 };
  style.link.done = { color: '#ff00ff' };
  style.link.main = { color: '#0000ff', width: 7 };
  await apiCall(page.request, 'settings_set', { key: 'map_style', value: style }, token);
  try {
    await loginAt(page, `${BASE}?gmaps=fake`, '배준호', '0000');
    const bar = (await mapTools(page));
    await waitLinks(page, 'all', 10); // 링크 자동 불러오기도 그대로 — 8차: 구글 OverlayView 캔버스 한 장
    assert.equal(await page.locator('.fake-gmap-pane > canvas.map-links').count(), 1);
    assert.equal(await page.evaluate(() => window.__gm.polylines.size), 0);
    assert.equal(await page.locator('.leaflet-container').count(), 0);
    // 58차: 바운더리 흰 테두리(9차 casing 폴리곤) 없음 — 폴리곤은 바운더리 링마다 하나, 선은 기본 '상태 색'(= 채움 색, 58차 전 그대로)
    const polys = () => page.evaluate(() => [...window.__gm.polygons].map((p) => p.opts).filter((o) => o.clickable));
    assert.equal(await page.evaluate(() => [...window.__gm.polygons].filter((p) => !p.opts.clickable || p.opts.strokeColor?.toLowerCase() === '#ffffff').length), 0);
    assert.ok((await polys()).every((o) => o.strokeColor === o.fillColor), JSON.stringify((await polys())[0]));
    const done = (await polys()).filter((o) => o.fillColor === '#00aa00');
    assert.equal(done.length, 1); // ZD_001 ring 1
    assert.deepEqual([done[0].strokeWeight, done[0].fillOpacity, done[0].zIndex], [3, 0.5, 2]);
    assert.equal((await polys()).filter((o) => o.zIndex === 1).length, 2); // 메인 칸 2 — 골목보다 밑
    assert.equal(await linkCount(page, 'done'), 6); // 완료 링크(ZD_001 안 0·1·3·4·5·6 — 51차 LINK_K 4·5도) — 색만
    assert.deepEqual(await linkStyleOf(page, 'main|1'), { n: 2, color: '#ff00ff', width: 7 }); // 굵기는 종류 그대로(메인 0·3)
    assert.deepEqual(await linkStyleOf(page, 'main|0'), { n: 1, color: '#0000ff', width: 7 }); // 완료 아닌 메인 링크(8)
    assert.equal(await page.locator('canvas.map-links').evaluate((c) => getComputedStyle(c).pointerEvents), 'none');
    await page.locator('.map-canvas .gmap-label', { hasText: 'ZD_002' }).waitFor({ timeout: MAP_WAIT });
    assert.equal(await bar.getByText('구글 지도 키를 넣으면').isVisible(), false);

    // 클릭 → 행 선택(같은 'boundary:focus'), 고른 바운더리는 굵게·맨 위, 툴팁은 글자로
    await page.evaluate(() => {
      const p = [...window.__gm.polygons].find((x) => x.opts.fillColor === '#00aa00');
      google.maps.event.trigger(p, 'click', { latLng: null });
    });
    await page.locator('.list tbody tr.selected', { hasText: 'ZD_001' }).waitFor();
    const sel = (await polys()).find((o) => o.fillColor === '#00aa00');
    assert.deepEqual([sel.strokeWeight, sel.zIndex], [4.5, 3]);
    // 말풍선 윗줄(ID·담당·연장·상태) + 아랫줄(시작일·완료일)
    assert.match(await page.evaluate(() => window.__gm.info.content.querySelector('.tip-main').textContent), /^ZD_001 · 김봉근 · .* · 완료$/);
    assert.match(await page.evaluate(() => window.__gm.info.content.querySelector('.tip-dates').textContent), /^시작일 .+ · 완료일 .+$/);
    assert.equal(await page.evaluate(() => window.__gm.info.opts.disableAutoPan), true);
    await page.evaluate(() => google.maps.event.trigger(window.__gm.map, 'click', {})); // 빈 곳 클릭 → 닫힘
    assert.equal(await page.evaluate(() => window.__gm.info), null);
    // 이동(idle)하면 같은 캔버스에 다시 그린다(새로 만들지 않음)
    await page.evaluate(() => (window.__keep = document.querySelector('canvas.map-links')));
    await page.evaluate(() => google.maps.event.trigger(window.__gm.map, 'idle'));
    assert.equal(await page.evaluate(() => document.querySelector('canvas.map-links') === window.__keep), true);
    await waitLinks(page, 'all', 10);

    // 위성 ↔ 지도
    const sat = bar.getByRole('button', { name: '위성' });
    assert.equal(await sat.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.evaluate(() => window.__gm.map.mapTypeId), 'hybrid');
    await sat.click();
    assert.equal(await sat.getAttribute('aria-pressed'), 'false');
    assert.equal(await page.evaluate(() => window.__gm.map.mapTypeId), 'roadmap');

    // 레이어 토글
    await bar.getByRole('button', { name: '골목길', exact: true }).click();
    await page.waitForFunction(() => [...window.__gm.polygons].every((p) => p.opts.zIndex === 1));
    assert.equal((await polys()).length, 2);
    await bar.getByRole('button', { name: '링크', exact: true }).click();
    await waitLinks(page, 'all', 0);
    await bar.getByRole('button', { name: '골목길', exact: true }).click();
    await bar.getByRole('button', { name: '링크', exact: true }).click();
    await page.waitForFunction(() => window.__gm.polygons.size === 5); // 58차: 흰 테두리 짝 없음
    await waitLinks(page, 'all', 10);
    await shots(page, '30-map-google-fake');
  } finally {
    await setManualDone(page.request, token, cityId, 'ZD_001', false);
    await resetMapStyle(page.request, token);
  }
});

// 구글이 키를 거부하면(gm_authFailure) Leaflet으로 되돌아가고 관리자에게 이유 한 줄.
scenario('map_google_rejected_falls_back_to_leaflet', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await loginAt(page, `${BASE}?gmaps=reject`, '배준호', '0000');
  await (await mapTools(page)).getByText('구글 지도 키가 거부돼 기본 지도로 보입니다', { exact: false }).waitFor();
  await mapPaths(page).first().waitFor({ timeout: MAP_WAIT });
  assert.equal(await mapPaths(page).count(), 3);
  assert.equal(await (await mapTools(page)).getByRole('button', { name: '위성' }).isVisible(), false);
  await waitLinks(page, 'all', 10);

  // 리뷰 I1: 거부된 뒤 새 키를 저장해도 이 페이지는 옛 키 스크립트 — 새로고침 안내만, Leaflet 그대로
  try {
    await (await mapTools(page)).getByRole('button', { name: '지도 설정' }).click();
    const dlg = page.locator('dialog.map-style-dlg');
    await dlg.locator('#ms-maps-key').fill('AIzaNewKey_123');
    await dlg.getByRole('button', { name: '저장' }).click();
    await dlg.waitFor({ state: 'detached' });
    await (await mapTools(page)).getByText('새 키는 페이지를 새로 열면 적용됩니다').waitFor();
    assert.equal(await mapPaths(page).count(), 3);
    assert.equal(await page.locator('.leaflet-container').count(), 1);
  } finally {
    await apiCall(page.request, 'settings_set', { key: 'maps_api_key', value: '' }, token); // 다른 시나리오는 키 없음
  }
});

// ---- 9차 ----
// 조사구역 지도 전체 보기: 같은 카드(같은 지도·레이어·토글·범례·링크 캔버스)를 헤더 밑부터 화면 가득. 해시 &view=map(새로고침 유지),
// [현황으로 돌아가기]로 카드 자리로. 지도 크기는 엔진이 다시 잰다(Leaflet getSize = 컨테이너, 링크 캔버스도 같은 크기).
// 41차: [지도 전체 보기] → [지도 최대화](⤢), [현황으로 돌아가기] → [원래 크기]. 최대화 = 화면 전체(사이드바·윗줄 위).
const fullBtn = (page) => page.locator('.map-card').getByRole('button', { name: '지도 최대화' });
const backBtn = (page) => page.locator('.map-card').getByRole('button', { name: '원래 크기' });
const cardBox = (page) =>
  page.evaluate(() => {
    const r = document.querySelector('.map-card').getBoundingClientRect();
    const hdr = document.getElementById('app-header').getBoundingClientRect().bottom;
    return { sy: scrollY, top: Math.round(r.top), left: r.left, width: r.width, bottom: Math.round(r.bottom), hdr: Math.round(hdr), vw: document.documentElement.clientWidth, vh: innerHeight };
  });
async function assertFull(page) {
  await page.locator('.map-card.map-full').waitFor();
  await page.waitForFunction(() => !document.querySelector('.map-card.map-full.enter')); // 46차: [최대화] 버튼 쪽에서 커지는 180 ms가 끝난 뒤 크기
  const b = await cardBox(page);
  assert.deepEqual([b.top, b.left, b.width, b.bottom], [0, 0, b.vw, b.vh], JSON.stringify(b)); // 41차: 화면 전체
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).overflow), 'hidden'); // 뒤 본문 스크롤 잠금
  // 41차: 화면 왼쪽 위·오른쪽 아래 끝에 보이는 것도 지도(사이드바·윗줄이 위에 그려지지 않는다)
  assert.equal(await page.evaluate(() => [[2, innerHeight / 2], [innerWidth - 60, innerHeight - 60]].every(([x, y]) => !!document.elementFromPoint(x, y)?.closest('.map-card.map-full'))), true, '최대화 지도가 맨 위');
  assert.match(await page.evaluate(() => location.hash), /^#city=\d+&view=map$/);
}
// Leaflet: 지도 크기·링크 캔버스 크기 = 카드(컨테이너) 크기 — invalidateSize가 안 되면 반쪽만 타일·링크가 그려진다
const leafletFits = (page) =>
  page.waitForFunction(() => {
    const c = document.querySelector('.map-canvas');
    const s = c.__lmap.getSize();
    const cv = c.querySelector('canvas.map-links');
    return s.x === c.clientWidth && s.y === c.clientHeight && parseFloat(cv.style.width) === c.clientWidth && parseFloat(cv.style.height) === c.clientHeight;
  });

scenario('map_full_view_leaflet', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await login(page, '배준호', '0000');
  await mapPaths(page).first().waitFor({ timeout: MAP_WAIT });
  await waitLinks(page, 'all', 10);
  await page.evaluate(() => window.scrollTo(0, 600)); // 아래로 내려 둔 상태에서 열어도 헤더 밑부터
  await fullBtn(page).click();
  await assertFull(page);
  await leafletFits(page);
  assert.equal(await backBtn(page).getAttribute('aria-pressed'), 'true');
  assert.equal(await mapPaths(page).count(), 3); // 같은 지도 — 바운더리·링크 그대로
  await waitLinks(page, 'all', 10);
  assert.equal(await page.locator('.leaflet-container').count(), 1); // 두 번째 지도를 만들지 않는다
  await page.locator('.map-legend').getByText('완료 링크').waitFor();
  // 토글
  const bar = (await mapTools(page));
  await bar.getByRole('button', { name: '골목길', exact: true }).click();
  await waitPaths(page, 'bnd-alley', 0);
  await bar.getByRole('button', { name: '골목길', exact: true }).click();
  await waitPaths(page, 'bnd-alley', 3);
  // 누르면 그 바운더리 정보(툴팁) + 행 선택 + 지도에서도 강조(굵은 선 — 36차 리뷰 R1-I1: 전체 보기는 position:fixed)
  const w0 = Number(await mapPaths(page).first().getAttribute('stroke-width'));
  await mapPaths(page).first().click({ force: true });
  await page.locator('.leaflet-tooltip').filter({ hasText: /^ZD_00\d · / }).waitFor();
  assert.match(await page.locator('.leaflet-tooltip.bnd-tip .tip-dates').first().textContent(), /^시작일 .+ · 완료일 .+$/); // 말풍선 아랫줄 = 시작일·완료일
  await page.locator('.list tbody tr.selected').waitFor({ state: 'attached' });
  // 고른 것은 맨 앞으로 옮겨지므로(front) 순서가 바뀐다 — 어느 한 바운더리가 굵어졌는지
  await page.waitForFunction((w) => [...document.querySelectorAll('.map-canvas .leaflet-overlay-pane path.bnd-alley')].some((p) => Number(p.getAttribute('stroke-width')) > w), w0);
  // 60초 새로고침과 같은 경로(카드를 새 자리로 옮김)에도 전체 보기 그대로
  await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
  await page.waitForTimeout(300);
  await assertFull(page);
  // 새로고침해도 전체 보기
  await page.reload();
  await mapPaths(page).first().waitFor({ timeout: MAP_WAIT });
  await assertFull(page);
  await leafletFits(page);
  await waitLinks(page, 'all', 10);
  // 돌아가기 → 카드 자리, 해시에서 &view=map 빠짐, 지도 크기 다시 맞춤
  await backBtn(page).click();
  await fullBtn(page).waitFor();
  assert.equal(await page.locator('.map-card.map-full').count(), 0);
  assert.equal(await page.evaluate(() => location.hash), `#city=${cityId}`);
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).overflow), 'visible');
  assert.equal(await page.locator('.map-panel .map-card').count(), 1); // 41차: 위 칸 지도 패널 안
  const foldW = await page.locator('.map-panel').evaluate((e) => e.getBoundingClientRect().width);
  assert.ok(Math.abs((await cardBox(page)).width - foldW) <= 1, '카드 자리(패널 폭)로 돌아옴'); // 리뷰 M6
  await leafletFits(page);
  assert.equal(await mapPaths(page).count(), 3);
  // 휴대폰 폭
  await page.setViewportSize({ width: 390, height: 800 });
  await fullBtn(page).click();
  await assertFull(page);
  await leafletFits(page);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
  for (const name of ['메인도로', '골목길', '링크']) assert.ok(await (await mapTools(page)).getByRole('button', { name, exact: true }).isVisible(), name);
  await shots(page, '31-map-full');
  await backBtn(page).click();
  await page.locator('.map-card:not(.map-full)').waitFor();
});

// 구글(가짜 스텁)에서도 같은 카드·같은 엔진 — 오버레이 캔버스·폴리곤 그대로, 클릭 정보창, 해시 새로고침.
scenario('map_full_view_google_fake', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await loginAt(page, `${BASE}?gmaps=fake`, '배준호', '0000');
  await waitLinks(page, 'all', 10);
  const n0 = await page.evaluate(() => ((window.__map0 = window.__gm.map), window.__gm.polygons.size));
  await fullBtn(page).click();
  await assertFull(page);
  assert.equal(await page.evaluate(() => window.__gm.map === window.__map0), true); // 지도 그대로(새로 안 만듦)
  assert.equal(await page.evaluate(() => window.__gm.polygons.size), n0);
  assert.equal(await page.locator('.fake-gmap-pane > canvas.map-links').count(), 1);
  await page.evaluate(() => google.maps.event.trigger(window.__gm.map, 'idle')); // 크기 바뀐 뒤 구글이 idle → 링크 다시
  await waitLinks(page, 'all', 10);
  assert.equal(await (await mapTools(page)).getByRole('button', { name: '위성' }).isVisible(), true);
  await page.evaluate(() => {
    const p = [...window.__gm.polygons].find((x) => x.opts.clickable);
    google.maps.event.trigger(p, 'click', { latLng: null });
  });
  assert.match(await page.evaluate(() => window.__gm.info.content.querySelector('.tip-main').textContent), /^\S+ · .* · (진행예정|진행중|완료)$/);
  assert.match(await page.evaluate(() => window.__gm.info.content.querySelector('.tip-dates').textContent), /^시작일 .+ · 완료일 .+$/);
  await page.reload();
  await assertFull(page);
  await waitLinks(page, 'all', 10);
  assert.equal(await page.locator('.leaflet-container').count(), 0);
  await backBtn(page).click();
  assert.equal(await page.evaluate(() => location.hash), `#city=${cityId}`);
  assert.equal(await page.locator('.map-card.map-full').count(), 0);
});

// 진짜 구글 라이브러리(키 없이 '개발용' 모드 — dev_server ?gmaps=real) 회귀: 바운더리(채움+선)·링크 캔버스가 위성 타일 위에
// 실제로 보이는지 화면 픽셀로 — 레이어를 끄고 켠 두 장이 달라야 하고(타일 밑에 깔리면 같다) 흰 테두리(9차) 픽셀이 생겨야 한다.
// 바운더리 안을 진짜 마우스로 누르면 행 선택·정보창. 구글에 닿지 못하면(오프라인) 건너뛴다.
async function pixelDiff(page, a, b) {
  return page.evaluate(async ([a, b]) => {
    const load = (s) => new Promise((ok, no) => Object.assign(new Image(), { onload() { ok(this); }, onerror: no, src: `data:image/png;base64,${s}` }));
    const [ia, ib] = await Promise.all([load(a), load(b)]);
    const c = Object.assign(document.createElement('canvas'), { width: ia.width, height: ia.height });
    const x = c.getContext('2d');
    x.drawImage(ia, 0, 0);
    const da = x.getImageData(0, 0, c.width, c.height).data;
    x.drawImage(ib, 0, 0);
    const db = x.getImageData(0, 0, c.width, c.height).data;
    const whiteAt = (d, i) => d[i] > 220 && d[i + 1] > 220 && d[i + 2] > 220;
    let n = 0;
    let white = 0;
    for (let i = 0; i < da.length; i += 4) {
      if (Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]) > 30) n++;
      if (whiteAt(da, i) && !whiteAt(db, i)) white++;
    }
    return { n, white };
  }, [a.toString('base64'), b.toString('base64')]);
}

scenario('map_google_real_overlays_visible', async (page) => {
  try {
    await fetch('https://maps.googleapis.com/maps/api/js', { signal: AbortSignal.timeout(5000) });
  } catch (e) {
    console.log(`     skip: maps.googleapis.com에 닿지 못함(${e.cause?.code ?? e.name}) — 진짜 구글 회귀는 회선이 있을 때만`);
    return;
  }
  page.setDefaultTimeout(20_000);
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await setManualDone(page.request, token, cityId, 'ZD_001', true); // 채움 있는 바운더리 하나
  try {
    // 46차: 지도가 현황 표 옆(1360 이상) — 넓은 화면이면 41~45차 위 칸 지도 이상 크기(문턱은 그 크기의 실측 기준)
    await page.setViewportSize({ width: 1920, height: 1080 });
    await loginAt(page, `${BASE}?gmaps=real`, '배준호', '0000');
    await page.locator('.map-canvas .gm-style').waitFor();
    assert.equal(await page.locator('.leaflet-container').count(), 0); // 진짜 구글로 그렸다(키 없음 = 개발용, 거부 아님)
    await waitLinks(page, 'all', 10);
    await page.locator('.map-canvas .gmap-label', { hasText: 'ZD_001' }).waitFor({ timeout: MAP_WAIT });
    await page.locator('.dismissButton').click({ timeout: 3000 }).catch(() => {}); // '개발용' 안내 상자
    await page.addStyleTag({ content: '.map-top,.map-layers,.map-legend{visibility:hidden}' }); // 지도 픽셀만
    const settle = () => page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {}).then(() => page.waitForTimeout(800));
    await settle();
    const shot = () => page.locator('.map-canvas').screenshot();
    const press = (n) => page.evaluate((n) => document.querySelector(`.map-layer[data-layer=${n}]`).click(), n);
    const diffs = {};
    for (const n of ['link', 'alley', 'main']) {
      const on = await shot();
      await press(n);
      await settle();
      const off = await shot();
      await press(n);
      await settle();
      diffs[n] = await pixelDiff(page, on, off);
    }
    // 리뷰 M4: '링크 위'(markerLayer)로 바꾸면 링크 흰 테두리가 채움 위 — 예전 문턱(white > 30) 그대로
    await page.evaluate(() => document.querySelector('.map-order [data-order=link]').click()); // 도구줄은 숨겨 둠(지도 픽셀만)
    await page.waitForFunction(() => document.querySelector('.map-order-msg')?.textContent === '저장했습니다');
    await settle();
    {
      const on = await shot();
      await press('link');
      await settle();
      const off = await shot();
      await press('link');
      await settle();
      diffs.linkTop = await pixelDiff(page, on, off);
    }
    console.log(`     픽셀 차이 ${JSON.stringify(diffs)}`);
    assert.ok(diffs.linkTop.n > 150 && diffs.linkTop.white > 30, `링크 위인데 흰 테두리가 덮임 ${JSON.stringify(diffs)}`);
    // 가려지면(타일 밑) 0 근처. 문턱은 실측(고정 픽스처·1280×800·fitBounds)의 몇 분의 일.
    // 49차: 기본 = 바운더리가 링크 위(mapPane) — 채움이 링크 흰 테두리 일부를 덮어 white가 줄었다(실측 24). 타일 위에 보이는지만 본다.
    assert.ok(diffs.link.n > 150 && diffs.link.white > 15, `링크가 타일 위에 안 보임 ${JSON.stringify(diffs)}`);
    // 58차: 바운더리 흰 테두리 없음 — 보이기만 하고(n) 흰 픽셀은 거의 0(실측 0·1)
    assert.ok(diffs.alley.n > 500 && diffs.alley.white <= 5, `골목길 바운더리가 안 보이거나 흰 테두리 ${JSON.stringify(diffs)}`);
    assert.ok(diffs.main.n > 300 && diffs.main.white <= 5, `메인 칸이 안 보이거나 흰 테두리 ${JSON.stringify(diffs)}`);
    // 바운더리 안(이름 자리 = 안쪽 점)을 진짜 마우스로 → 구글 폴리곤 클릭 → 행 선택·정보창
    // 46차: 1280이면 지도가 위 칸 밑(표 위) — 화면에 들인 뒤, 보이는 글자(span, 안쪽 점에 가운데 맞춤)의 가운데를 잰다
    // (바깥 상자는 안쪽 점에서 시작해 반 폭만큼 비껴 있다 — 지도가 작아 바운더리가 작으면 밖을 눌렀다)
    await page.locator('.map-canvas').evaluate((c) => c.scrollIntoView({ block: 'center' }));
    await settle();
    const lab = await page.locator('.map-canvas .gmap-label', { hasText: 'ZD_001' }).locator('span').boundingBox();
    assert.ok(lab && lab.width > 10, JSON.stringify(lab));
    await page.mouse.click(lab.x + lab.width / 2, lab.y + lab.height / 2);
    await page.locator('.list tbody tr.selected', { hasText: 'ZD_001' }).waitFor({ state: 'attached' });
    await page.locator('.gmap-tip', { hasText: /^ZD_001 · / }).waitFor();
  } finally {
    await setManualDone(page.request, token, cityId, 'ZD_001', false);
    await apiCall(page.request, 'map_order_set', { city_id: cityId, top: 'boundary' }, token);
  }
});

// ---- Task 18 ----
// 가져오기는 fixtures 폴더(Task 11) 하나를 바운더리·txt·링크 폴더로 그대로 고른다. SHP가 여러 개라 바운더리는
// 드롭다운에서 고르고(기본 = 이름순 첫째 bnd), 링크는 이름에 link가 든 것이 기본. 새 도시 이름은 시나리오마다 다르게.
const FIX = fileURLToPath(new URL('../../web/js/lib/fixtures/', import.meta.url)).replace(/[\\/]$/, '');
const FIX_FILES = (...names) => names.map((n) => `${FIX}/${n}`);

async function openImport(page, buttonName, url = BASE) {
  await page.goto(url);
  await page.getByLabel('이름').selectOption('배준호');
  await page.getByLabel('PIN').fill('0000');
  await page.getByRole('button', { name: '들어가기' }).click();
  await page.locator('#app-header, .page-head').getByRole('button', { name: buttonName }).click(); // 41차: [+ 도시]는 사이드바, 도시 메뉴는 머리줄
  return page.locator('dialog.dlg');
}

// 56차: 바운더리 DBF의 SUM_LEN이 '전체 연장'(1순위 SHP 속성)으로 짐작된다 — 예전 시나리오(txt·도형 연장)는 (없음)을 고른다.
async function noAttr(dlg, id = 'imp-attr') {
  await dlg.locator(`#${id}-total`).waitFor();
  await dlg.locator(`#${id}-total`).selectOption('');
}

async function pickFixtures(dlg, bnd = 'fixtures/bnd.shp', { attr = false } = {}) {
  await dlg.locator('#imp-bnd').setInputFiles(FIX);
  await dlg.locator('#imp-bnd-pick').selectOption({ label: bnd });
  await dlg.locator('#imp-txt').setInputFiles(FIX);
  await dlg.locator('#imp-link').setInputFiles(FIX);
  await dlg.locator('#imp-id-field').selectOption('SRC_FILE');
  if (!attr) await noAttr(dlg);
}

// 51차 보정 4: txt가 있으면 그 txt 그대로 — ZD_001 0·1·3 = 193 + ZD_002 7·8 = 9501 → 9694 m → "9.69"(45차 km 소수 2자리).
const FIXTURE_TOTAL_KM = '9.69';

scenario('import_fixture_city', async (page) => {
  const dlg = await openImport(page, '+ 도시');
  await dlg.getByLabel('도시 이름', { exact: true }).fill('가져오기시');
  await pickFixtures(dlg);
  await dlg.getByRole('button', { name: '검사' }).click();
  await dlg.getByText(`골목길 2개 · ${FIXTURE_TOTAL_KM} km`).waitFor();
  assert.equal(await dlg.locator('.imp-problems').count(), 0);
  await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
  await dlg.getByText('바운더리 2개를 저장했습니다').waitFor();
  const states = await dlg.locator('.imp-file-state').allTextContents();
  assert.ok(states.length >= 9 && states.every((t) => t === '완료'), `파일 상태 ${states}`); // SHP 묶음 + txt 2 + 링크 묶음
  // 21차: 링크 원본을 올린 뒤 지도용 경량 파일도 원본 옆에(대화상자를 닫기 전 = 지도가 이 도시를 열기 전)
  const KSL = /네트워크_링크\/가져오기시\/links-v2-[0-9a-f]{32}-[0-9a-f]{32}\.ksl$/;
  let paths = [];
  for (let i = 0; i < 100 && !paths.some((p) => KSL.test(p)); i++) {
    await new Promise((r) => setTimeout(r, 100));
    paths = await drivePaths(page.request);
  }
  assert.ok(paths.some((p) => KSL.test(p)), paths.join(' '));
  for (const n of ['link.shp', 'link.dbf']) assert.ok(paths.some((p) => p.endsWith(`네트워크_링크/가져오기시/${n}`)), n); // 원본 그대로
  await dlg.getByRole('button', { name: '닫기' }).last().click();
  await page.locator('.tab.on', { hasText: '가져오기시' }).waitFor();
  await kpiCard(page, '총 연장').locator('.val', { hasText: `${FIXTURE_TOTAL_KM}km` }).waitFor();
  assert.equal(await kpiCard(page, '총 연장').locator('.val').textContent(), `${FIXTURE_TOTAL_KM}km`);
  await page.locator('.list tbody tr', { hasText: 'ZD_002' }).waitFor();
});

// 63차 메인 링크 묶음(사용자 "메인도로 바운더리는 링크로 분배할 수도 있어야 돼" · 보정 1 "RK1,2,3 다 따로 링크 파일 … 메인도로는 바운더리가 없어"):
// 링크 SHP 두 개(RK1 = 도로망 SHP 그대로 + ROUTE → 레코드 번호로 맞음, RK2 = 링크 5·6(거꾸로)·7·4만 + ROUTE → 모양으로 맞음).
// 두 파일에 같은 값 R1 → M-R1_RK1·M-R1_RK2, 링크 4는 두 파일에 다 있어 bid 순 앞(M-R3)에만. 저장 → 폴리곤 없음·link_idx·Σ LINK_LEN,
// compute_targets에 목록이 가고(JS 배정 거울과 같음), 지도는 그 링크 선, txt(Drive)는 [Polygon] 껍질 + [SelectedLinkOffsets] 번호.
function writeLineShp(dir, stem, lines, cols) {
  const recs = lines.map((pts) => 8 + 44 + 4 + pts.length * 16);
  const shp = Buffer.alloc(100 + recs.reduce((a, b) => a + b, 0));
  const all = lines.flat();
  shp.writeInt32BE(9994, 0);
  shp.writeInt32BE(shp.length / 2, 24);
  shp.writeInt32LE(1000, 28);
  shp.writeInt32LE(3, 32);
  [Math.min(...all.map((p) => p[0])), Math.min(...all.map((p) => p[1])), Math.max(...all.map((p) => p[0])), Math.max(...all.map((p) => p[1]))].forEach((v, i) => shp.writeDoubleLE(v, 36 + i * 8));
  let o = 100;
  lines.forEach((pts, i) => {
    shp.writeInt32BE(i + 1, o);
    shp.writeInt32BE((recs[i] - 8) / 2, o + 4);
    const c = o + 8;
    shp.writeInt32LE(3, c);
    [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))].forEach((v, k) => shp.writeDoubleLE(v, c + 4 + k * 8));
    shp.writeInt32LE(1, c + 36);
    shp.writeInt32LE(pts.length, c + 40);
    shp.writeInt32LE(0, c + 44);
    pts.forEach(([x, y], k) => {
      shp.writeDoubleLE(x, c + 48 + k * 16);
      shp.writeDoubleLE(y, c + 56 + k * 16);
    });
    o += recs[i];
  });
  writeFileSync(join(dir, `${stem}.shp`), shp);
  writeCharDbf(join(dir, `${stem}.dbf`), lines.length, cols);
}

function writeCharDbf(path, n, cols) {
  const headerLen = 32 + cols.length * 32 + 1;
  const recLen = 1 + cols.length * 10;
  const d = Buffer.alloc(headerLen + n * recLen + 1, 0x20);
  d.fill(0, 0, headerLen);
  d[0] = 3;
  d.writeUInt32LE(n, 4);
  d.writeUInt16LE(headerLen, 8);
  d.writeUInt16LE(recLen, 10);
  cols.forEach(([name], k) => {
    d.write(name, 32 + k * 32, 'latin1');
    d[32 + k * 32 + 11] = 'C'.charCodeAt(0);
    d[32 + k * 32 + 16] = 10;
  });
  d[headerLen - 1] = 0x0d;
  for (let i = 0; i < n; i++) cols.forEach(([, vals], k) => d.write(String(vals[i] ?? '').padEnd(10), headerLen + i * recLen + 1 + k * 10, 'latin1'));
  d[d.length - 1] = 0x1a;
  writeFileSync(path, d);
}

scenario('b63_main_link_groups_import_map_txt', async (page) => {
  const root = mkdtempSync(join(tmpdir(), 'b63-'));
  const fx = (n) => {
    const b = readFileSync(`${FIX}/${n}`);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  };
  const net = readLinkShp(fx('link.shp'), fx('link.dbf'));
  const rec = (j) => {
    const pts = [];
    for (let p = net.off[j] * 2; p < net.off[j + 1] * 2; p += 2) pts.push([net.xy[p], net.xy[p + 1]]);
    return pts;
  };
  copyFileSync(`${FIX}/link.shp`, join(root, 'RK1.shp'));
  writeCharDbf(join(root, 'RK1.dbf'), 10, [['ROUTE', ['R1', 'R1', 'R2', 'R2', 'R3', '', '', '', '', '']]]);
  writeLineShp(root, 'RK2', [rec(5), rec(6).reverse(), rec(7), rec(4)], [['ROUTE', ['R1', 'R4', 'R4', 'R4']]]);
  const city = `링크묶음시${Date.now() % 100000}`;
  try {
    const dlg = await openImport(page, '+ 도시');
    await dlg.getByLabel('도시 이름', { exact: true }).fill(city);
    await pickFixtures(dlg);
    await dlg.locator('#imp-main-mode-links').check();
    await dlg.locator('#imp-lg').setInputFiles(['RK1.shp', 'RK1.dbf', 'RK2.shp', 'RK2.dbf'].map((n) => join(root, n)));
    await dlg.locator('#imp-lg-field-1').waitFor();
    assert.equal(await dlg.locator('#imp-lg-field-0').inputValue(), 'ROUTE'); // 이름으로 짐작
    assert.deepEqual([await dlg.locator('#imp-lg-tag-0').inputValue(), await dlg.locator('#imp-lg-tag-1').inputValue()], ['RK1', 'RK2']);
    assert.equal(await dlg.locator('#imp-lg-grade').isChecked(), false); // 등급 거르기 기본 끔
    await dlg.getByRole('button', { name: '검사' }).click();
    const map = dlg.locator('#imp-lg-map');
    await map.waitFor();
    assert.deepEqual(await map.locator('.imp-ids span').allTextContents(), [
      'RK1.shp · R1 → M-R1_RK1', 'RK2.shp · R1 → M-R1_RK2', 'RK1.shp · R2 → M-R2', 'RK1.shp · R3 → M-R3', 'RK2.shp · R4 → M-R4']);
    await dlg.getByText('RK1.shp: 링크 10개 · 맞춤 레코드 번호 5개 · 속성 없음 5개 링크(건너뜀)').waitFor();
    await dlg.getByText('RK2.shp: 링크 4개 · 맞춤 모양(끝점 1 m · 길이 2 m) 4개').waitFor();
    await dlg.getByText('두 묶음(파일)에 같이 있는 링크 1개', { exact: false }).waitFor();
    await dlg.getByText('메인도로 링크 묶음 5개 · 3.12 km').waitFor(); // 180 + 45 + 1012 + 300 + 1579 m
    const sent = page.waitForRequest((r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'boundaries_upsert' && r.postDataJSON().rows.some((x) => x.kind === 'main'));
    await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    const rows = (await sent).postDataJSON().rows.filter((x) => x.kind === 'main');
    assert.ok(rows.every((x) => Array.isArray(x.polygon) && x.polygon.length === 0 && x.length_src === 'links' && x.link_box?.length === 4));
    await dlg.getByText('바운더리 7개를 저장했습니다').waitFor();
    await dlg.getByRole('button', { name: '닫기' }).last().click();
    await page.locator('.tab.on', { hasText: city }).waitFor();

    const token = await adminLogin(page.request);
    const cityId = (await apiCall(page.request, 'dashboard', {}, token)).cities.find((c) => c.name === city).id;
    const dash = await apiCall(page.request, 'dashboard', { city_id: cityId, polygons: false }, token);
    const want = [['M-R1_RK1', [0, 1], 180], ['M-R1_RK2', [5], 45], ['M-R2', [2, 3], 1012], ['M-R3', [4], 300], ['M-R4', [6, 7], 1579]];
    assert.deepEqual(dash.boundaries.filter((b) => b.kind === 'main').map((b) => [b.bid, b.link_idx, b.length_m]), want);
    // 일일 계산이 받는 것: 목록 그대로(엔진 assign_links(link_idx) = JS assignMainLists, 공유 골든 tests/fixtures/main_link_parity.json)
    const t = await apiCall(page.request, '__test_compute_targets', { day: dash.today });
    const mine = t.cities.find((c) => c.id === cityId).boundaries.filter((b) => b.kind === 'main');
    assert.deepEqual(Object.fromEntries(assignMainLists(mine, net.len.length)), Object.fromEntries(want.map(([bid, l]) => [bid, l])));
    // txt(Drive): 묶음마다 — [SelectedLinkOffsets] = 링크 번호, [Polygon] = 링크 점 볼록 껍질
    const res = await page.request.post(`${BASE}api`, { headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      data: { action: 'asset_get', city_id: cityId, kind: 'boundary_main_txt', name: 'M-R2.txt' } });
    assert.equal(res.status(), 200);
    const txt = parseKsaTxt(Buffer.from(await res.body()).toString('utf8'));
    assert.deepEqual(txt.offsets, [2, 3]);
    assert.ok(txt.polygon.length >= 3, JSON.stringify(txt.polygon));

    // 지도: 링크 묶음 = 그 링크 굵은 선(폴리곤 없음), 고르면 더 굵게
    await page.goto(`${BASE}#city=${cityId}`); // 이미 들어와 있다 — 그 도시로 다시 읽기만
    const loaded = page.waitForResponse((r) => r.url().endsWith('/api') && r.request().postDataJSON()?.action === 'dashboard' && r.request().postDataJSON()?.city_id === cityId, { timeout: 20_000 });
    await page.reload();
    await loaded;
    await page.locator('#map-panel').waitFor({ state: 'attached' });
    if (await page.locator('#map-panel').isHidden()) await openMap(page);
    const lines = page.locator('.map-canvas path.bnd-links');
    await page.waitForFunction(() => document.querySelectorAll('.map-canvas path.bnd-links').length === 5, null, { timeout: 30_000 });
    const widths = async () => (await lines.evaluateAll((ps) => ps.map((p) => Number(p.getAttribute('stroke-width')))));
    const before = await widths();
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('boundary:focus', { detail: { bid: 'M-R2' } }))); // 행 누르기와 같은 신호
    await page.waitForFunction((w) => [...document.querySelectorAll('.map-canvas path.bnd-links')].some((p) => Number(p.getAttribute('stroke-width')) > w), Math.max(...before));
    await page.locator('.bnd-label', { hasText: 'M-R2' }).first().waitFor({ state: 'attached' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// 81차(사용자 "메인도로 연장을 링크 shp으로 계산했으면 메인도로 바운더리 내려 받기는 해당하는 링크를 shp으로 다운 받을 수 있게해줘"):
// 63차처럼 링크 SHP 둘(RK1 = 도로망 + ROUTE·NOTE, RK2 = 링크 넷 + ROUTE)로 메인 링크 묶음 5개 → ID 클릭 = {bid}.zip(SHP 다섯, 레코드 = 그 묶음,
// DBF = 원래 칸 + BID) · 메인도로 탭 두 개 골라 [선택 내려받기] = 메인도로/{bid}/ 폴더 둘 · [전체 내려받기] = 골목길 .txt + 링크 묶음 폴더.
scenario('b81_main_link_shp_download', async (page) => {
  const root = mkdtempSync(join(tmpdir(), 'b81-'));
  const fx = (n) => {
    const b = readFileSync(`${FIX}/${n}`);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  };
  const net = readLinkShp(fx('link.shp'), fx('link.dbf'));
  const rec = (j) => {
    const pts = [];
    for (let p = net.off[j] * 2; p < net.off[j + 1] * 2; p += 2) pts.push([net.xy[p], net.xy[p + 1]]);
    return pts;
  };
  copyFileSync(`${FIX}/link.shp`, join(root, 'RK1.shp'));
  writeCharDbf(join(root, 'RK1.dbf'), 10, [['ROUTE', ['R1', 'R1', 'R2', 'R2', 'R3', '', '', '', '', '']], ['NOTE', ['a0', 'a1', 'a2', 'a3', 'a4', '', '', '', '', '']]]);
  writeLineShp(root, 'RK2', [rec(5), rec(6).reverse(), rec(7), rec(4)], [['ROUTE', ['R1', 'R4', 'R4', 'R4']]]);
  const city = `링크SHP시${Date.now() % 100000}`;
  const ab = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  const check = (entries, dir, bid, n, fields) => {
    assert.equal(['shp', 'shx', 'dbf', 'prj', 'cpg'].filter((e) => entries.has(`${dir}${bid}.${e}`)).length, 5, `${bid} 다섯 파일`);
    assert.equal(readLineShp(ab(entries.get(`${dir}${bid}.shp`))).n, n);
    const d = openDbf(ab(entries.get(`${dir}${bid}.dbf`)), entries.get(`${dir}${bid}.cpg`).toString());
    assert.deepEqual([d.count, d.fields.map((f) => f.name)], [n, fields]);
    for (let i = 0; i < n; i++) assert.equal(d.str(i, d.field('BID')), bid);
    return d;
  };
  try {
    const dlg = await openImport(page, '+ 도시');
    await dlg.getByLabel('도시 이름', { exact: true }).fill(city);
    await pickFixtures(dlg);
    await dlg.locator('#imp-main-mode-links').check();
    await dlg.locator('#imp-lg').setInputFiles(['RK1.shp', 'RK1.dbf', 'RK2.shp', 'RK2.dbf'].map((n) => join(root, n)));
    await dlg.locator('#imp-lg-field-1').waitFor();
    await dlg.locator('#imp-lg-field-0').selectOption('ROUTE');
    await dlg.getByRole('button', { name: '검사' }).click();
    await dlg.locator('#imp-lg-map').waitFor();
    await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    await dlg.getByText('바운더리 7개를 저장했습니다').waitFor();
    await dlg.getByRole('button', { name: '닫기' }).last().click();
    await page.locator('.tab.on', { hasText: city }).waitFor();

    // ID 클릭 = {bid}.zip — RK1 레코드 2·3(R2), 칸 ROUTE·NOTE + BID, prj 없이 올렸으니 WGS84
    const idBtn = page.getByRole('button', { name: 'M-R2 링크 SHP 내려받기' });
    await idBtn.waitFor({ timeout: 20_000 });
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 30_000 }), idBtn.click()]);
    assert.equal(dl.suggestedFilename(), 'M-R2.zip');
    const one = readZipEntries(readFileSync(await dl.path()), true);
    assert.deepEqual([...one.keys()].sort(), ['M-R2.cpg', 'M-R2.dbf', 'M-R2.prj', 'M-R2.shp', 'M-R2.shx']);
    const d = check(one, '', 'M-R2', 2, ['ROUTE', 'NOTE', 'BID']);
    assert.deepEqual([d.str(0, d.field('NOTE')), d.str(1, d.field('NOTE'))], ['a2', 'a3']);
    assert.match(one.get('M-R2.prj').toString(), /WGS_1984/);
    assert.equal(one.get('M-R2.cpg').toString(), 'UTF-8');

    // 메인도로 탭에서 둘 골라 [선택 내려받기] — 메인도로/{bid}/ 폴더 둘(M-R1_RK2 = RK2 파일, 태그 붙은 bid)
    await page.locator('.drawer-tab', { hasText: '메인도로' }).click();
    await page.waitForFunction(() => document.querySelector('.drawer-tab[aria-current]')?.textContent.startsWith('메인도로'));
    for (const bid of ['M-R1_RK1', 'M-R1_RK2']) await page.getByRole('checkbox', { name: `${bid} 선택`, exact: true }).check();
    const z = await zipFrom(page, () => page.locator('#sel-dl').click(), true);
    assert.equal(z.skipped, 0);
    assert.deepEqual([...new Set([...z.entries.keys()].map((n) => n.replace(/\.[^.]+$/, '')))].sort(), ['메인도로/M-R1_RK1/M-R1_RK1', '메인도로/M-R1_RK2/M-R1_RK2']);
    check(z.entries, '메인도로/M-R1_RK1/', 'M-R1_RK1', 2, ['ROUTE', 'NOTE', 'BID']);
    check(z.entries, '메인도로/M-R1_RK2/', 'M-R1_RK2', 1, ['ROUTE', 'BID']);
    assert.match(await closeNotice(page, '내려받았습니다'), /링크 SHP 2개/);

    // 섞어 받기([선택]은 지금 탭 한 표만이라 [전체 내려받기]로): 골목길 = .txt 그대로, 링크 묶음 = 폴더(조사자별 — 미배정)
    const all = await zipFrom(page, () => bulkBar(page).getByRole('button', { name: '전체 내려받기' }).click(), true);
    const keys = [...all.entries.keys()];
    assert.ok(keys.some((k) => /(^|\/)ZD_001\.txt$/.test(k)), keys.join(' '));
    assert.ok(!keys.some((k) => /M-[^/]*\.txt$/.test(k)), '링크 묶음은 txt가 아니다');
    const want = { 'M-R1_RK1': 2, 'M-R1_RK2': 1, 'M-R2': 2, 'M-R3': 1, 'M-R4': 3 };
    for (const [bid, n] of Object.entries(want)) check(all.entries, `메인도로/미배정/${bid}/`, bid, n, bid === 'M-R1_RK2' || bid === 'M-R4' ? ['ROUTE', 'BID'] : ['ROUTE', 'NOTE', 'BID']);
    assert.match(await closeNotice(page, '내려받았습니다'), /txt 2개 · 링크 SHP 5개/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Plan 4 T4: KSA 도로망 폴더(리야드 Install 폴더 모양 — 루트 .dat 셋 + mapdata/LINK.dbf)를 임시 폴더에 만들어 고른다.
// 하나 빠지면 문제 목록에 이름 → 다시 고르기로 다 있는 폴더 → 올린 뒤 도시 network_md5 = _link.dat md5.
// 임시 폴더: part = _vertex.dat 빠짐, full = 네 파일 + 안 쓰는 NODE.dbf. linkMd5 = _link.dat md5. 끝나면 rmSync(root).
function makeKsaFolders() {
  const root = mkdtempSync(join(tmpdir(), 'ksa-net-'));
  const link = randomBytes(300 * 1024); // 조각(256 KiB) 둘
  const write = (rel, bytes) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), bytes);
  };
  write('part/_link.dat', link);
  write('part/_linkBound.dat', randomBytes(100));
  write('part/mapdata/LINK.dbf', randomBytes(100));
  write('full/_LINK.dat', link);
  write('full/_vertex.dat', randomBytes(200));
  write('full/_linkBound.dat', randomBytes(100));
  write('full/mapdata/LINK.dbf', randomBytes(100));
  write('full/mapdata/NODE.dbf', randomBytes(50));
  return { root, linkMd5: createHash('md5').update(link).digest('hex') };
}

scenario('import_ksa_network_sets_md5', async (page) => {
  const { root, linkMd5 } = makeKsaFolders();
  try {
    const dlg = await openImport(page, '+ 도시');
    await dlg.getByLabel('도시 이름', { exact: true }).fill('도로망시');
    await pickFixtures(dlg);
    await dlg.locator('#imp-ksa').setInputFiles(join(root, 'part'));
    await dlg.locator('.field-note.err', { hasText: '_vertex.dat 없음' }).waitFor();
    await dlg.getByRole('button', { name: '검사' }).click();
    await dlg.locator('.imp-problems .imp-group', { hasText: 'KSA 도로망 파일 없음' }).getByText('_vertex.dat', { exact: true }).waitFor();
    await dlg.getByRole('button', { name: '다시 고르기' }).click();

    await dlg.locator('#imp-ksa').setInputFiles(join(root, 'full'));
    await dlg.getByRole('button', { name: '검사' }).click();
    assert.equal(await dlg.locator('.imp-problems').count(), 0);
    await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    await dlg.getByText('바운더리 2개를 저장했습니다').waitFor({ timeout: 20_000 });
    for (const n of ['_link.dat', '_vertex.dat', '_linkBound.dat', 'LINK.dbf']) {
      const row = dlg.locator('.imp-file').filter({ has: page.locator('.imp-file-name').getByText(n, { exact: true }) }); // 링크 SHP link.dbf와 가르기
      assert.equal(await row.locator('.imp-file-state').textContent(), '완료', n);
    }
    assert.equal(await dlg.locator('.imp-file', { hasText: 'NODE.dbf' }).count(), 0);
    await dlg.locator('.imp-stages li', { hasText: 'KSA 도로망 버전 저장' }).getByText('완료').waitFor();
    const { network_md5 } = await apiCall(page.request, '__test_city_network_md5', { name: '도로망시' });
    assert.equal(network_md5, linkMd5);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

scenario('import_problems_listed', async (page) => {
  const dlg = await openImport(page, '+ 도시');
  await dlg.getByLabel('도시 이름', { exact: true }).fill('문제시');
  await pickFixtures(dlg, 'fixtures/bnd_empty.shp'); // ZD_010·ZD_011(빈 도형)·ZD_012, txt ZD_001·ZD_002는 SHP에 없음
  await dlg.locator('#imp-mesh').setInputFiles(FIX_FILES('bnd.shp', 'bnd.dbf')); // local 열 없는 DBF → 바로 칸 아래 문구
  await dlg.locator('.field-note.err', { hasText: 'bnd.dbf에 local 열이 없습니다' }).waitFor();
  await dlg.locator('#imp-mesh').setInputFiles(FIX_FILES('mesh.shp', 'mesh.shx', 'mesh.dbf', 'mesh.cpg'));
  await dlg.locator('#imp-local').getByLabel('Jeddah').check();
  // 8차: "메인도로 바운더리" 기본은 '없음' — 이 noId 경로(메시에 id·mesh 열이 없음)를 그대로 보려면 '메시 칸으로 만들기'를 켠다.
  await dlg.getByLabel('3x3 메시 칸으로 만들기').check();
  await dlg.getByRole('button', { name: '검사' }).click();

  await dlg.getByText('골목길 2개 ·', { exact: false }).waitFor();
  await dlg.getByText('txt 없음 2개 — 링크 매칭 사용').waitFor();
  // R27 §3: 이 mesh.dbf엔 id·mesh 열이 없어 메인 칸을 못 만든다(noId) → 메인 칸이 실제로 없으니 골목 등급은
  // 골목 등급 4~9 그대로(메인 등급을 빼지 않음) — mesh.Jeddah 안 링크 1(RK7,57)+2(RK5,999 — 길이 0.7이 칸 안)+4(RK8,300)+5·6(RK4 45·79, 51차 LINK_K 안 봄) = 1480 m.
  await dlg.getByText('전체 구역 1.48 km', { exact: false }).waitFor();
  await dlg.getByText('메시 DBF에 id·mesh 열이 없어 메인도로 칸을 만들지 않습니다').waitFor(); // mesh.dbf엔 local 열뿐
  const problems = dlg.locator('.imp-problems');
  await problems.getByText('문제 3개').waitFor();
  const txtOnly = problems.locator('.imp-group', { hasText: 'SHP에 없는 txt 2개' });
  await txtOnly.getByText('ZD_001', { exact: true }).waitFor();
  await txtOnly.getByText('ZD_002', { exact: true }).waitFor();
  await problems.locator('.imp-group', { hasText: '빈 도형 1개' }).getByText('ZD_011', { exact: true }).waitFor();
  await dlg.getByRole('button', { name: '문제 3개는 빼고 가져오기' }).waitFor();
  await shots(page, '18-check');
  // 41차: 도시 메뉴는 본문 머리줄 오른쪽(줄바꿈되어도 이름 그대로) — 390px에서도 가로 스크롤 없이(shots가 본다)
  assert.equal(await page.locator('.page-actions .btn').first().innerText(), '바운더리 다시 가져오기');

  await dlg.getByRole('button', { name: '닫기' }).click(); // 확정 안 함 — 도시도 안 생겨야 한다
  await dlg.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.tab', { hasText: '문제시' }).count(), 0);
});

scenario('reimport_keeps_assignee', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId); // ZD_001 = 김봉근

  const dlg = await openImport(page, '바운더리 다시 가져오기');
  assert.equal(await dlg.getByLabel('도시 이름', { exact: true }).count(), 0);
  await dlg.locator('#imp-way-all').check(); // 24차: 기본은 '새 바운더리만 추가' — 사라지는 목록은 전체 다시 맞추기에서만
  // 다른 SHP를 고르면 지금 있는 ZD_001·ZD_002가 사라지는 목록에 — 체크 안 하면 안 지운다
  await pickFixtures(dlg, 'fixtures/bnd_empty.shp');
  await dlg.getByRole('button', { name: '검사' }).click();
  await dlg.getByText('사라지는 바운더리 2개').waitFor();
  assert.equal(await dlg.locator('#imp-remove').isChecked(), false);
  await dlg.getByRole('button', { name: '다시 고르기' }).click();

  await dlg.locator('#imp-bnd-pick').selectOption({ label: 'fixtures/bnd.shp' });
  await noAttr(dlg);
  await dlg.getByRole('button', { name: '검사' }).click();
  await dlg.getByText(`골목길 2개 · ${FIXTURE_TOTAL_KM} km`).waitFor();
  assert.equal(await dlg.getByText('사라지는 바운더리').count(), 0);
  await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
  await dlg.getByText('바운더리 2개를 저장했습니다').waitFor();
  await dlg.getByRole('button', { name: '닫기' }).last().click();

  await page.locator('.list tbody tr', { hasText: 'ZD_001' }).waitFor();
  assert.equal(await page.locator('#assignee-ZD_001').inputValue(), '김봉근');
  assert.equal(await page.locator('#assignee-ZD_002').inputValue(), '배준호');
});

// 24차: 테스트용 폴리곤 SHP 묶음(.shp/.shx/.dbf, SRC_FILE·SUM_LEN 열)을 dir에 쓴다. feats = [{id, ring: [[x, y], ...], sumKm}].
// 56차 cols = 숫자 열 [[DBF 이름, feat 키]](기본 SUM_LEN ← sumKm) — 값이 null이면 빈칸.
function writePolygonShp(dir, stem, feats, cols = [['SUM_LEN', 'sumKm']]) {
  mkdirSync(dir, { recursive: true });
  const recs = feats.map(({ ring }) => {
    const b = Buffer.alloc(44 + 4 + ring.length * 16);
    b.writeInt32LE(5, 0);
    const xs = ring.map((p) => p[0]);
    const ys = ring.map((p) => p[1]);
    [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].forEach((v, i) => b.writeDoubleLE(v, 4 + i * 8));
    b.writeInt32LE(1, 36);
    b.writeInt32LE(ring.length, 40);
    b.writeInt32LE(0, 44);
    ring.forEach(([x, y], i) => { b.writeDoubleLE(x, 48 + i * 16); b.writeDoubleLE(y, 56 + i * 16); });
    return b;
  });
  const header = (words) => {
    const h = Buffer.alloc(100);
    h.writeInt32BE(9994, 0);
    h.writeInt32BE(words, 24);
    h.writeInt32LE(1000, 28);
    h.writeInt32LE(5, 32);
    return h;
  };
  const shpParts = [];
  const shxParts = [];
  let off = 50;
  recs.forEach((r, i) => {
    const rh = Buffer.alloc(8);
    rh.writeInt32BE(i + 1, 0);
    rh.writeInt32BE(r.length / 2, 4);
    shpParts.push(rh, r);
    const x = Buffer.alloc(8);
    x.writeInt32BE(off, 0);
    x.writeInt32BE(r.length / 2, 4);
    shxParts.push(x);
    off += 4 + r.length / 2;
  });
  writeFileSync(join(dir, `${stem}.shp`), Buffer.concat([header(off), ...shpParts]));
  writeFileSync(join(dir, `${stem}.shx`), Buffer.concat([header(50 + feats.length * 4), ...shxParts]));
  const fields = [['SRC_FILE', 'C', 20], ...cols.map(([n]) => [n, 'N', 12])];
  const headerLen = 32 + fields.length * 32 + 1;
  const recLen = 1 + fields.reduce((n, f) => n + f[2], 0);
  const d = Buffer.alloc(headerLen + feats.length * recLen + 1, 0x20);
  d.fill(0, 0, headerLen);
  d[0] = 3;
  d.writeUInt32LE(feats.length, 4);
  d.writeUInt16LE(headerLen, 8);
  d.writeUInt16LE(recLen, 10);
  fields.forEach(([name, type, len], i) => {
    d.write(name, 32 + i * 32, 'latin1');
    d[32 + i * 32 + 11] = type.charCodeAt(0);
    d[32 + i * 32 + 16] = len;
  });
  d[headerLen - 1] = 0x0d;
  feats.forEach((f, i) => {
    const at = headerLen + i * recLen;
    d.write(f.id.padEnd(20), at + 1, 'latin1');
    cols.forEach(([, key], c) => d.write((f[key] == null ? '' : String(f[key])).padStart(12), at + 21 + c * 12, 'latin1'));
  });
  d[d.length - 1] = 0x1a;
  writeFileSync(join(dir, `${stem}.dbf`), d);
}

// 56차: 바운더리 SHP 속성 연장(전체·RK4·골목길) — 칸 이름으로 짐작해 미리 고르고(단위 km 짐작), 앞 5행 m 값·합계·안 맞는 바운더리를 보여 준다.
// 가져오면 length_m = 전체, rk4_length_m = RK4, alley_length_m = 골목길(그대로), length_src 'attr'. KPI는 RK4·골목길을 그 값으로 나누고
// 합이 전체와 다르면 'SHP 속성 합 기준'. 고른 칸은 도시에 기억(len_map) — 다시 가져오기가 그걸로 채운다.
scenario('b56_attr_length_import_mapping', async (page) => {
  const token = await adminLogin(page.request);
  const city = `속성시${Date.now() % 100000}${Math.floor(Math.random() * 10)}`;
  const cityId = await newCity(page.request, token, city);
  const root = mkdtempSync(join(tmpdir(), 'b56-'));
  const sq = (x, w = 0.01) => [[39.5 + x, 21], [39.5 + x, 21 + w], [39.5 + x + w, 21 + w], [39.5 + x + w, 21], [39.5 + x, 21]]; // 링크 없는 곳
  writePolygonShp(join(root, 'b56'), 'b56', [
    { id: 'A1', ring: sq(0), all: 1.5, rk4: 0.5, alley: 1 },
    { id: 'A2', ring: sq(0.02), all: 2, rk4: 0.4, alley: 1.5 }, // 0.1 km 모자람 → 경고(값은 그대로)
    { id: 'A3', ring: sq(0.04), all: 0.8, rk4: 0.3, alley: 0.5 },
  ], [['LEN_ALL', 'all'], ['LEN_RK4', 'rk4'], ['LEN_ALLEY', 'alley'], ['AREA', 'all']]);
  const reimport = async () => {
    await page.locator('.page-head').getByRole('button', { name: '바운더리 다시 가져오기' }).click();
    const dlg = page.locator('dialog.dlg');
    await dlg.locator('#imp-bnd').setInputFiles(join(root, 'b56'));
    await dlg.locator('#imp-link').setInputFiles(FIX);
    await dlg.locator('#imp-link-pick').selectOption({ label: 'fixtures/link.shp' });
    await dlg.locator('#imp-attr-total').waitFor();
    return dlg;
  };
  const picked = (dlg) => Promise.all(['total', 'rk4', 'alley', 'unit'].map((k) => dlg.locator(`#imp-attr-${k}`).inputValue()));
  try {
    await openCity(page, cityId, '배준호', '0000');
    const dlg = await reimport();
    assert.deepEqual(await picked(dlg), ['LEN_ALL', 'LEN_RK4', 'LEN_ALLEY', 'km']); // 이름으로 짐작, 가운데 값 1.5 < 50 → km
    const opts = await dlg.locator('#imp-attr-total option').allTextContents();
    assert.deepEqual(opts, ['(없음)', 'LEN_ALL', 'LEN_RK4', 'LEN_ALLEY', 'AREA']); // 숫자 칸만(SRC_FILE 없음)
    const prev = dlg.locator('#imp-attr-preview');
    assert.deepEqual(await prev.locator('tr').nth(1).locator('td').allTextContents(), ['A1', '1,500', '500', '1,000']);
    await prev.getByText('합계(전체 값 있는 바운더리 3개): 전체 연장 4.30 km · RK4 연장 1.20 km · 골목길 연장 3.00 km').waitFor();
    await prev.getByText('RK4 + 골목길이 전체와 맞지 않는 바운더리 1개 — 값은 SHP 그대로 씁니다').waitFor();
    await prev.getByText('A2: 전체 2,000 · RK4 400 · 골목길 1,500 m').waitFor();
    await dlg.locator('#imp-attr-unit').selectOption('m'); // 단위를 바꾸면 미리보기도
    assert.deepEqual(await prev.locator('tr').nth(1).locator('td').allTextContents(), ['A1', '1.5', '0.5', '1']);
    await dlg.locator('#imp-attr-unit').selectOption('km');
    await dlg.getByRole('button', { name: '검사' }).click();
    await dlg.getByText('연장 출처: SHP 속성 3개 · txt 0개 · 도형 0개').waitFor();
    await dlg.locator('#imp-attr-off').getByText('A2: 전체 2,000 · RK4 400 · 골목길 1,500 m').waitFor();
    await dlg.getByText('골목길 새로 추가 3개 · 4.30 km', { exact: false }).waitFor();
    const sent = page.waitForRequest((r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'boundaries_add_only' && r.postDataJSON().rows.length > 0);
    await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    const rows = (await sent).postDataJSON().rows;
    assert.deepEqual(rows.map((r) => [r.bid, r.length_m, r.rk4_length_m, r.alley_length_m, r.length_src]),
      [['A1', 1500, 500, 1000, 'attr'], ['A2', 2000, 400, 1500, 'attr'], ['A3', 800, 300, 500, 'attr']]);
    await dlg.getByText('새 바운더리 3개를 추가했습니다', { exact: false }).waitFor();
    await dlg.getByRole('button', { name: '닫기' }).last().click();
    const saved = await apiCall(page.request, 'len_map', { city_id: cityId }, token);
    assert.deepEqual(saved, { alley: { total: 'LEN_ALL', rk4: 'LEN_RK4', alley: 'LEN_ALLEY', unit: 'km' } });
    const dash = await apiCall(page.request, 'dashboard', { city_id: cityId, polygons: false }, token);
    assert.deepEqual(dash.boundaries.map((b) => [b.bid, b.length_m, b.rk4_length_m, b.alley_length_m, b.length_src]),
      [['A1', 1500, 500, 1000, 'attr'], ['A2', 2000, 400, 1500, 'attr'], ['A3', 800, 300, 500, 'attr']]);

    // KPI 총 연장: RK4 1.20 · 골목길 3.00(속성 그대로 — A2가 0.1 모자라 합 4.20 ≠ 큰 숫자 4.30) → 'SHP 속성 합 기준' + 툴팁
    await page.reload();
    const split = kpiSplitBox(page);
    await split.locator('.kpi-basis').waitFor();
    assert.equal(await kpiCard(page, '총 연장').locator('.val').textContent(), '4.30km');
    const parts = await split.locator('.kpi-part:not(.kpi-basis)').evaluateAll((els) => els.map((e) => [e.querySelector('.k').textContent, e.querySelector('.kt').textContent]));
    assert.deepEqual(parts, [['메인도로', '0.00'], ['RK4', '1.20'], ['골목길', '3.00']]);
    assert.equal(await split.locator('.kpi-basis').innerText(), 'SHP 속성 합 기준');
    assert.match(await split.locator('.kpi-basis').getAttribute('title'), /RK4 연장 \+ 골목길 연장이 전체 연장과 맞지 않는 바운더리가 1개/);

    // 다시 가져오기: 기억한 고르기로 채운다 — 서버 값을 바꿔(골목길 (없음)) 짐작이 아니라 기억에서 온 것인지 본다
    await apiCall(page.request, 'len_map_set', { city_id: cityId, kind: 'alley', map: { total: 'LEN_ALL', rk4: 'LEN_RK4', alley: null, unit: 'km' } }, token);
    const again = await reimport();
    assert.deepEqual(await picked(again), ['LEN_ALL', 'LEN_RK4', '', 'km']);
    assert.equal(await again.locator('#imp-attr-unit-warn').isVisible(), false);
    await again.getByRole('button', { name: '닫기' }).click();
    // 리뷰 I1: 기억한 km + 이번 파일은 m 값(가운데 1500) → m로 고르고 경고(1000배로 넣지 않게)
    writePolygonShp(join(root, 'b56'), 'b56', [{ id: 'A1', ring: sq(0), all: 1500, rk4: 500, alley: 1000 }, { id: 'A2', ring: sq(0.02), all: 2000, rk4: 400, alley: 1600 }],
      [['LEN_ALL', 'all'], ['LEN_RK4', 'rk4'], ['LEN_ALLEY', 'alley']]);
    const mfile = await reimport();
    assert.deepEqual(await picked(mfile), ['LEN_ALL', 'LEN_RK4', '', 'm']);
    await mfile.locator('#imp-attr-unit-warn', { hasText: '저장된 단위(km)와 이번 파일 값 크기가 달라 m로 골랐습니다 — 확인해 주세요' }).waitFor();
    await mfile.getByRole('button', { name: '닫기' }).click();
    // 56차 보정 1: 투영 좌표(UTM) .prj면 검사에서 멈춘다(아무것도 안 바뀜)
    writeFileSync(join(root, 'b56', 'b56.prj'), 'PROJCS["WGS_1984_UTM_Zone_38N",GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984"]]]');
    const utm = await reimport();
    await utm.getByRole('button', { name: '검사' }).click();
    await utm.getByRole('alert').getByText('바운더리 SHP: 좌표계가 EPSG:4326(WGS84)이 아닙니다 — 4326으로 내보낸 SHP를 올려 주세요').waitFor();
    await utm.getByRole('button', { name: '닫기' }).click();
  } finally {
    rmSync(root, { recursive: true, force: true });
    await apiCall(page.request, 'city_delete', { city_id: cityId, confirm_name: city, trash_drive: false }, token).catch(() => {});
  }
});

// 56차 수정 1(I2 판정, 사용자: 진행은 그대로 두고 SHP 연장을 넣으려고 다시 올린다): 진행 중인 도시에 기본 방식([새 바운더리만 추가] + [추가])으로
// 속성 SHP를 올리면 같은 ID 바운더리의 연장(전체·RK4·골목·출처)만 바뀌고 모양·조사자·상태·done_m은 그대로, 새 ID는 추가. 결과 줄이 나온다.
scenario('b56_add_updates_existing_lengths_keeps_progress', async (page) => {
  const token = await adminLogin(page.request);
  const city = `속성추가시${Date.now() % 100000}${Math.floor(Math.random() * 10)}`;
  const cityId = await newCity(page.request, token, city);
  const root = mkdtempSync(join(tmpdir(), 'b56b-'));
  const sq = (x, w = 0.01) => [[39.5 + x, 21], [39.5 + x, 21 + w], [39.5 + x + w, 21 + w], [39.5 + x + w, 21], [39.5 + x, 21]];
  try {
    await apiCall(page.request, 'boundaries_upsert', { city_id: cityId, rows: [
      { bid: 'A1', polygon: [sq(0)], link_count: 3, length_m: 400, length_src: 'geom' },
      { bid: 'A2', polygon: [sq(0.02)], link_count: 2, length_m: 300, length_src: 'txt' }] }, token);
    await setAssignee(page.request, token, cityId, 'A1', '김봉근');
    await setManualDone(page.request, token, cityId, 'A1', true);
    const dash = async () => (await apiCall(page.request, 'dashboard', { city_id: cityId }, token)).boundaries;
    const before = await dash();
    writePolygonShp(join(root, 'shp'), 'shp', [
      { id: 'A1', ring: sq(0, 0.005), all: 1.5, rk4: 0.5, alley: 1 }, // 모양이 달라도 모양은 그대로(새 바운더리만 추가)
      { id: 'a2', ring: sq(0.02), all: 0.9, rk4: 0.2, alley: 0.7 }, // 대소문자만 다른 같은 ID
      { id: 'A3', ring: sq(0.04), all: 0.8, rk4: 0.3, alley: 0.5 },
    ], [['LEN_ALL', 'all'], ['LEN_RK4', 'rk4'], ['LEN_ALLEY', 'alley']]);
    await openCity(page, cityId, '배준호', '0000');
    await page.locator('.page-head').getByRole('button', { name: '바운더리 다시 가져오기' }).click();
    const dlg = page.locator('dialog.dlg');
    assert.equal(await dlg.locator('#imp-way-add').isChecked(), true);
    await dlg.getByText('연장 칸(SHP 속성)을 고르면 같은 ID 바운더리의 연장은 그 값으로 바꿉니다(진행은 그대로)', { exact: false }).waitFor(); // 방식 안내
    await dlg.locator('#imp-bnd').setInputFiles(join(root, 'shp'));
    await dlg.locator('#imp-link').setInputFiles(FIX);
    await dlg.locator('#imp-link-pick').selectOption({ label: 'fixtures/link.shp' });
    await dlg.locator('#imp-ow-alley-add').waitFor();
    assert.equal(await dlg.locator('#imp-ow-alley-add').isChecked(), true);
    await dlg.locator('#imp-ow-alley-add').locator('xpath=ancestor::fieldset').getByText('같은 ID 바운더리의 연장만 그 값으로 바꿉니다', { exact: false }).waitFor(); // [추가] 안내
    await dlg.locator('#imp-attr-total').waitFor();
    await dlg.getByRole('button', { name: '검사' }).click();
    await dlg.locator('#imp-attr-upd', { hasText: '기존 바운더리 2개: 연장을 SHP 속성 값으로 바꿈 (전 0.70 km → 후 2.40 km) — 모양·진행은 그대로' }).waitFor();
    await dlg.getByText('골목길 새로 추가 1개 · 0.80 km', { exact: false }).waitFor();
    const sent = sentAction(page, 'boundaries_attr_length', (b) => b.rows.length > 0);
    await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    assert.deepEqual((await sent).postDataJSON().rows, [
      { bid: 'A1', length_m: 1500, rk4_length_m: 500, alley_length_m: 1000 }, { bid: 'A2', length_m: 900, rk4_length_m: 200, alley_length_m: 700 }]);
    await dlg.locator('.imp-result').getByText('기존 바운더리 2개: 연장을 SHP 속성 값으로 바꿈 (전 0.70 km → 후 2.40 km)').waitFor();
    await dlg.locator('.imp-result').getByText('새 바운더리 1개를 추가했습니다(기존 바운더리는 연장만 바꿈)').waitFor();
    await dlg.getByRole('button', { name: '닫기' }).last().click();
    const after = await dash();
    const pick = (list, bid) => list.find((b) => b.bid === bid);
    assert.deepEqual(['A1', 'A2', 'A3'].map((bid) => { const b = pick(after, bid); return [bid, b.length_m, b.rk4_length_m, b.alley_length_m, b.length_src]; }),
      [['A1', 1500, 500, 1000, 'attr'], ['A2', 900, 200, 700, 'attr'], ['A3', 800, 300, 500, 'attr']]);
    for (const bid of ['A1', 'A2']) {
      for (const k of ['polygon', 'assignee', 'status', 'manual_done', 'done_m', 'start_date', 'end_date', 'link_count']) assert.deepEqual(pick(after, bid)[k], pick(before, bid)[k], `${bid} ${k}`);
    }
    assert.deepEqual([pick(after, 'A1').assignee, pick(after, 'A1').status], ['김봉근', '완료']); // 진행 그대로
  } finally {
    rmSync(root, { recursive: true, force: true });
    await apiCall(page.request, 'city_delete', { city_id: cityId, confirm_name: city, trash_drive: false }, token).catch(() => {});
  }
});

// 24차: B-1(배정·완료, SHP에 없음)·B-2·B-3 도시 + b24 SHP(B-2 모양 바뀜·B-3·B-4)를 만든다. done()으로 정리.
async function b24Setup(page) {
  const token = await adminLogin(page.request);
  const city = `추가시${Date.now() % 100000}${Math.floor(Math.random() * 10)}`;
  const cityId = await newCity(page.request, token, city);
  const sq = (x, w = 0.01) => [[39 + x, 21], [39 + x, 21 + w], [39 + x + w, 21 + w], [39 + x + w, 21], [39 + x, 21]];
  const root = mkdtempSync(join(tmpdir(), 'b24-'));
  await apiCall(page.request, 'boundaries_upsert', {
    city_id: cityId, rows: ['B-1', 'B-2', 'B-3'].map((bid, i) => ({ bid, polygon: [sq(i * 0.02)], link_count: 0, length_m: 100 })),
  }, token);
  await setAssignee(page.request, token, cityId, 'B-1', '김봉근');
  await setManualDone(page.request, token, cityId, 'B-1', true);
  const feats = [
    { id: 'B-2', ring: sq(0.02, 0.005), sumKm: 0.5 }, // 모양 바뀜
    { id: 'B-3', ring: sq(0.04), sumKm: 0.1 },
    { id: 'B-4', ring: sq(0.06), sumKm: 0.3 },
  ];
  writePolygonShp(join(root, 'b24'), 'b24', feats);
  const boundaries = async () => (await apiCall(page.request, 'dashboard', { city_id: cityId }, token)).boundaries;
  const open = (query = '') => openCity(page, cityId, '배준호', '0000', query); // query = 실패 주입 등
  const pick = async (dlg) => {
    await dlg.locator('#imp-bnd').setInputFiles(join(root, 'b24'));
    await dlg.locator('#imp-link').setInputFiles(FIX);
    await dlg.locator('#imp-link-pick').selectOption({ label: 'fixtures/link.shp' });
    await dlg.locator('#imp-id-field').selectOption('SRC_FILE');
    await dlg.locator('#imp-attr-total').waitFor(); // 56차: SUM_LEN(km) = 전체 연장으로 짐작 — 이 시나리오는 그 값을 쓴다
  };
  const reimport = async () => {
    await page.locator('.page-head').getByRole('button', { name: '바운더리 다시 가져오기' }).click();
    return page.locator('dialog.dlg');
  };
  const done = async () => {
    rmSync(root, { recursive: true, force: true });
    await apiCall(page.request, 'city_delete', { city_id: cityId, confirm_name: city, trash_drive: false }, token);
  };
  return { token, cityId, city, root, sq, feats, boundaries, open, pick, reimport, done };
}

const sentAction = (page, action, pred = () => true) =>
  page.waitForRequest((r) => r.url().endsWith('/api') && r.postDataJSON()?.action === action && pred(r.postDataJSON()));

// 24차: [바운더리 다시 가져오기] 기본 '새 바운더리만 추가' — B-2·B-3·B-4 SHP → B-4만 들어가고 B-1은 남고 B-2 모양은 그대로.
// 링크 SHP는 도시 전체 자산이라 예전처럼 새 파일로(리뷰 I2), 바운더리 SHP는 Drive에 있으면 그대로(이미 있음, 그대로 둠).
// ROAD_K는 저장값으로 고정(우려 a). 그다음 '전체 다시 맞추기'는 예전대로 고치고 B-1을 사라지는 목록에.
scenario('b24_reimport_add_only', async (page) => {
  const s = await b24Setup(page);
  try {
    const before = await s.boundaries();
    await s.open();
    const dlg = await s.reimport();
    assert.equal(await dlg.locator('#imp-way-add').isChecked(), true); // 기본 = 새 바운더리만 추가
    await s.pick(dlg);
    // 메인도로 칸을 고르면 ROAD_K가 보이지만 새 바운더리만 추가에선 저장값(기본 1·2·3)으로 잠겨 있다 — 전체로 바꾸면 풀린다
    await dlg.locator('#imp-mesh').setInputFiles(FIX_FILES('mainmesh.shp', 'mainmesh.shx', 'mainmesh.dbf', 'mainmesh.cpg'));
    await dlg.getByLabel('3x3 메시 칸으로 만들기').check();
    await dlg.locator('#imp-roadk').waitFor();
    const roadK = () => dlg.locator('#imp-roadk input').evaluateAll((els) => els.map((e) => `${e.value}${e.checked ? '+' : ''}${e.disabled ? 'x' : ''}`));
    assert.deepEqual((await roadK()).slice(0, 4), ['1+x', '2+x', '3+x', '4x']);
    await dlg.locator('#imp-way-all').check();
    assert.deepEqual((await roadK()).slice(0, 4), ['1+', '2+', '3+', '4']);
    await dlg.locator('#imp-way-add').check();
    await dlg.getByRole('button', { name: '닫기' }).click();
    await dlg.waitFor({ state: 'detached' });
    await s.reimport();
    await s.pick(dlg);
    if (process.env.B24_SHOT) {
      await waitFontsReady(page);
      await dlg.screenshot({ path: process.env.B24_SHOT.replace(/\.png$/, '-form.png'), timeout: 30_000 });
    }
    await dlg.getByRole('button', { name: '검사' }).click();
    await dlg.getByText('연장 출처: SHP 속성 1개 · txt 0개 · 도형 0개').waitFor(); // 56차: SUM_LEN = 전체 연장(1순위)
    await dlg.getByText('골목길 새로 추가 1개 ·', { exact: false }).waitFor();
    await dlg.getByText('이미 있는 것 2개 (그대로 둠)', { exact: false }).waitFor();
    assert.equal(await dlg.getByText('사라지는 바운더리').count(), 0); // B-1은 지우기 목록에도 안 올라온다
    if (process.env.B24_SHOT) {
      await waitFontsReady(page);
      await dlg.screenshot({ path: process.env.B24_SHOT, timeout: 30_000 });
    }
    const probe = sentAction(page, 'boundaries_add_only', (b) => b.rows.length === 0);
    const sentRows = sentAction(page, 'boundaries_add_only', (b) => b.rows.length > 0);
    const sentFiles = sentAction(page, 'asset_sessions');
    const sentK = [];
    page.on('request', (r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'city_set_main_road_k' && sentK.push(r));
    await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    await probe; // 올리기 전에 서버가 새 판인지 확인
    assert.deepEqual((await sentRows).postDataJSON().rows.map((r) => r.bid), ['B-4']);
    const files = (await sentFiles).postDataJSON().files;
    assert.ok(files.filter((f) => f.kind === 'boundary').every((f) => f.create_only === true), JSON.stringify(files)); // Drive에 있으면 덮지 않음
    assert.ok(files.filter((f) => f.kind === 'network').every((f) => f.create_only === undefined), JSON.stringify(files)); // 링크 SHP는 바꾼다
    await dlg.getByText('새 바운더리 1개를 추가했습니다(기존 바운더리는 연장만 바꿈)').waitFor(); // 56차 수정 1: 같은 ID는 연장만 SHP 속성으로
    await dlg.getByText('기존 바운더리 2개: 연장을 SHP 속성 값으로 바꿈 (전 0.20 km → 후 0.60 km)').waitFor();
    await dlg.getByText('링크 SHP를 새 파일로 바꿨습니다').waitFor();
    assert.equal(await dlg.locator('.imp-stages li', { hasText: '지우기' }).count(), 0);
    assert.equal(sentK.length, 0); // ROAD_K 저장 단계 없음
    await dlg.getByRole('button', { name: '닫기' }).last().click();
    await page.locator('.list tbody tr', { hasText: 'B-4' }).waitFor();

    const after = await s.boundaries();
    assert.deepEqual(after.map((b) => b.bid).sort(), ['B-1', 'B-2', 'B-3', 'B-4']);
    const LEN = ['length_m', 'rk4_length_m', 'alley_length_m', 'length_src'];
    const rest = (b) => Object.fromEntries(Object.entries(b).filter(([k]) => !LEN.includes(k)));
    for (const bid of ['B-1', 'B-2', 'B-3']) assert.deepEqual(rest(after.find((b) => b.bid === bid)), rest(before.find((b) => b.bid === bid)), bid); // 모양·진행 그대로
    assert.deepEqual(after.find((b) => b.bid === 'B-1'), before.find((b) => b.bid === 'B-1')); // SHP에 없는 B-1은 전부 그대로
    assert.deepEqual(['B-2', 'B-3'].map((bid) => after.find((b) => b.bid === bid)).map((b) => [b.length_m, b.length_src]), [[500, 'attr'], [100, 'attr']]);
    const b1 = after.find((b) => b.bid === 'B-1');
    assert.equal(b1.assignee, '김봉근');
    assert.equal(b1.manual_done, true);

    // 한 번 더(B-5 추가된 SHP): Drive의 b24 SHP는 내용이 달라도 "이미 있음, 그대로 둠", 같은 링크 SHP는 "같은 파일 있음" — 링크 안내 없음
    writePolygonShp(join(s.root, 'b24'), 'b24', [...s.feats, { id: 'B-5', ring: s.sq(0.08), sumKm: 0.2 }]);
    const again = await s.reimport();
    await s.pick(again);
    await again.getByRole('button', { name: '검사' }).click();
    await again.getByText('골목길 새로 추가 1개 ·', { exact: false }).waitFor();
    await again.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    await again.getByText('새 바운더리 1개를 추가했습니다(기존 바운더리는 연장만 바꿈)').waitFor();
    const state = (name) => again.locator('.imp-file').filter({ has: page.locator('.imp-file-name').getByText(name, { exact: true }) }).locator('.imp-file-state').textContent();
    assert.equal(await state('b24.shp'), '이미 있음, 그대로 둠');
    assert.equal(await state('link.shp'), '같은 파일 있음');
    assert.equal(await again.getByText('링크 SHP를 새 파일로 바꿨습니다').count(), 0);
    await again.getByRole('button', { name: '닫기' }).last().click();
    await page.locator('.list tbody tr', { hasText: 'B-5' }).waitFor();

    // 전체 다시 맞추기는 예전 그대로: B-2 모양이 바뀌고, B-1은 사라지는 목록(체크 안 하면 그대로)
    const re = await s.reimport();
    await re.locator('#imp-way-all').check();
    await s.pick(re);
    await re.getByRole('button', { name: '검사' }).click();
    await re.getByText('골목길 4개 ·', { exact: false }).waitFor();
    await re.getByText('사라지는 바운더리 1개').waitFor();
    const sentAll = sentAction(page, 'boundaries_upsert');
    await re.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    assert.equal((await sentAll).postDataJSON().rows.length, 4);
    await re.getByText('바운더리 4개를 저장했습니다').waitFor();
    await re.getByRole('button', { name: '닫기' }).last().click();
    const last = await s.boundaries();
    assert.deepEqual(last.map((b) => b.bid).sort(), ['B-1', 'B-2', 'B-3', 'B-4', 'B-5']);
    assert.notEqual(JSON.stringify(last.find((b) => b.bid === 'B-2').polygon), JSON.stringify(before.find((b) => b.bid === 'B-2').polygon));
    assert.equal(last.find((b) => b.bid === 'B-1').assignee, '김봉근');
  } finally {
    await s.done();
  }
});

// 24차 리뷰(배포 안전): 옛 Edge = boundaries_add_only를 모르는 action(400) → 올리기·저장 전에 멈추고 "서버를 먼저 배포" 안내.
scenario('b24_add_only_old_server_stops_before_anything', async (page) => {
  const s = await b24Setup(page);
  try {
    const before = await s.boundaries();
    await s.open('?fail=no_add_only');
    const dlg = await s.reimport();
    await s.pick(dlg);
    await dlg.getByRole('button', { name: '검사' }).click();
    const sent = [];
    page.on('request', (r) => r.url().endsWith('/api') && sent.push(r.postDataJSON()?.action));
    await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    await dlg.getByRole('alert').getByText('서버를 먼저 배포해야 합니다', { exact: false }).waitFor();
    assert.deepEqual(sent.filter((a) => a !== 'boundaries_add_only'), [], JSON.stringify(sent)); // 파일·저장 요청 없음
    assert.deepEqual(await s.boundaries(), before);
  } finally {
    await s.done();
  }
});

// 24차 리뷰 I1·M2: 이번에 새로 올린 파일은 create_only여도 R21 Drive 확인(md5)을 받는다. 저장 응답이 끊겨 [이어서 하기]로
// 같은 묶음을 다시 보내 서버가 inserted 0을 줘도 끝 문구는 실제 추가 수.
scenario('b24_add_only_drive_verify_and_resumed_save', async (page) => {
  const s = await b24Setup(page);
  try {
    await s.open('?fail=corrupt_once,add_only_lost_once');
    const dlg = await s.reimport();
    await s.pick(dlg);
    await dlg.getByRole('button', { name: '검사' }).click();
    await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    await dlg.getByRole('button', { name: '이어서 하기' }).waitFor();
    const total = await dlg.locator('.imp-file').count();
    assert.equal(await dlg.locator('.s-fail', { hasText: 'Drive 내용이 다름' }).count(), total);
    await dlg.getByRole('button', { name: '이어서 하기' }).click();
    await dlg.getByRole('alert').getByText('서버 오류', { exact: false }).waitFor(); // 저장 응답이 한 번 끊김(서버는 이미 넣음)
    await dlg.getByRole('button', { name: '이어서 하기' }).click();
    await dlg.getByText('새 바운더리 1개를 추가했습니다(기존 바운더리는 연장만 바꿈)').waitFor();
    assert.deepEqual((await s.boundaries()).map((b) => b.bid).sort(), ['B-1', 'B-2', 'B-3', 'B-4']);
  } finally {
    await s.done();
  }
});

// 44차 [추가]/[덮어쓰기]: 골목길 덮어쓰기는 확인 두 번(각 단계 취소 = 아무 요청도 없음), 확정하면 그 종류만 새 묶음(B-1 진행 기록 사라짐),
// 다른 이름 SHP로 다시 덮어쓰면 옛 SHP 묶음이 Drive 휴지통으로. 기본은 [추가](예전 그대로 — b24 시나리오들).
const b44Sent = (page) => {
  const log = [];
  page.on('request', (r) => {
    const b = r.url().endsWith('/api') ? jsonBody(r) : null;
    if (b?.action) log.push(b.action);
  });
  return log;
};
// 로그인한 채로 그 도시를 다시 연다(query = 실패 주입).
const b44Reopen = async (page, cityId, query = '') => {
  await page.goto(`${BASE}${query}#city=${cityId}`);
  const loaded = page.waitForResponse((r) => r.url().endsWith('/api') && r.request().postDataJSON()?.action === 'dashboard' && r.request().postDataJSON()?.city_id === cityId, { timeout: 20_000 });
  await page.reload();
  await loaded;
};
const b44Writes = (log) => log.filter((a) => !['dashboard', 'overview', 'import_files', 'link_files', 'asset_get', 'me', 'whoami', 'map_settings', 'txt_files', 'sheet_only_cities', 'link_compact_status', 'poly_rev'].includes(a) && !a.startsWith('__test'));

scenario('b44_overwrite_alley_two_confirms', async (page) => {
  const s = await b24Setup(page);
  try {
    const before = await s.boundaries();
    await s.open();
    const dlg = await s.reimport();
    await s.pick(dlg);
    assert.equal(await dlg.locator('#imp-ow-alley-add').isChecked(), true, '기본 [추가]');
    assert.equal(await dlg.locator('#imp-ow-link-add').isChecked(), true);
    assert.equal(await dlg.locator('#imp-ow-main').isVisible(), false, '메인도로 SHP를 안 골랐으면 안 보임');
    await dlg.locator('#imp-ow-alley').locator('xpath=..').getByText(/^지금 골목길 바운더리 3개 · 파일 \d+개$/).waitFor();
    await dlg.locator('#imp-ow-alley-over').check();
    await dlg.getByRole('button', { name: '검사' }).click();
    await dlg.getByText('골목길 3개 ·', { exact: false }).waitFor();
    await dlg.getByText('덮어쓰기 — 지금 3개와 진행 기록은 지움', { exact: false }).waitFor();
    assert.equal(await dlg.locator('#imp-pick-alley').count(), 0, '덮어쓰기는 고르기 없음');

    const log = b44Sent(page);
    const log2 = apiLog(page);
    const go = dlg.getByRole('button', { name: '문제 없는 것만 가져오기' });
    // 1) 첫 확인에서 취소
    await go.click();
    const ask = page.getByRole('alertdialog', { name: '덮어쓰기 확인' });
    await ask.getByText('골목길 바운더리 3개와 진행 기록(상태·담당자·시작일·완료일·완료 연장·현장 완료·영상 조사)을 모두 지우고 새 파일 기준으로 처음부터 시작합니다.').waitFor();
    await ask.getByText('일일 기록과 올린 조사 파일은 남습니다.').waitFor();
    await ask.getByRole('button', { name: '취소' }).click();
    await ask.waitFor({ state: 'detached' });
    // 2) 두 번째 확인: 틀린 글자면 [덮어쓰기] 꺼짐, 취소
    await go.click();
    await ask.getByRole('button', { name: '계속' }).click();
    const typed = page.getByRole('alertdialog', { name: '되돌릴 수 없습니다' });
    const ok = typed.getByRole('button', { name: '덮어쓰기' });
    assert.equal(await ok.isDisabled(), true);
    await typed.locator('#imp-ow-confirm').fill('다른시');
    assert.equal(await ok.isDisabled(), true);
    await typed.getByRole('button', { name: '취소' }).click();
    await typed.waitFor({ state: 'detached' });
    await page.waitForTimeout(300);
    assert.deepEqual(b44Writes(log), [], '취소하면 아무 요청도 없음');
    assert.deepEqual(await s.boundaries(), before);
    // 3) 끝까지
    await go.click();
    await ask.getByRole('button', { name: '계속' }).click();
    await typed.locator('#imp-ow-confirm').fill(s.city);
    await ok.click();
    await dlg.getByText('골목길: 덮어씀 3→3개').waitFor();
    assert.equal(await dlg.getByText('기존 바운더리는 그대로', { exact: false }).count(), 0);
    await dlg.getByText(/^드라이브 휴지통으로 옮긴 파일 \d+개$/).waitFor();
    const w = b44Writes(log);
    assert.ok(w.includes('boundaries_overwrite') && w.includes('import_trash_old'), w.join(' '));
    const tokens = new Set(log2.filter((b) => ['boundaries_overwrite', 'import_trash_old'].includes(b.action)).map((b) => b.token));
    assert.equal(tokens.size, 1, '휴지통은 그 덮어쓰기 확정의 token으로');
    assert.equal(w.filter((a) => a === 'boundaries_add_only').length, 1, '새 바운더리만 추가 확인용(빈 rows)뿐 — 저장은 덮어쓰기로');
    assert.equal(w.includes('boundaries_upsert'), false, w.join(' '));
    assert.ok(w.indexOf('asset_sessions') < w.indexOf('boundaries_overwrite') && w.indexOf('boundaries_overwrite') < w.indexOf('import_trash_old'), '올리기 → DB → 휴지통');
    await dlg.getByRole('button', { name: '닫기' }).last().click();
    const after = await s.boundaries();
    assert.deepEqual(after.map((b) => b.bid).sort(), ['B-2', 'B-3', 'B-4']);
    assert.ok(after.every((b) => b.assignee == null && !b.manual_done), JSON.stringify(after.map((b) => [b.bid, b.assignee, b.manual_done])));
    assert.notEqual(JSON.stringify(after.find((b) => b.bid === 'B-2').polygon), JSON.stringify(before.find((b) => b.bid === 'B-2').polygon));

    // 다른 이름 SHP(b44)로 다시 덮어쓰기 — 옛 b24.* 는 휴지통(지워지지 않고 trashed), 새 b44.* 만 남는다
    writePolygonShp(join(s.root, 'b44'), 'b44', [{ id: 'B-9', ring: s.sq(0.1), sumKm: 0.2 }]);
    const again = await s.reimport();
    await again.locator('#imp-bnd').setInputFiles(join(s.root, 'b44'));
    await again.locator('#imp-id-field').selectOption('SRC_FILE');
    await again.locator('#imp-ow-alley-over').check();
    await again.getByRole('button', { name: '검사' }).click();
    await again.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    await ask.getByRole('button', { name: '계속' }).click();
    await typed.locator('#imp-ow-confirm').fill('덮어쓰기');
    await ok.click();
    await again.getByText('골목길: 덮어씀 3→1개').waitFor();
    const moved = Number((await again.getByText(/^드라이브 휴지통으로 옮긴 파일 \d+개$/).textContent()).match(/\d+/)[0]);
    assert.ok(moved >= 3, `옮긴 파일 ${moved}`);
    const live = (await drivePaths(page.request, true)).filter((p) => p.includes(`조사구역_바운더리/${s.city}/`));
    const all = (await drivePaths(page.request)).filter((p) => p.includes(`조사구역_바운더리/${s.city}/`));
    assert.ok(live.some((p) => p.endsWith('/b44.shp')) && !live.some((p) => /\/b24\.\w+$/.test(p)), live.join(' '));
    assert.ok(all.some((p) => p.endsWith('/b24.shp')), '휴지통 = 영구 삭제 아님');
    await again.getByRole('button', { name: '닫기' }).last().click();
    assert.deepEqual((await s.boundaries()).map((b) => b.bid), ['B-9']);
  } finally {
    await s.done();
  }
});

// 리뷰 R1-I1: 확정 직전 409 new_missing(겹친 덮어쓰기가 새 파일을 치움) → "새 파일이 없어졌습니다" [다시 올리기] → 파일 단계부터
// 다시(asset_sessions) → 두 번째 확정이 되고 끝난다. 그 전엔 데이터 그대로.
scenario('b44_overwrite_new_missing_reuploads', async (page) => {
  const s = await b24Setup(page);
  try {
    const before = await s.boundaries();
    await s.open('?fail=new_missing_once');
    const dlg = await s.reimport();
    await s.pick(dlg);
    await dlg.locator('#imp-ow-alley-over').check();
    await dlg.getByRole('button', { name: '검사' }).click();
    await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    await page.getByRole('alertdialog', { name: '덮어쓰기 확인' }).getByRole('button', { name: '계속' }).click();
    const typed = page.getByRole('alertdialog', { name: '되돌릴 수 없습니다' });
    await typed.locator('#imp-ow-confirm').fill(s.city);
    await typed.getByRole('button', { name: '덮어쓰기' }).click();
    const lost = page.getByRole('alertdialog', { name: '새 파일이 없어졌습니다' });
    await lost.getByText('다른 덮어쓰기와 겹쳐 새 파일이 없어졌습니다 — 파일부터 다시 올립니다 (지금 데이터는 그대로입니다)').waitFor();
    assert.deepEqual(await s.boundaries(), before, '확정 안 됨 — 데이터 그대로');
    const log = apiLog(page);
    await lost.getByRole('button', { name: '다시 올리기' }).click();
    await dlg.getByText('골목길: 덮어씀 3→3개').waitFor();
    const acts = log.map((b) => b.action);
    assert.ok(acts.indexOf('asset_sessions') !== -1 && acts.indexOf('asset_sessions') < acts.indexOf('boundaries_overwrite'), acts.join(' '));
    assert.equal(acts.filter((a) => a === 'boundaries_overwrite').length, 1);
    await dlg.getByRole('button', { name: '닫기' }).last().click();
    assert.deepEqual((await s.boundaries()).map((b) => b.bid).sort(), ['B-2', 'B-3', 'B-4']);
  } finally {
    await s.done();
  }
});

// 링크 [덮어쓰기]: 확인 한 번(도시 이름 입력 없음). 휴지통이 실패하면 결과에 알리고 [휴지통 다시 시도] — 바운더리는 그대로.
scenario('b44_overwrite_link_one_confirm_trash_fail', async (page) => {
  const s = await b24Setup(page);
  const old = join(s.root, 'oldlink');
  mkdirSync(old, { recursive: true });
  for (const ext of ['shp', 'shx', 'dbf', 'cpg']) copyFileSync(`${FIX}/link.${ext}`, join(old, `link_old.${ext}`));
  try {
    const before = await s.boundaries();
    await s.open();
    let dlg = await s.reimport();
    await dlg.locator('#imp-link').setInputFiles(old); // [추가]로 옛 이름 링크 먼저
    await dlg.getByRole('button', { name: '검사' }).click();
    await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    await dlg.getByText('고른 항목만 바꿨습니다', { exact: false }).waitFor();
    await dlg.getByRole('button', { name: '닫기' }).last().click();

    await b44Reopen(page, s.cityId, '?fail=import_trash_old');
    dlg = await s.reimport();
    await dlg.locator('#imp-link').setInputFiles(FIX);
    await dlg.locator('#imp-link-pick').selectOption({ label: 'fixtures/link.shp' });
    await dlg.locator('#imp-ow-link').locator('xpath=..').getByText('지금 링크 파일 1묶음').waitFor();
    await dlg.locator('#imp-ow-link-over').check();
    await dlg.getByRole('button', { name: '검사' }).click();
    await dlg.getByText('덮어쓰기 — 옛 링크 파일은 Drive 휴지통으로 옮깁니다. 지도에 보이는 링크 SHP·경량 파일을 새 것으로 바꿉니다 — 일일 계산은 KSA 도로망 파일 기준이라 영향이 없습니다').waitFor();
    await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    const ask = page.getByRole('alertdialog', { name: '덮어쓰기 확인' });
    await ask.getByText('링크 파일 1묶음: 지도에 보이는 링크 SHP·경량 파일을 새 것으로 바꿉니다 — 일일 계산은 KSA 도로망 파일 기준이라 영향이 없습니다.').waitFor();
    await ask.getByRole('button', { name: '계속' }).click();
    await dlg.getByText('링크 파일을 새 것으로 바꿨습니다 — 지도와 다음 가져오기 연장 계산에 쓰입니다(일일 계산은 KSA 도로망 기준이라 영향 없음)').waitFor();
    assert.equal(await page.getByRole('alertdialog', { name: '되돌릴 수 없습니다' }).count(), 0, '링크는 확인 한 번');
    await dlg.locator('.imp-trash-fail', { hasText: 'Drive 휴지통으로 옮기지 못한 옛 파일(링크 파일)이 있습니다' }).waitFor();
    await dlg.getByRole('button', { name: '휴지통 다시 시도' }).waitFor();
    assert.deepEqual(await s.boundaries(), before, '바운더리는 그대로');
    await dlg.getByRole('button', { name: '닫기' }).last().click();

    // 실패 주입 없이 다시 덮어쓰기 → 옛 link_old.* 가 휴지통으로(다음 덮어쓰기가 다시 옮긴다)
    await b44Reopen(page, s.cityId);
    dlg = await s.reimport();
    await dlg.locator('#imp-link').setInputFiles(FIX);
    await dlg.locator('#imp-link-pick').selectOption({ label: 'fixtures/link.shp' });
    await dlg.locator('#imp-ow-link').locator('xpath=..').getByText('지금 링크 파일 2묶음').waitFor();
    await dlg.locator('#imp-ow-link-over').check();
    await dlg.getByRole('button', { name: '검사' }).click();
    await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    await ask.getByRole('button', { name: '계속' }).click();
    await dlg.getByText(/^드라이브 휴지통으로 옮긴 파일 \d+개$/).waitFor();
    assert.equal(await dlg.locator('.imp-trash-fail').count(), 0);
    const live = (await drivePaths(page.request, true)).filter((p) => p.includes(`네트워크_링크/${s.city}/`));
    assert.ok(live.some((p) => p.endsWith('/link.shp')) && !live.some((p) => p.includes('/link_old.')), live.join(' '));
    await dlg.getByRole('button', { name: '닫기' }).last().click();
  } finally {
    await s.done();
  }
});

// 25차: 다시 가져오기는 항목마다 따로 고른다 — 고른 항목만 바뀐다. 보낸 /api 요청을 [action, body]로 모은다.
const apiLog = (page) => {
  const log = [];
  page.on('request', (r) => {
    const b = r.url().endsWith('/api') ? jsonBody(r) : null;
    if (b?.action) log.push(b);
  });
  return log;
};
const fileState = (dlg, name) => dlg.locator('.imp-file').filter({ has: dlg.page().locator('.imp-file-name').getByText(name, { exact: true }) }).locator('.imp-file-state').textContent();
const itemState = (dlg, id) => dlg.locator(`#${id}`).locator('xpath=..').locator('.imp-item-state').textContent();
// 33차: 항목 줄의 "지금 Drive에 있음/없음"은 import_files 응답 뒤에 바뀐다 — 그 글자가 될 때까지 기다린다.
const waitItem = (dlg, id, text) => dlg.locator(`#${id}`).locator('xpath=..').locator('.imp-item-state', { hasText: text }).waitFor();
const DRIVE_HAS = (name) => new RegExp(`^지금 Drive에 있음 \\(${name.replace(/[.()]/g, '\\$&')}, \\d{4}-\\d{2}-\\d{2}\\) · 그대로 둠$`);

// (a) txt 폴더만: 지금 도시에 있는 bid의 txt만 올라가고(새 바운더리만 추가 = Drive에 있으면 그대로), 바운더리·링크는 그대로.
//     전체 다시 맞추기에서 txt만 고르면 그 txt를 새 내용으로 바꾼다(바운더리는 역시 그대로).
scenario('b25_reimport_txt_only', async (page) => {
  const s = await b24Setup(page);
  try {
    const before = await s.boundaries();
    const txtDir = join(s.root, 'txt');
    mkdirSync(txtDir);
    copyFileSync(`${FIX}/ZD_001.txt`, join(txtDir, 'B-1.txt'));
    copyFileSync(`${FIX}/ZD_002.txt`, join(txtDir, 'B-9.txt')); // 이 도시에 없는 bid
    await s.open();
    const log = apiLog(page);
    const dlg = await s.reimport();
    for (const id of ['imp-bnd', 'imp-txt', 'imp-link', 'imp-ksa']) await waitItem(dlg, id, '지금 Drive에 없음'); // 33차
    await dlg.getByText('txt만 고르면 지금 바운더리 것 중 Drive에 없는 것만 올립니다', { exact: false }).waitFor(); // 리뷰 M5
    await dlg.getByRole('button', { name: '검사' }).click();
    await dlg.getByRole('alert').getByText('바꿀 항목을 하나 이상 골라 주세요').waitFor();
    await dlg.locator('#imp-txt').setInputFiles(txtDir);
    assert.equal(await itemState(dlg, 'imp-txt'), '새 파일 고름');
    await dlg.getByRole('button', { name: '검사' }).click();
    await dlg.getByText('골목길 바운더리는 그대로 둡니다').waitFor();
    await dlg.getByText('txt 1개 올림 — Drive에 이미 있는 txt는 그대로 둠', { exact: false }).waitFor();
    await dlg.locator('.imp-group', { hasText: '이 도시에 없는 바운더리의 txt' }).getByText('B-9.txt', { exact: true }).waitFor();
    assert.equal(await dlg.locator('#imp-pick-alley').count(), 0);
    await dlg.getByRole('button', { name: '문제 1개는 빼고 가져오기' }).click();
    await dlg.getByText('고른 항목만 바꿨습니다(파일 1개 올림 · 바운더리는 그대로)').waitFor();
    const acts = log.map((b) => b.action);
    for (const a of ['asset_get', 'boundaries_upsert', 'boundaries_delete', 'city_set_total', 'city_set_main_road_k']) assert.ok(!acts.includes(a), `${a}: ${acts}`);
    assert.ok(log.filter((b) => b.action === 'boundaries_add_only').every((b) => b.rows.length === 0), '프로브만');
    const files = log.filter((b) => b.action === 'asset_sessions').flatMap((b) => b.files);
    assert.deepEqual([...new Set(files.map((f) => `${f.kind}:${f.name}`))], ['boundary_txt:B-1.txt']);
    assert.equal(files[0].create_only, true);
    const { city } = s;
    const paths = await drivePaths(page.request, true);
    assert.ok(paths.some((p) => p.endsWith(`/${city}/txt/B-1.txt`)), paths.join(" "));
    assert.ok(!paths.some((p) => p.includes(`/${city}/`) && !p.endsWith("/B-1.txt")), "다른 파일 없음");
    await dlg.getByRole('button', { name: '닫기' }).last().click();
    assert.deepEqual(await s.boundaries(), before);

    // 내용을 바꿔 다시: 새 바운더리만 추가 = Drive의 B-1.txt 그대로 / 전체 다시 맞추기 = 새 내용으로
    copyFileSync(`${FIX}/ZD_002.txt`, join(txtDir, 'B-1.txt'));
    const again = await s.reimport();
    await again.locator('#imp-txt').setInputFiles(txtDir);
    await again.getByRole('button', { name: '검사' }).click();
    await again.getByRole('button', { name: '문제 1개는 빼고 가져오기' }).click();
    await again.getByText('고른 항목만 바꿨습니다(파일 0개 올림, 1개는 Drive에 이미 있어 그대로', { exact: false }).waitFor();
    assert.equal(await fileState(again, 'B-1.txt'), '이미 있음, 그대로 둠');
    await again.getByRole('button', { name: '닫기' }).last().click();
    const all = await s.reimport();
    await all.locator('#imp-way-all').check();
    await all.locator('#imp-txt').setInputFiles(txtDir);
    await all.getByRole('button', { name: '검사' }).click();
    await all.getByText('txt 1개 올림 (연장은 다시 안 구함)').waitFor();
    await all.getByRole('button', { name: '문제 1개는 빼고 가져오기' }).click();
    await all.getByText('고른 항목만 바꿨습니다(파일 1개 올림 · 바운더리는 그대로)').waitFor();
    assert.equal(await fileState(all, 'B-1.txt'), '완료');
    await all.getByRole('button', { name: '닫기' }).last().click();
    assert.deepEqual(await s.boundaries(), before);

  } finally {
    await s.done();
  }
});

// (b) 링크 SHP만 → 링크 SHP 바뀜 + 지도용 경량 파일 다시 만듦, 바운더리 그대로.
// (c) 그다음 바운더리 SHP만(새 bid 3개) → Drive의 링크 원본으로 연장 계산, B-5 체크를 빼면 B-4·B-6만 추가(txt도 그것만).
scenario('b25_reimport_link_only_then_pick_new_bids', async (page) => {
  const s = await b24Setup(page);
  try {
    const before = await s.boundaries();
    await s.open();
    const log = apiLog(page);
    const dlg = await s.reimport();
    await dlg.locator('#imp-link').setInputFiles(FIX);
    await dlg.locator('#imp-link-pick').selectOption({ label: 'fixtures/link.shp' });
    await dlg.getByRole('button', { name: '검사' }).click();
    await dlg.getByText('링크 SHP를 새 파일로 바꿉니다', { exact: false }).waitFor();
    await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    await dlg.getByText('링크 SHP를 새 파일로 바꿨습니다').waitFor();
    await dlg.getByText('고른 항목만 바꿨습니다', { exact: false }).waitFor();
    const kinds = new Set(log.filter((b) => b.action === 'asset_sessions').flatMap((b) => b.files.map((f) => f.kind)));
    assert.ok([...kinds].every((k) => k === 'network' || k === 'link_compact'), [...kinds].join());
    await waitCompact(page.request, s.token, s.cityId); // 21차 경량 파일도 원본 옆에
    assert.ok(!log.some((b) => b.action === 'boundaries_add_only' && b.rows.length));
    await dlg.getByRole('button', { name: '닫기' }).last().click();
    assert.deepEqual(await s.boundaries(), before);

    // 리뷰 M1(b): 새 바운더리만 추가인데 SHP에 새 bid가 없으면 Drive 링크를 아예 안 받는다.
    writePolygonShp(join(s.root, 'old'), 'old', [{ id: 'b-2', ring: s.sq(0.02, 0.005), sumKm: 0.5 }]); // 대소문자만 다른 기존 bid
    log.length = 0;
    const none = await s.reimport();
    await none.locator('#imp-bnd').setInputFiles(join(s.root, 'old'));
    await none.locator('#imp-id-field').selectOption('SRC_FILE');
    await noAttr(none); // 56차 수정 1: 속성 연장을 고르면 같은 ID 연장을 바꾸게 되어 '없음'이 아니다 — 이 경우는 (없음)으로
    await none.getByRole('button', { name: '검사' }).click();
    await none.getByText('새로 추가할 바운더리가 없습니다').waitFor();
    assert.equal(log.filter((b) => b.action === 'asset_get' && !b.name.endsWith('.ksl')).length, 0);
    await none.getByRole('button', { name: '닫기' }).click();
    await none.waitFor({ state: 'detached' });

    writePolygonShp(join(s.root, 'b25'), 'b25', [
      { id: 'B-2', ring: s.sq(0.02, 0.005), sumKm: null }, // 이미 있음(56차: SUM_LEN 빈칸 — 값이 있으면 [추가]가 그 연장을 바꾼다)
      { id: 'B-4', ring: s.sq(0.06), sumKm: 0.3 },
      { id: 'B-5', ring: s.sq(0.08), sumKm: 0.2 },
      { id: 'B-6', ring: s.sq(0.10), sumKm: 0.1 },
    ]);
    const txtDir = join(s.root, 'b25');
    for (const b of ['B-4', 'B-5']) copyFileSync(`${FIX}/ZD_001.txt`, join(txtDir, `${b}.txt`));
    log.length = 0;
    const re = await s.reimport();
    await re.locator('#imp-bnd').setInputFiles(txtDir);
    await re.locator('#imp-txt').setInputFiles(txtDir);
    await re.locator('#imp-id-field').selectOption('SRC_FILE');
    assert.equal(await itemState(re, 'imp-bnd'), '새 파일 고름');
    await waitItem(re, 'imp-link', DRIVE_HAS('link.shp')); // 33차: (b)에서 올린 링크 SHP
    if (process.env.B25_SHOT) {
      await waitFontsReady(page);
      await re.screenshot({ path: process.env.B25_SHOT.replace(/\.png$/, '-form.png'), timeout: 30_000 });
    }
    await re.getByRole('button', { name: '검사' }).click();
    await re.getByText('연장 계산은 Drive에 있는 링크 SHP(link.shp) 그대로 씀').waitFor();
    const linkGets = () => log.filter((b) => b.action === 'asset_get' && !b.name.endsWith('.ksl')).map((b) => b.name).sort();
    assert.deepEqual(linkGets(), ['link.dbf', 'link.shp']); // 경량 .ksl 아님(21차)
    // 리뷰 M1(a): [다시 고르기] → [검사]를 되풀이해도 Drive 판(이름·md5)이 같으면 다시 안 받는다
    await re.getByRole('button', { name: '다시 고르기' }).click();
    await re.getByRole('button', { name: '검사' }).click();
    await re.getByText('연장 계산은 Drive에 있는 링크 SHP(link.shp) 그대로 씀').waitFor();
    assert.deepEqual(linkGets(), ['link.dbf', 'link.shp']);
    const pick = re.locator('#imp-pick-alley');
    await re.getByText('골목길 새로 추가 3개 ·', { exact: false }).waitFor();
    await pick.getByText('3개 중 3개 추가').waitFor();
    await pick.getByLabel('B-5').uncheck();
    await pick.getByText('3개 중 2개 추가').waitFor();
    await re.getByText('골목길 새로 추가 2개 ·', { exact: false }).waitFor(); // 리뷰 M2: 요약도 체크를 따라간다
    await pick.getByRole('button', { name: '모두 해제' }).click();
    assert.equal(await re.getByRole('button', { name: '문제 없는 것만 가져오기' }).isDisabled(), true);
    await re.getByText('추가할 바운더리를 하나 이상 골라 주세요').waitFor();
    await pick.getByRole('button', { name: '모두 선택' }).click();
    await pick.getByLabel('B-5').uncheck();
    if (process.env.B25_SHOT) {
      await waitFontsReady(page);
      await re.screenshot({ path: process.env.B25_SHOT, timeout: 30_000 });
    }
    await re.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    await re.getByText('새 바운더리 2개를 추가했습니다(기존 바운더리는 그대로)').waitFor();
    assert.deepEqual(log.filter((b) => b.action === 'boundaries_add_only' && b.rows.length).flatMap((b) => b.rows.map((r) => r.bid)), ['B-4', 'B-6']);
    const files = log.filter((b) => b.action === 'asset_sessions').flatMap((b) => b.files);
    assert.ok(!files.some((f) => f.kind === 'network'), '링크 SHP는 안 올림');
    assert.deepEqual([...new Set(files.filter((f) => f.kind === 'boundary_txt').map((f) => f.name))], ['B-4.txt']); // B-5는 체크 뺌
    await re.getByRole('button', { name: '닫기' }).last().click();
    const after = await s.boundaries();
    assert.deepEqual(after.map((b) => b.bid).sort(), ['B-1', 'B-2', 'B-3', 'B-4', 'B-6']);
    for (const b of before) assert.deepEqual(after.find((x) => x.bid === b.bid), b, b.bid);

    // 리뷰 M4: 전체 다시 맞추기에서 바운더리 SHP를 골랐는데 행이 다 빠지면(B-7 두 번 = 같은 ID) txt가 있어도 [가져오기]는 꺼진다.
    writePolygonShp(join(s.root, 'dup'), 'dup', [{ id: 'B-7', ring: s.sq(0.12), sumKm: 0.1 }, { id: 'B-7', ring: s.sq(0.14), sumKm: 0.1 }]);
    const dup = await s.reimport();
    await dup.locator('#imp-way-all').check();
    await dup.locator('#imp-bnd').setInputFiles(join(s.root, 'dup'));
    await dup.locator('#imp-txt').setInputFiles(txtDir); // B-4·B-5 txt
    await dup.locator('#imp-id-field').selectOption('SRC_FILE');
    await dup.getByRole('button', { name: '검사' }).click();
    await dup.getByText('가져올 바운더리가 없습니다').waitFor();
    assert.equal(await dup.locator('.dlg-actions .btn.primary').isDisabled(), true);
    await dup.getByRole('button', { name: '닫기' }).click();
  } finally {
    await s.done();
  }
});

scenario('import_upload_failure_retry', async (page) => {
  const dlg = await openImport(page, '+ 도시', `${BASE}?fail=upload_once`); // 파일마다 처음 3번 500 — 자동 재시도로도 실패
  await dlg.getByLabel('도시 이름', { exact: true }).fill('재시도시');
  await pickFixtures(dlg);
  await dlg.getByRole('button', { name: '검사' }).click();
  await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();

  await dlg.getByRole('button', { name: '이어서 하기' }).waitFor();
  await dlg.getByRole('alert').getByText('올리지 못했습니다', { exact: false }).waitFor();
  const total = await dlg.locator('.imp-file').count();
  assert.equal(await dlg.locator('.s-fail').count(), total);
  await dlg.locator('.imp-stages li', { hasText: '바운더리 저장' }).getByText('0/2').waitFor(); // 파일이 빠졌는데 저장으로 안 넘어감
  assert.equal(await dlg.locator('.s-done').count(), 0);

  await dlg.locator('.imp-file').first().getByRole('button', { name: '다시 시도' }).click(); // 파일 하나만 다시
  await dlg.locator('.imp-file').first().locator('.s-done').waitFor();
  assert.equal(await dlg.locator('.s-fail').count(), total - 1);

  await dlg.getByRole('button', { name: '이어서 하기' }).click(); // 나머지는 새 주소로 다시
  await dlg.getByText('바운더리 2개를 저장했습니다').waitFor();
  assert.equal(await dlg.locator('.s-done').count(), total);
});

scenario('import_drive_verify_blocks_save', async (page) => {
  // 파일마다 첫 PUT은 200인데 저장된 내용이 다르다(마지막 바이트) — 올린 뒤 Drive 확인(R21)이 잡아야 한다
  const dlg = await openImport(page, '+ 도시', `${BASE}?fail=corrupt_once`);
  await dlg.getByLabel('도시 이름', { exact: true }).fill('확인시');
  await pickFixtures(dlg);
  await dlg.getByRole('button', { name: '검사' }).click();
  await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();

  await dlg.getByRole('button', { name: '이어서 하기' }).waitFor();
  const total = await dlg.locator('.imp-file').count();
  assert.equal(await dlg.locator('.s-fail', { hasText: 'Drive 내용이 다름' }).count(), total);
  await dlg.locator('.imp-stages li', { hasText: '바운더리 저장' }).getByText('0/2').waitFor();
  assert.equal(await dlg.getByText('저장했습니다').count(), 0);

  await dlg.locator('.imp-file').first().getByRole('button', { name: '다시 시도' }).click(); // 확인에서 받은 새 주소로
  await dlg.locator('.imp-file').first().locator('.s-done').waitFor();
  assert.equal(await dlg.locator('.s-fail').count(), total - 1);

  await dlg.getByRole('button', { name: '이어서 하기' }).click();
  await dlg.getByText('바운더리 2개를 저장했습니다').waitFor();
  assert.equal(await dlg.locator('.s-done').count(), total);
});

// ---- Task 26: 서버 경유 조각 업로드 · 메시 지역 여러 개 ----
// dev_server는 CHUNK_BYTES=262144(아래 spawn)로 떠 조각이 256 KiB — fixtures는 다 한 조각이라, 600 KB짜리 bnd.prj를
// 더한 임시 바운더리 폴더로 여러 조각 경로를 탄다(prj는 읽지 않고 올리기만 한다).
const CHUNK = 262_144;

// 큰 bnd.prj(3조각)를 더한 임시 바운더리 폴더로 가져오기를 시작한다. starts = 그 파일 조각 요청의 X-Chunk-Start들.
async function startBigImport(page, fail, cityName) {
  const dir = mkdtempSync(join(tmpdir(), 'ksa-chunk-'));
  const bndDir = join(dir, 'bnd_big');
  mkdirSync(bndDir);
  for (const n of ['bnd.shp', 'bnd.shx', 'bnd.dbf', 'bnd.cpg']) copyFileSync(`${FIX}/${n}`, join(bndDir, n));
  const prjSize = CHUNK * 2 + 1234;
  // 56차 보정 1: .prj는 EPSG:4326이어야 가져온다 — 진짜 WKT 뒤를 빈칸으로 채워 큰 파일로
  const WKT = 'GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]],PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]]';
  writeFileSync(join(bndDir, 'bnd.prj'), Buffer.concat([Buffer.from(WKT), Buffer.alloc(prjSize - WKT.length, ' ')]));
  const dlg = await openImport(page, '+ 도시', `${BASE}?fail=${fail}`);
  const starts = [];
  page.on('request', (r) => {
    const h = r.headers();
    if (h['x-action'] === 'asset_chunk' && h['x-total-size'] === String(prjSize)) starts.push(Number(h['x-chunk-start']));
  });
  await dlg.getByLabel('도시 이름', { exact: true }).fill(cityName);
  await dlg.locator('#imp-bnd').setInputFiles(bndDir);
  await dlg.locator('#imp-txt').setInputFiles(FIX);
  await dlg.locator('#imp-link').setInputFiles(FIX);
  await dlg.locator('#imp-id-field').selectOption('SRC_FILE');
  await dlg.getByRole('button', { name: '검사' }).click();
  await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
  return { dlg, starts, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

scenario('import_chunk_transient_failure_retried_automatically', async (page) => {
  // 큰 파일의 둘째 조각은 Drive가 받았는데 응답만 사라진다(500) → 손대지 않아도 자동 재시도가 상태 질의로 받은 데부터
  const { dlg, starts, cleanup } = await startBigImport(page, 'chunk_lost_once', '조각시');
  try {
    await dlg.getByText('바운더리 2개를 저장했습니다').waitFor();
    assert.equal(await dlg.getByRole('button', { name: '이어서 하기' }).count(), 0);
    assert.equal(await dlg.locator('.s-done').count(), await dlg.locator('.imp-file').count());
    // 0 → 262144(응답 사라짐) → (대기) 상태 질의 → Drive가 받은 524288부터 마지막 조각. 처음(0)부터 다시 보내지 않는다.
    assert.deepEqual(starts, [0, CHUNK, -1, CHUNK * 2]);
  } finally {
    cleanup();
  }
});

scenario('import_chunked_upload_resumes_from_offset', async (page) => {
  // 둘째 조각이 3번 연속 500 → 자동 재시도(2번)도 다 쓰고 '실패' → [이어서 하기]는 같은 주소로 받은 데부터
  const { dlg, starts, cleanup } = await startBigImport(page, 'chunk_fail_hard', '조각시2');
  try {
    await dlg.getByRole('button', { name: '이어서 하기' }).waitFor();
    const prj = dlg.locator('.imp-file', { hasText: 'bnd.prj' });
    await prj.locator('.s-fail').waitFor();
    assert.equal(await dlg.locator('.s-fail').count(), 1); // 작은 파일들은 한 조각에 끝
    await dlg.locator('.imp-stages li', { hasText: '바운더리 저장' }).getByText('0/2').waitFor();
    assert.deepEqual(starts, [0, CHUNK, -1, CHUNK, -1, CHUNK]);
    // 잰 속도로 남은 시간(256 KiB 이상 조각을 하나 보냈으니 속도가 있다)
    await dlg.locator('.imp-stages li', { hasText: '파일 올리기' }).getByText('분 남음', { exact: false }).waitFor();

    await dlg.getByRole('button', { name: '이어서 하기' }).click();
    await dlg.getByText('바운더리 2개를 저장했습니다').waitFor();
    assert.equal(await dlg.locator('.s-done').count(), await dlg.locator('.imp-file').count());
    assert.deepEqual(starts, [0, CHUNK, -1, CHUNK, -1, CHUNK, -1, CHUNK, CHUNK * 2]);
  } finally {
    cleanup();
  }
});

scenario('import_mesh_multi_locals_and_new_name', async (page) => {
  const dlg = await openImport(page, '+ 도시');
  const cityName = `지역시${Date.now() % 100000}`;
  await dlg.getByLabel('도시 이름', { exact: true }).fill(cityName);
  await pickFixtures(dlg);
  await dlg.locator('#imp-mesh').setInputFiles(FIX_FILES('mesh.shp', 'mesh.shx', 'mesh.dbf', 'mesh.cpg'));
  // 8차: 기본 '없음'에서 '메시 칸으로 만들기'로 바꿔야 아래 noId 메인 칸 문구(이 mesh.dbf는 id·mesh 열이 없음)를 그대로 본다.
  await dlg.getByLabel('3x3 메시 칸으로 만들기').check();
  const box = dlg.locator('#imp-local');
  await box.getByLabel('Jeddah').check();
  await box.getByLabel('Riyadh').check();
  const newName = dlg.getByLabel('새 지역 이름');
  await newName.fill(' jeddah ');
  await dlg.getByRole('button', { name: '+ 지역 추가' }).click();
  await dlg.getByText('이미 있는 지역입니다').waitFor();
  await newName.fill('Makkah');
  await dlg.getByRole('button', { name: '+ 지역 추가' }).click();
  assert.equal(await box.getByLabel('Makkah (새 지역)').isChecked(), true);

  // R27 §3: 이 mesh.dbf엔 id·mesh 열이 없어 메인 칸을 못 만든다 — 메인 칸이 실제로 없으니 골목 등급은 조사
  // 등급 4~9 그대로(47차). 새 지역만: 메시 칸 0개 → 바운더리 기준(바운더리
  // A·B 안 링크 1+4+5+6+7 = 57+300+45+79+1500 = 1981 m — 0·8은 RK3, 9는 길이 대부분이 밖, 51차 LINK_K 안 봄).
  await box.getByLabel('Jeddah').uncheck();
  await box.getByLabel('Riyadh').uncheck();
  await dlg.getByRole('button', { name: '검사' }).click();
  await dlg.getByText('전체 구역: 새 지역(Makkah) — 바운더리 기준 1.98 km', { exact: false }).waitFor();
  await dlg.getByRole('button', { name: '다시 고르기' }).click();

  // 메시 둘 + 새 지역: Jeddah ∪ Riyadh 칸 ∪ 바운더리 — 겹친 링크는 한 번, 메인 칸이 없으니 여기도 4~9 그대로(+ 링크 2 = 2856 m, 51차 LINK_K 4·5인 5·6도 → 2980 m)
  await box.getByLabel('Jeddah').check();
  await box.getByLabel('Riyadh').check();
  await dlg.getByRole('button', { name: '검사' }).click();
  await dlg.getByText('전체 구역 2.98 km (Jeddah + Riyadh + 새 지역 Makkah 바운더리)', { exact: false }).waitFor();
  await dlg.getByText('새 지역(Makkah)은 메시 칸이 없어 메인도로 칸이 없습니다').waitFor();
  const sent = page.waitForRequest((r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'city_set_total');
  await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
  const body = (await sent).postDataJSON();
  assert.deepEqual([body.total_m, body.src, body.locals], [2980, '메시', ['Jeddah', 'Riyadh', 'Makkah']]);
  await dlg.getByText('바운더리 2개를 저장했습니다').waitFor();
  await dlg.getByRole('button', { name: '닫기' }).last().click();
  await page.locator('.tab.on', { hasText: cityName }).waitFor();

  await page.locator('.page-head').getByRole('button', { name: '도시 설정' }).click();
  const settings = page.locator('dialog.dlg');
  await settings.getByText('전체 구역 지역: Jeddah, Riyadh, Makkah').waitFor();
  await settings.getByText('2.98 km · 출처 메시').waitFor();
});

// 메인도로 3단계: 메시를 고르면 ROAD_K 체크박스(기본 1·2·3) → 골목길·메인도로 칸 따로 세고, 등급 저장 → 둘 다 upsert.
// 링크 = mainlink(메인 칸 연장이 0이 아니게), txt는 안 고름(바운더리 연장은 SHP SUM_LEN). expected.json main.
scenario('import_main_road_default_counts', async (page) => {
  const dlg = await openImport(page, '+ 도시');
  const cityName = `메인시${Date.now() % 100000}`;
  await dlg.getByLabel('도시 이름', { exact: true }).fill(cityName);
  await dlg.locator('#imp-bnd').setInputFiles(FIX);
  await dlg.locator('#imp-bnd-pick').selectOption({ label: 'fixtures/bnd.shp' });
  await dlg.locator('#imp-link').setInputFiles(FIX);
  await dlg.locator('#imp-link-pick').selectOption({ label: 'fixtures/mainlink.shp' });
  await dlg.locator('#imp-id-field').selectOption('SRC_FILE');
  assert.equal(await dlg.locator('#imp-roadk').isVisible(), false); // 메시 전엔 안 보임
  await dlg.locator('#imp-mesh').setInputFiles(FIX_FILES('mainmesh.shp', 'mainmesh.shx', 'mainmesh.dbf', 'mainmesh.cpg'));
  await dlg.locator('#imp-local').getByLabel('Jeddah').check();
  assert.equal(await dlg.locator('#imp-main-mode-none').isChecked(), true); // 8차: 기본은 '없음' — 메시만 고르면 ROAD_K도 안 보임
  assert.equal(await dlg.locator('#imp-roadk').isVisible(), false);
  await dlg.getByLabel('3x3 메시 칸으로 만들기').check(); // 메인도로 바운더리 = 메시 칸
  const checked = await dlg.locator('#imp-roadk input').evaluateAll((els) => els.filter((e) => e.checked).map((e) => e.value));
  assert.deepEqual(checked, ['1', '2', '3']);

  await dlg.getByRole('button', { name: '검사' }).click();
  await dlg.getByText('골목길 2개 ·', { exact: false }).waitFor();
  await dlg.getByText('메인도로 칸 2개 · 0.39 km').waitFor(); // 150 + 244 m(51차: LINK_K 4 링크도)
  // R27 §2 → 45차: 1 km 미만도 km 소수 2자리(distLabel) — 링크 3(31 m).
  await dlg.getByText('칸 경계에 걸친 메인도로 0.03 km(어느 칸에도 안 셈)').waitFor();
  const sentK = page.waitForRequest((r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'city_set_main_road_k');
  const sentRows = page.waitForRequest((r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'boundaries_upsert');
  await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
  assert.deepEqual((await sentK).postDataJSON().road_k, [1, 2, 3]);
  const rows = (await sentRows).postDataJSON().rows;
  assert.deepEqual(rows.filter((r) => r.kind === 'main').map((r) => [r.bid, r.length_m]), [['M-9978-7170-14', 150], ['M-9979-7170-14', 244]]);
  await dlg.getByText('바운더리 4개를 저장했습니다').waitFor();
  await dlg.getByRole('button', { name: '닫기' }).last().click();
  await page.locator('.tab.on', { hasText: cityName }).waitFor();
  await page.locator('.list-main tbody tr', { hasText: 'M-9979-7170-14' }).waitFor();
  assert.equal(await page.locator('.list tbody tr').count(), 2);

  // 다시 가져오기: 저장된 등급이 기본값. 기존 메인 바운더리가 메시 칸 모양이라 "메인도로 바운더리"는 이미 'mesh'로
  // 미리 골라져 있다(8차 — 조용히 '없음'으로 바뀌어 지워지는 일이 없게) — 메시를 다시 고르면 사라지는 메인 칸은 종류별 목록.
  await page.locator('.page-head').getByRole('button', { name: '바운더리 다시 가져오기' }).click();
  const re = page.locator('dialog.dlg');
  assert.equal(await re.locator('#imp-main-mode-mesh').isChecked(), true);
  await re.locator('#imp-way-all').check(); // 24차: 사라지는 메인 칸 목록은 전체 다시 맞추기에서만
  await re.locator('#imp-bnd').setInputFiles(FIX);
  await re.locator('#imp-bnd-pick').selectOption({ label: 'fixtures/bnd.shp' });
  await re.locator('#imp-link').setInputFiles(FIX);
  await re.locator('#imp-link-pick').selectOption({ label: 'fixtures/mainlink.shp' });
  await re.locator('#imp-id-field').selectOption('SRC_FILE');
  await re.locator('#imp-mesh').setInputFiles(FIX_FILES('mainmesh.shp', 'mainmesh.shx', 'mainmesh.dbf', 'mainmesh.cpg'));
  await re.locator('#imp-local').getByLabel('Other').check(); // Jeddah 끄고 Other만 → Jeddah 칸 2개가 사라짐
  await re.locator('#imp-local').getByLabel('Jeddah').uncheck();
  await re.getByRole('button', { name: '검사' }).click();
  await re.getByText('메인도로 칸 1개 ·', { exact: false }).waitFor();
  await re.getByText('사라지는 메인도로 칸 2개').waitFor();
  assert.equal(await re.getByText('사라지는 바운더리').count(), 0); // 골목은 그대로
  await re.getByRole('button', { name: '닫기' }).click(); // 확정 안 함 — 아래서 M- 2개가 그대로인지 다시 본다

  // 8차: 다시 가져오기에서 "메인도로 바운더리"를 '없음'으로 바꾸면(미리 골라진 'mesh' 대신) 저장해도 이미 있는
  // M- 칸을 지우지 않는다 — "사라지는 메인도로 칸" 체크를 따로 하지 않는 한.
  await page.locator('.page-head').getByRole('button', { name: '바운더리 다시 가져오기' }).click();
  const re2 = page.locator('dialog.dlg');
  await re2.locator('#imp-way-all').check();
  await re2.locator('#imp-bnd').setInputFiles(FIX);
  await re2.locator('#imp-bnd-pick').selectOption({ label: 'fixtures/bnd.shp' });
  await re2.locator('#imp-link').setInputFiles(FIX);
  await re2.locator('#imp-link-pick').selectOption({ label: 'fixtures/mainlink.shp' });
  await re2.locator('#imp-id-field').selectOption('SRC_FILE');
  await re2.getByLabel('없음').check();
  const sentRows2 = page.waitForRequest((r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'boundaries_upsert');
  await re2.getByRole('button', { name: '검사' }).click();
  await re2.getByText('골목길 2개 ·', { exact: false }).waitFor();
  assert.equal(await re2.getByText('메인도로 칸', { exact: false }).count(), 0); // 메인 요약이 안 뜸
  assert.equal(await re2.getByText('사라지는 메인도로', { exact: false }).count(), 0); // 지우기 목록에도 안 올라옴
  await re2.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
  assert.deepEqual((await sentRows2).postDataJSON().rows.filter((r) => r.kind === 'main'), []); // 이번 저장분엔 메인 행 없음
  await re2.getByText('바운더리 2개를 저장했습니다').waitFor();
  await re2.getByRole('button', { name: '닫기' }).last().click();
  await page.locator('.list-main tbody tr').first().waitFor();
  assert.equal(await page.locator('.list-main tbody tr').count(), 2); // 지워지지 않고 그대로 2개
});

// 8차: 사용자 리포트("메인도로 바운더리 안 넣었는데 지도에 왜 뜨지?") — 3x3 메시(지역)를 고르기만 해도 그 칸들이
// 자동으로 메인도로 바운더리(M-…)가 되던 버그. "메인도로 바운더리" 기본값 '없음'이면 메시는 전체 구역 합계에만
// 쓰이고 메인 칸은 전혀 안 생긴다 — boundaries_upsert에 메인 행 없음, 지도·메인도로 표에 M- 없음.
scenario('import_mesh_main_mode_none_creates_no_main_units', async (page) => {
  const dlg = await openImport(page, '+ 도시');
  const cityName = `제다시${Date.now() % 100000}`;
  await dlg.getByLabel('도시 이름', { exact: true }).fill(cityName);
  await dlg.locator('#imp-bnd').setInputFiles(FIX);
  await dlg.locator('#imp-bnd-pick').selectOption({ label: 'fixtures/bnd.shp' });
  await dlg.locator('#imp-link').setInputFiles(FIX);
  await dlg.locator('#imp-link-pick').selectOption({ label: 'fixtures/mainlink.shp' });
  await dlg.locator('#imp-id-field').selectOption('SRC_FILE');
  await dlg.locator('#imp-mesh').setInputFiles(FIX_FILES('mainmesh.shp', 'mainmesh.shx', 'mainmesh.dbf', 'mainmesh.cpg'));
  await dlg.locator('#imp-local').getByLabel('Jeddah').check();
  assert.equal(await dlg.locator('#imp-main-mode-none').isChecked(), true); // 새 도시 기본값
  assert.equal(await dlg.locator('#imp-roadk').isVisible(), false); // '없음'이면 메인 등급을 고를 이유가 없다

  const sentRows = page.waitForRequest((r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'boundaries_upsert');
  await dlg.getByRole('button', { name: '검사' }).click();
  await dlg.getByText('골목길 2개 ·', { exact: false }).waitFor();
  assert.equal(await dlg.getByText('메인도로 칸', { exact: false }).count(), 0); // 메인 칸 요약 자체가 없다
  await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
  assert.deepEqual((await sentRows).postDataJSON().rows.filter((r) => r.kind === 'main'), []); // M- 행 없음
  await dlg.getByText('바운더리 2개를 저장했습니다').waitFor();
  await dlg.getByRole('button', { name: '닫기' }).last().click();
  await page.locator('.tab.on', { hasText: cityName }).waitFor();

  await page.locator('.list-main-empty').waitFor(); // 메인도로 표가 빈 상태(8차 전엔 여기 M- 2칸이 떴다)
  await page.locator('.map-canvas .bnd-label', { hasText: 'ZD_001' }).waitFor({ timeout: MAP_WAIT }); // 지도가 이 도시로 다 그려질 때까지
  assert.equal(await page.locator('.map-canvas .bnd-label', { hasText: /^M-/ }).count(), 0);

  // 다시 가져오기: 메인 바운더리가 없던 도시라 기본 선택도 그대로 '없음' — 지울 메인 칸도 없다.
  await page.locator('.page-head').getByRole('button', { name: '바운더리 다시 가져오기' }).click();
  const re = page.locator('dialog.dlg');
  assert.equal(await re.locator('#imp-main-mode-none').isChecked(), true);
  await re.locator('#imp-bnd').setInputFiles(FIX);
  await re.locator('#imp-bnd-pick').selectOption({ label: 'fixtures/bnd.shp' });
  await re.locator('#imp-link').setInputFiles(FIX);
  await re.locator('#imp-link-pick').selectOption({ label: 'fixtures/mainlink.shp' });
  await re.locator('#imp-id-field').selectOption('SRC_FILE');
  await re.getByRole('button', { name: '검사' }).click();
  assert.equal(await re.getByText('사라지는 메인도로', { exact: false }).count(), 0);
  await re.getByRole('button', { name: '닫기' }).click();
});

// 5차 B: 메인도로 바운더리 SHP를 따로 넣으면 메인 단위 = 그 폴리곤(bid 'M-' + ID), 연장 = 메인 등급 링크만, 파일은 바운더리/{도시}/메인도로/로.
// 여기선 bnd.shp를 메인으로도 쓴다: 링크 link.shp, 메인 등급 1·2·3 → M-ZD_001 136 m(링크 0·3), M-ZD_002 8001 m(링크 8),
// 이 시나리오는 txt를 안 고른다 → 골목 = 도형 4~9·2/3·중복 없이(51차) ZD_001 481(1·4·5·6) + ZD_002 1500(7) = 1981 m = 1.98 km.
scenario('import_main_boundary_shp', async (page) => {
  const dlg = await openImport(page, '+ 도시');
  const cityName = `메인SHP시${Date.now() % 100000}`;
  await dlg.getByLabel('도시 이름', { exact: true }).fill(cityName);
  await dlg.locator('#imp-bnd').setInputFiles(FIX);
  await dlg.locator('#imp-bnd-pick').selectOption({ label: 'fixtures/bnd.shp' });
  await dlg.locator('#imp-link').setInputFiles(FIX);
  await dlg.locator('#imp-id-field').selectOption('SRC_FILE');
  assert.equal(await dlg.locator('#imp-roadk').isVisible(), false);
  assert.equal(await dlg.locator('#imp-main').isVisible(), false); // 8차: '메인도로 바운더리' 기본 '없음'이면 SHP 입력칸이 숨어 있다
  await dlg.getByLabel('메인도로 바운더리 SHP 넣기').check();
  await dlg.locator('#imp-main').setInputFiles(FIX);
  await dlg.locator('#imp-main-pick').selectOption({ label: 'fixtures/bnd.shp' });
  await dlg.locator('#imp-roadk').waitFor(); // 메인도로 바운더리를 고르면 등급 체크박스가 보인다(메시 없이도)
  assert.equal(await dlg.locator('#imp-main-id-field').inputValue(), 'SRC_FILE');
  await noAttr(dlg); // 56차: SUM_LEN을 전체로 짐작 — 이 시나리오는 도형 연장을 본다
  await noAttr(dlg, 'imp-main-attr');
  assert.equal(await dlg.locator('#imp-main-attr-rk4').count(), 0); // 메인도로는 전체 연장만

  await dlg.getByRole('button', { name: '검사' }).click();
  await dlg.getByText('메인도로 바운더리 2개 · 8.14 km').waitFor();
  await dlg.getByText('골목길 2개 · 1.98 km').waitFor();
  const sentFiles = page.waitForRequest((r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'asset_sessions');
  const sentRows = page.waitForRequest((r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'boundaries_upsert');
  await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
  const kinds = (await sentFiles).postDataJSON().files.filter((f) => f.kind === 'boundary_main').map((f) => f.name).sort();
  assert.deepEqual(kinds, ['bnd.cpg', 'bnd.dbf', 'bnd.shp', 'bnd.shx']);
  const rows = (await sentRows).postDataJSON().rows;
  assert.deepEqual(rows.filter((r) => r.kind === 'main').map((r) => [r.bid, r.length_m]), [['M-ZD_001', 136], ['M-ZD_002', 8001]]);
  await dlg.getByText('바운더리 4개를 저장했습니다').waitFor();
  await dlg.getByRole('button', { name: '닫기' }).last().click();
  await page.locator('.tab.on', { hasText: cityName }).waitFor();
  await page.locator('.list-main tbody tr', { hasText: 'M-ZD_002' }).waitFor();
  assert.equal(await page.locator('.list-main-empty').count(), 0);
  await waitLinks(page, 'all', 10); // 가져오기 때 올린 링크를 그 도시를 열자마자 띄운다
});

// ---- Task 19 ----
// 로그인부터 하는 첫 열기는 openImport(위 Task 18)를 그대로 쓴다. 같은 시나리오에서 다시 열 때는(토큰이
// 이미 있어 로그인 화면이 없다) reopenSheetDialog로 버튼만 누른다.
function reopenSheetDialog(page) {
  return page.locator('.page-head').getByRole('button', { name: '시트 기록 가져오기' }).click()
    .then(() => page.locator('dialog.dlg'));
}

function csvFile(name, text) {
  return { name, mimeType: 'text/csv', buffer: Buffer.from(text, 'utf-8') };
}

const SHEET_HEADER = 'SRC_FILE,조사자,연장(km),조사관리,조사시작일,조사완료일,비고';

scenario('sheet_import_preview_errors', async (page) => {
  const dlg = await openImport(page, '시트 기록 가져오기');
  const bad = `${SHEET_HEADER}\nZD_001,,,알수없음,,,\n`;
  await dlg.locator('#sheet-imp-bnd').setInputFiles(csvFile('bnd.csv', bad));
  await dlg.getByRole('button', { name: '미리보기' }).click();

  await dlg.getByText('적용할 행 0개').waitFor();
  await dlg.getByText('바운더리 표 오류 1개').waitFor();
  await dlg.getByText('2번째 줄: 조사관리 값 이상: 알수없음').waitFor();
  await dlg.getByText('적용할 행이 없습니다').waitFor();
  assert.equal(await dlg.getByRole('button', { name: '가져오기' }).isDisabled(), true);

  await dlg.getByRole('button', { name: '닫기' }).first().click();
  await dlg.waitFor({ state: 'detached' });
});

scenario('sheet_import_applies_manual', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId); // ZD_001=김봉근·진행중, ZD_002=배준호·진행예정

  const good = `${SHEET_HEADER}\nZD_001,이광수,,완료,2026-10-01,2026-10-05,시트메모\n`;
  const dlg = await openImport(page, '시트 기록 가져오기');
  await dlg.locator('#sheet-imp-bnd').setInputFiles(csvFile('bnd.csv', good));
  await dlg.getByRole('button', { name: '미리보기' }).click();
  await dlg.getByText('적용할 행 1개').waitFor();
  assert.equal(await dlg.getByText('이미 가져온 적이 있습니다').count(), 0); // 이 도시는 아직 가져온 적 없음
  await shots(page, '19-sheet-preview');
  await page.setViewportSize({ width: 1280, height: 800 }); // shots는 390px로 끝난다 — 뒤에 긴 이름 버튼을 더 쓰니 되돌린다

  await dlg.getByRole('button', { name: '가져오기' }).click();
  await dlg.getByText('바운더리 1개, 일일 0개를 반영했습니다').waitFor();
  await dlg.getByRole('button', { name: '닫기' }).last().click(); // 머리글 닫기 + 결과화면 닫기 둘 다 있음
  await dlg.waitFor({ state: 'detached' });

  const row = page.locator('.list tbody tr', { hasText: 'ZD_001' });
  await row.locator('.status-pill.by-hand[title="사람이 고른 상태"]', { hasText: '완료' }).waitFor(); // 38차: '· 수동' 글자 대신 툴팁
  assert.equal(await page.locator('#assignee-ZD_001').inputValue(), '이광수');
  assert.equal(await page.locator('#date-ZD_001-start').inputValue(), '2026-10-01');
  assert.equal(await page.locator('#date-ZD_001-end').inputValue(), '2026-10-05');
  await row.locator('input.row-date[title="손으로 고친 날짜"]').first().waitFor(); // 38차: '수정됨' 글자 대신 툴팁 + ↺
  await row.getByRole('button', { name: 'ZD_001 시작일 자동 날짜로 되돌리기' }).waitFor();
  assert.equal(await row.locator('td.note').textContent(), '시트메모');

  // R9: 같은 도시에서 다시 열면 재가져오기 경고가 보인다.
  const dlg2 = await reopenSheetDialog(page);
  await dlg2.locator('#sheet-imp-bnd').setInputFiles(csvFile('bnd2.csv', good));
  await dlg2.getByRole('button', { name: '미리보기' }).click();
  await dlg2.getByText('이미 가져온 적이 있습니다. 다시 가져오면 시트 값으로 덮어씁니다').waitFor();
  await dlg2.getByRole('button', { name: '닫기' }).first().click();
});

scenario('sheet_total_sets_city_total', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);

  const withKm = `${SHEET_HEADER}\nZD_001,,1.5,진행예정,,,\nZD_002,,2.5,진행예정,,,\n`;
  const dlg = await openImport(page, '시트 기록 가져오기');
  await dlg.locator('#sheet-imp-bnd').setInputFiles(csvFile('bnd.csv', withKm));
  await dlg.getByRole('button', { name: '미리보기' }).click();
  await dlg.getByText('적용할 행 2개').waitFor();

  const check = dlg.locator('#sheet-total-check');
  await check.check();
  await dlg.getByRole('button', { name: '가져오기' }).click();
  await dlg.getByText('총 연장 4.00km 저장').waitFor(); // (1.5+2.5)km × 1000
  await dlg.getByRole('button', { name: '닫기' }).last().click();
  await dlg.waitFor({ state: 'detached' });

  // R27 §5: 시트가 출처면 total_m은 이미 전체 지역 수치 — 총 연장 카드에 메인 칸(시드 150+200 m)을 또
  // 더하면 중복이라 더하지 않는다(리뷰 전엔 4.35 → 4.4로 더했었다). 골목길 줄은 그대로 시트 값(4.0 km).
  await kpiCard(page, '총 연장').locator('.val', { hasText: '4.00km' }).waitFor(); // 61차: 옛 '골목길 … / 4.00 km' 글 줄은 없어져 큰 숫자만
});

// 5차 C: 실제 시트의 USMAN 같은 영문 표기는 지금 활성 조사자(한글 이름)와 글자가 달라 그대로는 안
// 매칭된다 — 미리보기의 "이름 매칭" 선택이 NAME_ALIASES로 미리 골라져 있고, [가져오기]를 누르면 그 매칭된
// 이름으로 저장되는지(원래 글자 USMAN이 아니라) 확인한다.
scenario('sheet_import_name_mapping_applies_alias', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId); // ZD_001=김봉근·진행중, ZD_002=배준호·진행예정
  await apiCall(page.request, 'user_save', { name: '우스만', admin: false, is_surveyor: true, active: true, pin: '2468' }, token);

  const sheet = `${SHEET_HEADER}\nZD_001,USMAN,,완료,2026-10-10,2026-10-12,시트메모\n`;
  const dlg = await openImport(page, '시트 기록 가져오기');
  await dlg.locator('#sheet-imp-bnd').setInputFiles(csvFile('bnd.csv', sheet));
  await dlg.getByRole('button', { name: '미리보기' }).click();
  await dlg.getByText('이름 매칭 1개').waitFor();
  assert.equal(await dlg.locator('#sheet-imp-name-0').inputValue(), '우스만'); // USMAN→우스만(NAME_ALIASES), 그 사용자가 있어 미리 선택됨

  await dlg.getByRole('button', { name: '가져오기' }).click();
  await dlg.getByText('바운더리 1개, 일일 0개를 반영했습니다').waitFor();
  await dlg.getByRole('button', { name: '닫기' }).last().click();
  await dlg.waitFor({ state: 'detached' });

  assert.equal(await page.locator('#assignee-ZD_001').inputValue(), '우스만'); // 매칭된 이름으로 저장됨(USMAN 그대로가 아님)

  // 격리 규칙: 이 시나리오가 만든 활성 조사자를 남겨 두면 뒤의 모든 시나리오의 dash.surveyors가 하나 늘어
  // 자동 배분 등 "모든 활성 조사자를 기본 포함" 로직에 번진다 — 조사자 아님으로 되돌려 흔적을 지운다.
  await apiCall(page.request, 'user_save', { name: '우스만', admin: false, is_surveyor: false, active: true, pin: '2468' }, token);
});

// ---- 6차 D: 시트에서 도시 만들기 ----
// dev_server의 가짜 시트 탭 '시트완료시 현황'(SC_000~002 완료, 연장 1.5+2+3 km, 일일 4칸, 날짜 칸 글자 1개, 모르는 이름 LEE).
// 만들기 → 그 도시 탭: 리스트 완료·총 연장 KPI·지도 대신 안내. 다시 맞추기: 시트에 없는 바운더리를 체크해야만 지운다.
scenario('sheet_city_create_and_rerun', async (page) => {
  const dlg = await openImport(page, '시트에서 도시 만들기');
  await dlg.getByLabel('도시 이름', { exact: true }).fill('시트완료시');
  await dlg.locator('#sheet-city-tab option', { hasText: '시트완료시 현황' }).waitFor({ state: 'attached' });
  await dlg.locator('#sheet-city-tab').selectOption('시트완료시 현황');
  await dlg.getByRole('button', { name: '미리보기' }).click();
  assert.equal(await dlg.locator('#sheet-city-counts').textContent(), '바운더리 3개 · 일일 기록 4개 · 오류 0개 · 경고 1개 · 날짜 범위 2026-09-16 ~ 2026-09-18');
  await dlg.getByText('이름 매칭 1개').waitFor(); // LEE
  await dlg.getByText('앱에 없는 이름 1명').waitFor();
  await dlg.getByText('계정은 만들지 않고 시트 이름 그대로 현황에 넣습니다', { exact: false }).waitFor(); // 23차: 체크 상자 없이 늘
  await dlg.getByText('총 연장 6.50km (시트 합계로 저장)').waitFor();
  await dlg.getByRole('button', { name: '만들기' }).click();
  await dlg.getByText('시트완료시: 바운더리 3개, 일일 4개를 반영했습니다').waitFor();
  await dlg.getByText('시트 이름 그대로 넣은 조사자 1명(계정 없음)').waitFor();
  assert.equal(await dlg.getByText('모르는 조사자 이름').count(), 0); // LEE는 넣었으니 모르는 이름이 아님
  await dlg.getByRole('button', { name: '닫기' }).last().click();
  await dlg.waitFor({ state: 'detached' });

  await page.locator('.tab.on', { hasText: '시트완료시' }).waitFor();
  for (const bid of ['SC_000', 'SC_001', 'SC_002']) await page.locator('.list tbody tr', { hasText: bid }).filter({ hasText: '완료' }).first().waitFor();
  await kpiCard(page, '총 연장').locator('.val', { hasText: '6.50km' }).waitFor();
  await page.locator('.map-card', { hasText: '지도 없음(시트에서 가져온 도시)' }).waitFor();
  // 23차: 관리자 리스트의 조사자 칸·필터에 시트 이름 LEE가 그대로(활성 명단에 없어도 '미배정'으로 안 보인다)
  // 리뷰 M4: 시트 도시의 명단 밖 이름은 선택 상자가 아니라 글자(실수로 덮어쓰지 않게)
  assert.equal(await page.locator('#assignee-SC_002').count(), 0);
  await page.locator('.list tbody tr', { hasText: 'SC_002' }).getByText('LEE', { exact: true }).waitFor();
  assert.ok((await page.locator('.list #list-assignee-filter option').allTextContents()).includes('LEE'));
  assert.equal(await page.locator('#assignee-SC_000 option', { hasText: 'LEE' }).count(), 0); // 다른 바운더리엔 고를 수 없다
  // 계정 아님: [사용자 관리]·로그인 이름 목록에 없다
  await sideClick(page, '사용자 관리');
  const users = page.locator('dialog.dlg');
  await users.locator('tbody tr', { hasText: '배준호' }).waitFor();
  assert.equal((await users.locator('tbody tr td:first-child').allTextContents()).some((t) => t.startsWith('LEE')), false, '[사용자 관리]에 LEE 없음');
  // 리뷰 M3: [여러 명 추가]로 이름표 이름을 넣으면 이름 규칙 오류가 아니라 이름표라고 알려 준다(계정은 안 생긴다)
  await users.getByLabel('명단 (한 줄에 한 명, 또는 쉼표로)').fill('LEE');
  await users.getByLabel('공통 PIN, 숫자 1~6자리').fill('0');
  await users.getByRole('button', { name: '모두 등록' }).click();
  await users.getByText('LEE(시트 이름표로 쓰이는 이름입니다)', { exact: false }).waitFor({ timeout: 15_000 });
  await users.getByRole('button', { name: '닫기' }).click();
  await users.waitFor({ state: 'detached' });
  const fresh = await page.context().browser().newContext();
  const login = await fresh.newPage();
  await login.goto(BASE);
  await login.locator('#login-name option', { hasText: '배준호' }).waitFor({ state: 'attached' });
  assert.equal((await login.locator('#login-name option').allTextContents()).includes('LEE'), false, '로그인 목록에 LEE 없음');
  await fresh.close();
  assert.equal(await page.locator('.page-head').getByRole('button', { name: '바운더리 다시 가져오기' }).count(), 0);
  await page.locator('.page-head').getByRole('button', { name: '바운더리·링크 넣기' }).waitFor(); // 7차

  // 다시 맞추기: 시트에 없는 SC_999를 하나 심고 → 체크 안 하면 남고, 체크하면 지운다.
  const token = await adminLogin(page.request);
  const cities = (await apiCall(page.request, 'dashboard', {}, token)).cities;
  const city = cities.find((c) => c.name === '시트완료시');
  assert.ok((await apiCall(page.request, 'sheet_only_cities', {}, token)).includes(city.id));
  // 11차 B: 가져온 탭이 이 도시의 [시트 업로드] 탭으로 기록된다
  assert.deepEqual(await apiCall(page.request, 'city_sheet_tab', { city_id: city.id }, token), { sheet_tab: '시트완료시 현황', sheet_only: true });
  const dash0 = await apiCall(page.request, 'dashboard', { city_id: city.id }, token);
  assert.equal(dash0.boundaries.find((b) => b.bid === 'SC_002').assignee, 'LEE'); // 앱에 없던 이름 그대로
  assert.ok(dash0.daily.some((d) => d.name === '김봉근') && !dash0.surveyors.includes('LEE')); // 이름표 — 조사자 명단엔 없음
  await apiCall(page.request, 'sheet_city_boundaries', { city_id: city.id, rows: [{ bid: 'SC_999', length_m: 1 }] }, token);
  const rerun = async (del) => {
    await page.reload();
    await sideClick(page, '시트에서 도시 만들기');
    const d = page.locator('dialog.dlg');
    await d.locator('#sheet-city-target').selectOption(String(city.id));
    await d.locator('#sheet-city-tab option', { hasText: '시트완료시 현황' }).waitFor({ state: 'attached' });
    await d.locator('#sheet-city-tab').selectOption('시트완료시 현황');
    await d.getByRole('button', { name: '미리보기' }).click();
    await d.getByText('시트에 없는 바운더리 1개').first().waitFor();
    if (del) await d.locator('#sheet-city-delete').check();
    await d.getByRole('button', { name: '다시 맞추기' }).click();
    await d.getByText('시트완료시: 바운더리 3개').waitFor();
    assert.equal(await d.getByText('모르는 조사자 이름').count(), 0); // 다시 맞추기도 LEE를 그대로 넣는다(계정 단계 없음)
    await d.getByRole('button', { name: '닫기' }).last().click();
    await d.waitFor({ state: 'detached' });
    return (await apiCall(page.request, 'dashboard', { city_id: city.id }, token)).boundaries.map((b) => b.bid);
  };
  assert.deepEqual(await rerun(false), ['SC_000', 'SC_001', 'SC_002', 'SC_999']);
  assert.deepEqual(await rerun(true), ['SC_000', 'SC_001', 'SC_002']);
  // 이 시나리오의 도시는 지운다(뒤 시나리오의 도시 탭 개수 등에 번지지 않게).
  await apiCall(page.request, 'city_delete', { city_id: city.id, confirm_name: '시트완료시', trash_drive: false }, token);
});

// ---- 7차: 시트로 만든 도시에 나중에 바운더리·링크 넣기 ----
// 시트 도시(ZD_001 완료·1.4 km, SC_ONLY 지도 없음)를 API로 만들고 → [바운더리·링크 넣기]로 fixtures SHP(ZD_001·ZD_002) →
// 사라지는 목록 없음(SC_ONLY는 원래 폴리곤 없음), ZD_001 연장은 시트 값·완료 그대로, 지도에 완료 색으로, 지도 밑에 "지도에 없는 바운더리 1개".
scenario('sheet_city_add_boundaries', async (page) => {
  const token = await adminLogin(page.request);
  const cityId = await newCity(page.request, token, '시트지도시');
  await apiCall(page.request, 'sheet_city_boundaries', { city_id: cityId, rows: [{ bid: 'ZD_001', length_m: 1400 }, { bid: 'SC_ONLY', length_m: 700 }] }, token);
  await apiCall(page.request, 'sheet_import', { city_id: cityId, rows: [{ bid: 'ZD_001', assignee: '', status: '완료', start: '2026-09-01', end: '2026-09-02', note: '' }], daily: [] }, token);
  await apiCall(page.request, 'city_set_total', { city_id: cityId, total_m: 2200, src: '시트' }, token); // 시트 총 연장

  const dlg = await openImport(page, '바운더리·링크 넣기', `${BASE}#city=${cityId}`);
  await dlg.locator('#imp-title', { hasText: '시트지도시 바운더리·링크 넣기' }).waitFor();
  assert.equal(await dlg.locator('#imp-keep-sheet').isChecked(), true);
  await pickFixtures(dlg);
  await dlg.getByRole('button', { name: '검사' }).click();
  await dlg.getByText('시트에 있던 바운더리는 연장을 시트 값 그대로 둡니다').waitFor();
  await dlg.getByText('총 연장은 시트 값 유지 (2.20 km)').waitFor();
  await dlg.getByText('시트에 없던 새 바운더리 1개가 추가됩니다(진행예정)').waitFor(); // ZD_002
  assert.equal(await dlg.getByText('사라지는 바운더리').count(), 0); // SC_ONLY는 '사라진' 게 아니다
  await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
  await dlg.getByText('바운더리 2개를 저장했습니다').waitFor();
  await dlg.getByRole('button', { name: '닫기' }).last().click();
  await dlg.waitFor({ state: 'detached' });

  const dash = await apiCall(page.request, 'dashboard', { city_id: cityId }, token);
  const by = Object.fromEntries(dash.boundaries.map((b) => [b.bid, b]));
  assert.deepEqual([by.ZD_001.length_m, by.ZD_001.status, by.ZD_001.polygon.length > 0], [1400, '완료', true]);
  assert.deepEqual([by.SC_ONLY.length_m, by.SC_ONLY.polygon.length], [700, 0]);
  // ZD_002(새) = txt 연장(51차: txt 그대로 7·8 = 9501 m — 리뷰 M6: 시트 값 1400과 달라 시트로 덮이지 않았음이 보인다)
  assert.deepEqual([by.ZD_002.polygon.length > 0, by.ZD_002.length_m, by.ZD_002.link_count], [true, 9501, 2]);
  assert.deepEqual([dash.total_m, dash.total_src], [2200, '시트']); // 총 연장도 시트 값 그대로
  assert.ok((await apiCall(page.request, 'sheet_only_cities', {}, token)).includes(cityId)); // 여전히 계산 제외

  await page.locator('.map-card .map-canvas').waitFor();
  assert.equal(await page.getByText('지도 없음(시트에서 가져온 도시)').count(), 0);
  await page.waitForFunction(() => document.querySelectorAll('.map-canvas .leaflet-overlay-pane path.bnd-alley.bnd-done').length >= 1); // ZD_001 = 완료 색
  await page.locator('.list tbody tr', { hasText: 'ZD_001' }).filter({ hasText: '완료' }).first().waitFor();
  // 102차(사용자 「지도에 없는 바운더리 5개 이 멘트는 뭐야? 빼줘」): 폴리곤 없는 SC_ONLY는 안내 없이 안 그린다
  assert.equal(await page.getByText(/지도에 없는 바운더리/).count(), 0);

  // 체크를 끄고 메시 없이 다시: SHP 연장으로 덮고 총 연장은 풀어 바운더리 합으로(보통 도시처럼). 상태는 그대로.
  await page.locator('.page-head').getByRole('button', { name: '바운더리·링크 넣기' }).click();
  const dlg2 = page.locator('dialog.dlg');
  await dlg2.locator('#imp-keep-sheet').uncheck();
  await pickFixtures(dlg2);
  await dlg2.getByRole('button', { name: '검사' }).click();
  await dlg2.getByText('골목길 2개').waitFor();
  assert.equal(await dlg2.getByText('총 연장은 시트 값 유지').count(), 0);
  assert.equal(await dlg2.getByText('시트에 없던 새 바운더리').count(), 0); // ZD_002는 이미 들어옴
  await dlg2.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
  await dlg2.getByText('바운더리 2개를 저장했습니다').waitFor();
  await dlg2.getByRole('button', { name: '닫기' }).last().click();
  await dlg2.waitFor({ state: 'detached' });
  const dash2 = await apiCall(page.request, 'dashboard', { city_id: cityId }, token);
  const by2 = Object.fromEntries(dash2.boundaries.map((b) => [b.bid, b]));
  assert.ok(by2.ZD_001.length_m !== 1400 && by2.ZD_001.status === '완료', `ZD_001 ${by2.ZD_001.length_m} ${by2.ZD_001.status}`);
  assert.equal(dash2.total_m, null);
  await apiCall(page.request, 'city_delete', { city_id: cityId, confirm_name: '시트지도시', trash_drive: false }, token);
});

// 33차: 시트 도시 [바운더리·링크 넣기]도 항목별 — 한 번 넣은 파일은 "지금 Drive에 있음"으로 보이고 다시 안 골라도 된다.
// (a) 처음엔 다 넣기 (b) txt만 → 그 txt만 바뀜 (c) 바운더리 SHP만, 새 bid 둘 중 하나만 체크 → 그 bid만 추가(폴리곤), 시트 연장·링크 그대로
// (d) 링크가 Drive에 아예 없는 시트 도시 → 연장 매칭 건너뜀, 시트 연장 그대로.
scenario('b33_sheet_city_items', async (page) => {
  const token = await adminLogin(page.request);
  const tag = `${Date.now() % 100000}${Math.floor(Math.random() * 10)}`;
  const [name, name2] = [`시트항목${tag}`, `시트무링크${tag}`];
  const cityId = await newCity(page.request, token, name);
  const city2 = await newCity(page.request, token, name2);
  const root = mkdtempSync(join(tmpdir(), 'b33-'));
  const sq = (x, w = 0.01) => [[39 + x, 21], [39 + x, 21 + w], [39 + x + w, 21 + w], [39 + x + w, 21], [39 + x, 21]];
  writePolygonShp(join(root, 'b33'), 'b33', [
    { id: 'ZD_001', ring: sq(0), sumKm: 0.9 }, // 시트에 있음
    { id: 'S-NEW1', ring: sq(0.02), sumKm: 0.3 },
    { id: 'S-NEW2', ring: sq(0.04), sumKm: 0.2 },
  ]);
  writePolygonShp(join(root, 'case'), 'case', [ // 리뷰 M1: sc_only = 시트 SC_ONLY와 대소문자만 다름
    { id: 'ZD_001', ring: sq(0), sumKm: 0 }, { id: 'S-NEW1', ring: sq(0.02), sumKm: 0.3 }, { id: 'sc_only', ring: sq(0.06), sumKm: 0.1 },
  ]);
  const dash = (id = cityId) => apiCall(page.request, 'dashboard', { city_id: id }, token);
  const byBid = (d) => Object.fromEntries(d.boundaries.map((b) => [b.bid, b]));
  const header = async () => {
    await page.locator('.page-head').getByRole('button', { name: '바운더리·링크 넣기' }).click();
    return page.locator('dialog.dlg');
  };
  const close = async (dlg) => {
    await dlg.getByRole('button', { name: '닫기' }).last().click();
    await dlg.waitFor({ state: 'detached' });
  };
  try {
    for (const id of [cityId, city2]) {
      await apiCall(page.request, 'sheet_city_boundaries', { city_id: id, rows: [{ bid: 'ZD_001', length_m: 1500 }, { bid: 'SC_ONLY', length_m: 700 }] }, token);
      await apiCall(page.request, 'city_set_total', { city_id: id, total_m: 2200, src: '시트' }, token);
    }

    // (a) 처음: 아무것도 Drive에 없음 → 바운더리·txt·링크 다 넣기
    const dlg = await openImport(page, '바운더리·링크 넣기', `${BASE}#city=${cityId}`);
    for (const id of ['imp-bnd', 'imp-txt', 'imp-link', 'imp-ksa']) await waitItem(dlg, id, '지금 Drive에 없음');
    await dlg.getByText('바꿀 항목만 고르세요', { exact: false }).waitFor();
    await dlg.getByRole('button', { name: '검사' }).click();
    await dlg.getByRole('alert').getByText('바꿀 항목을 하나 이상 골라 주세요').waitFor();
    await pickFixtures(dlg);
    await dlg.getByRole('button', { name: '검사' }).click();
    await dlg.locator('#imp-pick-alley').getByText('1개 중 1개 추가').waitFor(); // ZD_002 = 시트에 없던 새 bid
    await dlg.getByText('시트에 없던 새 바운더리 1개가 추가됩니다(진행예정)').waitFor();
    await dlg.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    await dlg.getByText('바운더리 2개를 저장했습니다').waitFor();
    await close(dlg);
    await waitCompact(page.request, token, cityId); // 경량 파일까지 끝난 뒤 — 아래 로그에 섞이지 않게
    const before = await dash();
    const linkBefore = await apiCall(page.request, 'link_files', { city_id: cityId }, token);

    // (b) 다시 열면 넣은 파일이 보인다 → txt만(내용 바뀐 ZD_001.txt) → 그것만 올라가고 바운더리·링크·총 연장 그대로
    const log = apiLog(page);
    const d2 = await header();
    await waitItem(d2, 'imp-bnd', DRIVE_HAS('bnd.shp'));
    await waitItem(d2, 'imp-link', DRIVE_HAS('link.shp'));
    await waitItem(d2, 'imp-txt', /^지금 Drive에 있음 \(txt 2개, \d{4}-\d{2}-\d{2}\) · 그대로 둠$/);
    await waitItem(d2, 'imp-ksa', '지금 Drive에 없음');
    const txtDir = join(root, 'txt');
    mkdirSync(txtDir);
    copyFileSync(`${FIX}/ZD_002.txt`, join(txtDir, 'ZD_001.txt'));
    await d2.locator('#imp-txt').setInputFiles(txtDir);
    assert.equal(await itemState(d2, 'imp-txt'), '새 파일 고름');
    if (process.env.B33_SHOT) {
      await waitFontsReady(page);
      await d2.screenshot({ path: process.env.B33_SHOT, timeout: 30_000 });
    }
    await d2.getByRole('button', { name: '검사' }).click();
    await d2.getByText('골목길 바운더리는 그대로 둡니다').waitFor();
    assert.equal(await d2.getByText('총 연장은 시트 값 유지').count(), 0);
    await d2.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    await d2.getByText('고른 항목만 바꿨습니다(파일 1개 올림 · 바운더리는 그대로)').waitFor();
    assert.equal(await fileState(d2, 'ZD_001.txt'), '완료'); // 시트 도시는 덮는다(새 바운더리만 추가가 아님)
    await close(d2);
    const acts = log.map((b) => b.action);
    for (const a of ['boundaries_upsert', 'boundaries_add_only', 'boundaries_delete', 'city_set_total', 'city_set_main_road_k']) assert.ok(!acts.includes(a), `${a}: ${acts}`);
    assert.ok(!log.some((b) => b.action === 'asset_get' && !b.name.endsWith('.ksl')), '링크 원본 안 받음'); // 지도의 경량 .ksl은 따로
    const sent = log.filter((b) => b.action === 'asset_sessions').flatMap((b) => b.files).filter((f) => f.kind !== 'link_compact');
    assert.deepEqual([...new Set(sent.map((f) => `${f.kind}:${f.name}`))], ['boundary_txt:ZD_001.txt']);
    const mid = await dash();
    assert.deepEqual(mid.boundaries, before.boundaries);
    assert.deepEqual([mid.total_m, mid.total_src], [2200, '시트']);
    assert.deepEqual(await apiCall(page.request, 'link_files', { city_id: cityId }, token), linkBefore);

    // (c) 바운더리 SHP만 — ZD_001(시트) + 새 S-NEW1·S-NEW2 중 S-NEW1만 체크. 연장 계산은 Drive 링크 원본(.ksl 아님).
    log.length = 0;
    const d3 = await header();
    await waitItem(d3, 'imp-bnd', DRIVE_HAS('bnd.shp'));
    await d3.locator('#imp-bnd').setInputFiles(join(root, 'b33'));
    await d3.locator('#imp-id-field').selectOption('SRC_FILE');
    // 56차: (a)에서 고른 연장 칸((없음))을 이 도시가 기억 — 이번엔 SUM_LEN(km)을 전체 연장으로(새 bid는 링크가 없는 곳)
    await d3.locator('#imp-attr-total').waitFor();
    assert.equal(await d3.locator('#imp-attr-total').inputValue(), '');
    await d3.locator('#imp-attr-total').selectOption('SUM_LEN');
    await d3.locator('#imp-attr-preview').getByText('합계(전체 값 있는 바운더리 3개): 전체 연장 1.40 km').waitFor();
    await d3.getByRole('button', { name: '검사' }).click();
    await d3.getByText('연장 계산은 Drive에 있는 링크 SHP(link.shp) 그대로 씀').waitFor();
    await d3.getByText('시트에 있던 바운더리는 연장을 시트 값 그대로 둡니다', { exact: false }).waitFor();
    const pick = d3.locator('#imp-pick-alley');
    await pick.getByText('2개 중 2개 추가').waitFor(); // ZD_001은 시트 bid라 늘 넣는다 — 체크 칸 없음
    assert.equal(await pick.getByLabel('ZD_001').count(), 0);
    await d3.getByText('시트에 없던 새 바운더리 2개가 추가됩니다(진행예정)').waitFor();
    await pick.getByLabel('S-NEW2').uncheck();
    await pick.getByText('2개 중 1개 추가').waitFor();
    await d3.getByText('시트에 없던 새 바운더리 1개가 추가됩니다(진행예정)').waitFor();
    await d3.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    await d3.getByText('바운더리 2개를 저장했습니다').waitFor();
    await close(d3);
    assert.deepEqual(log.filter((b) => b.action === 'asset_get' && !b.name.endsWith('.ksl')).map((b) => b.name).sort(), ['link.dbf', 'link.shp']); // 원본(.ksl 아님)
    const ups = log.filter((b) => b.action === 'boundaries_upsert');
    assert.deepEqual(ups.flatMap((b) => b.rows.map((r) => r.bid)), ['ZD_001', 'S-NEW1']);
    assert.ok(ups.every((b) => b.keep_sheet_length === true));
    const sent3 = log.filter((b) => b.action === 'asset_sessions').flatMap((b) => b.files).filter((f) => f.kind !== 'link_compact');
    assert.deepEqual([...new Set(sent3.map((f) => f.kind))], ['boundary']); // 링크·txt 안 올림
    assert.ok(!log.some((b) => b.action === 'city_set_total' || b.action === 'boundaries_delete'));
    const after = await dash();
    const [b0, b1] = [byBid(before), byBid(after)];
    assert.deepEqual(Object.keys(b1).sort(), ['S-NEW1', 'SC_ONLY', 'ZD_001', 'ZD_002']);
    assert.equal(b1.ZD_001.length_m, 1500); // 시트 연장 그대로, 폴리곤은 새 SHP 것
    assert.notDeepEqual(b1.ZD_001.polygon, b0.ZD_001.polygon);
    assert.deepEqual(b1.SC_ONLY, b0.SC_ONLY);
    assert.deepEqual(b1.ZD_002, b0.ZD_002); // SHP에 없어도 지우지 않음(체크 안 함)
    assert.ok(b1['S-NEW1'].polygon.length > 0 && b1['S-NEW1'].status === '진행예정');
    assert.deepEqual([after.total_m, after.total_src], [2200, '시트']);
    assert.deepEqual(await apiCall(page.request, 'link_files', { city_id: cityId }, token), linkBefore); // 링크 그대로

    // 리뷰 M3: 바운더리 SHP 없이 메인도로 바운더리 SHP만 골라도 새 메인 단위(M-…)는 "시트에 없던 새 바운더리"로 알린다.
    // 리뷰 M2: [연장은 시트 값 그대로 두기]를 끄고 메인 SHP만 넣어도 행을 썼으니 총 연장은 풀린다(보통 도시처럼).
    log.length = 0;
    const dm = await header();
    await dm.getByLabel('메인도로 바운더리 SHP 넣기').check();
    await dm.locator('#imp-main').setInputFiles(FIX);
    await dm.locator('#imp-main-pick').selectOption({ label: 'fixtures/bnd.shp' });
    await dm.getByRole('button', { name: '검사' }).click();
    await dm.getByText('시트에 없던 새 바운더리 2개가 추가됩니다(진행예정)').waitFor();
    await dm.locator('#imp-pick-main').getByText('2개 중 2개 추가').waitFor();
    await dm.getByRole('button', { name: '다시 고르기' }).click();
    await dm.locator('#imp-keep-sheet').uncheck();
    await dm.getByRole('button', { name: '검사' }).click();
    await dm.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    await dm.getByText('바운더리 2개를 저장했습니다').waitFor();
    await close(dm);
    assert.deepEqual(log.filter((b) => b.action === 'city_set_total').map((b) => b.total_m), [null]);
    assert.equal((await dash()).total_m, null);

    // (d) 링크가 Drive에 하나도 없는 시트 도시: 바운더리 SHP만 → 연장 매칭 건너뜀, 시트 연장 그대로
    await page.goto(`${BASE}#city=${city2}`);
    await page.reload();
    const d4 = await header();
    await waitItem(d4, 'imp-link', '지금 Drive에 없음');
    // 리뷰 M1: 링크·SUM_LEN이 없는 시트 bid ZD_001은 문제 아님(시트 연장), 대소문자만 다른 sc_only는 문제로 빠진다.
    await d4.locator('#imp-bnd').setInputFiles(join(root, 'case'));
    await d4.locator('#imp-id-field').selectOption('SRC_FILE');
    await d4.getByRole('button', { name: '검사' }).click();
    await d4.locator('.imp-group', { hasText: '시트 바운더리와 대소문자만 다른 ID' }).getByText('sc_only (시트: SC_ONLY)').waitFor();
    assert.equal(await d4.locator('.imp-group', { hasText: '연장을 구할 수 없음' }).count(), 0);
    assert.equal(await d4.locator('#imp-pick-alley').getByLabel('sc_only').count(), 0);
    await d4.getByRole('button', { name: '다시 고르기' }).click();
    await d4.locator('#imp-bnd').setInputFiles(join(root, 'b33'));
    await d4.locator('#imp-id-field').selectOption('SRC_FILE');
    await d4.getByRole('button', { name: '검사' }).click();
    await d4.getByText('Drive에 이 도시 링크 SHP가 없어 연장 매칭은 건너뜁니다', { exact: false }).waitFor();
    await d4.getByRole('button', { name: '문제 없는 것만 가져오기' }).click();
    await d4.getByText('바운더리 3개를 저장했습니다').waitFor();
    await close(d4);
    const two = byBid(await dash(city2));
    assert.deepEqual([two.ZD_001.length_m, two.SC_ONLY.length_m, two['S-NEW1'].length_m, two['S-NEW2'].length_m], [1500, 700, 300, 200]);
    // 체크를 끄면 링크 없이는 연장을 못 구한다 — 링크 SHP를 고르거나 체크를 켜라고.
    const d5 = await header();
    await d5.locator('#imp-keep-sheet').uncheck();
    await d5.locator('#imp-bnd').setInputFiles(join(root, 'b33'));
    await d5.locator('#imp-id-field').selectOption('SRC_FILE');
    await d5.getByRole('button', { name: '검사' }).click();
    await d5.getByRole('alert').getByText('Drive에 이 도시 링크 SHP가 없습니다', { exact: false }).waitFor();
    await d5.getByRole('button', { name: '닫기' }).click();
  } finally {
    rmSync(root, { recursive: true, force: true });
    await apiCall(page.request, 'city_delete', { city_id: cityId, confirm_name: name, trash_drive: false }, token);
    await apiCall(page.request, 'city_delete', { city_id: city2, confirm_name: name2, trash_drive: false }, token);
  }
});

// ---- 7차: 현황에서 한 칸씩 고칠 때 맨 위로 튀지 않기 ----
// 바운더리 40개 도시 → 창을 표까지 내리고 골목길 표 칸도 맨 아래로 → 마지막 행의 날짜·상태를 고친다 → 창·표 스크롤이 그대로.
// 60초 폴링과 같은 경로(dashboard:refresh 이벤트)도 한 번. 1280px·≤900px(1단) 둘 다.
scenario('list_edit_keeps_scroll', async (page) => {
  const token = await adminLogin(page.request);
  const cityId = await newCity(page.request, token, '스크롤시');
  const poly = [[[0, 0], [0, 1], [1, 1], [1, 0]]];
  const bids = Array.from({ length: 40 }, (_, i) => `SCR_${String(i).padStart(2, '0')}`);
  await apiCall(page.request, 'boundaries_upsert', { city_id: cityId, rows: bids.map((bid) => ({ bid, polygon: poly, link_count: 0, length_m: 100 })) }, token);
  await login(page, '배준호', '0000');
  await page.goto(`${BASE}#city=${cityId}`);
  await page.reload();
  const last = bids.at(-1);
  for (const width of [1280, 800]) {
    await page.setViewportSize({ width, height: 700 });
    await page.locator(`#status-${last}`).waitFor();
    const table = page.locator('section.list .scroll');
    await table.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.locator(`#status-${last}`).evaluate((el) => el.scrollIntoView({ block: 'center' })); // 창도 그 행까지 내린다
    const pos = () => page.evaluate(() => [window.scrollY, document.querySelector('section.list .scroll').scrollTop]);
    const [y0, t0] = await pos();
    assert.ok(y0 > 100 && t0 > 100, `스크롤 준비 ${y0},${t0}`);
    const same = async (what) => {
      const [y, t] = await pos();
      assert.ok(Math.abs(y - y0) < 30 && Math.abs(t - t0) < 30, `${width}px ${what}: 창 ${y0}→${y}, 표 ${t0}→${t}`);
    };
    const day = width === 1280 ? '2026-10-03' : '2026-10-04';
    const saved = (action) => page.waitForResponse((r) => r.url().endsWith('/api') && r.request().postDataJSON()?.action === action);
    let done = saved('set_dates');
    await page.locator(`#date-${last}-start`).fill(day);
    await done;
    await page.waitForFunction((bid) => document.querySelector(`#date-${bid}-start`) && !document.querySelector('.list-kind .saving'), last);
    await same('날짜');
    done = saved('set_status');
    await page.locator(`#status-${last}`).selectOption(width === 1280 ? '완료' : '진행예정');
    await done;
    await page.waitForFunction((bid) => document.querySelector(`#status-${bid}`) && !document.querySelector('.list-kind .saving'), last);
    await same('상태');
    done = saved('dashboard');
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
    await done;
    await page.waitForTimeout(200);
    await same('새로고침');
    const box = await page.locator(`#status-${last}`).boundingBox();
    assert.ok(box && box.y > 0 && box.y < 700, `${width}px 고친 행이 화면 안 (${box?.y})`);
    if (width === 800) { // 필터·검색을 바꾸면 표는 맨 위부터(수정·새로고침 때만 유지)
      await page.locator('#list-search').fill('SCR');
      await page.waitForFunction(() => document.querySelector('section.list .scroll').scrollTop === 0);
      await page.locator('#list-search').fill('');
    }
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await apiCall(page.request, 'city_delete', { city_id: cityId, confirm_name: '스크롤시', trash_drive: false }, token);
});

// ---- Task 20 ----
// 자동 배분은 ZD_001·ZD_002(다른 작업들이 쓰는 고정 시드)를 건드리지 않고, 매 시나리오가 둘 다 완료 처리해
// '진행예정' 대상에서 뺀 뒤 자기만의 새 바운더리(AS_*)를 넣어 배분 대상을 정확히 통제한다 — 다른 시나리오가
// 남긴 상태에 기대지 않는다(파일 상단 격리 규칙).
const ASSIGN_POLY = [[[0, 0], [0, 1], [1, 1], [1, 0]]];
function addTargetBoundaries(request, token, cityId, rows) {
  return apiCall(request, 'boundaries_upsert', {
    city_id: cityId,
    rows: rows.map(({ bid, length_m }) => ({ bid, polygon: ASSIGN_POLY, link_count: 0, length_m })),
  }, token);
}

// ZD_001·ZD_002뿐 아니라, 앞선 Task 20 시나리오가 확정하지 않고 남겨둔 AS_* 바운더리(예: proportional
// 시나리오는 미리보기만 하고 안 지운다)까지 전부 완료 처리해 '진행예정' 대상을 이 시나리오가 추가할 것만 남긴다.
async function excludeSeedBoundaries(request, token, cityId) {
  await resetBoundaries(request, token, cityId);
  const dash = await apiCall(request, 'dashboard', { city_id: cityId }, token);
  for (const b of dash.boundaries) {
    if (b.status === '진행예정') await setManualDone(request, token, cityId, b.bid, true);
  }
}

async function openAssignDialog(page) {
  await page.locator('.assign-bar').getByRole('button', { name: '구역 자동 배분' }).click();
  const dlg = page.locator('dialog.dlg');
  await dlg.locator('.rangecal').waitFor(); // 49차: 달력은 대화상자를 열 때 받는다
  return dlg;
}

// 49차: 근무 구간은 달력(.rangecal)에서 — 그 사람을 고르고, 칩 ×로 구간을 다 뺀 뒤 spans([from, to]…)를 차례로 끌어 더한다.
// 두 날이 같이 보이면 진짜 마우스 끌기, 아니면(세 달 넘게 걸침) 키보드 Shift+→ 늘이기 + Enter.
const dayMs = 24 * 60 * 60 * 1000;
async function calPick(row) {
  const dlg = row.page().locator('dialog.dlg');
  const name = (await row.locator('.assign-name').innerText()).trim();
  await dlg.locator('.rangecal-people').getByRole('button', { name, exact: true }).click();
  return dlg;
}
async function calShow(dlg, day) {
  for (let i = 0; i < 36 && !(await dlg.locator(`.rangecal-day[data-day="${day}"]`).count()); i++) {
    const first = await dlg.locator('.rangecal-day').first().getAttribute('data-day');
    await dlg.getByRole('button', { name: day < first ? '이전 달' : '다음 달', exact: true }).click();
  }
  const cell = dlg.locator(`.rangecal-day[data-day="${day}"]`);
  await cell.scrollIntoViewIfNeeded();
  return cell;
}
async function calDrag(dlg, from, to) {
  const a = await calShow(dlg, from);
  const b = dlg.locator(`.rangecal-day[data-day="${to}"]`);
  const page = dlg.page();
  if (await b.count()) {
    const [ba, bb] = [await a.boundingBox(), await b.boundingBox()];
    await page.mouse.move(ba.x + ba.width / 2, ba.y + ba.height / 2);
    await page.mouse.down();
    await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2, { steps: 6 });
    await page.mouse.up();
  } else {
    await a.focus();
    const n = Math.round((Date.parse(to) - Date.parse(from)) / dayMs);
    for (let i = 0; i < n; i++) await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.press('Enter');
  }
}
async function calSet(row, ...spans) {
  const dlg = await calPick(row);
  while (await row.locator('.assign-range-del').count()) await row.locator('.assign-range-del').first().click();
  for (const [from, to] of spans) await calDrag(dlg, from, to);
  const want = spans.length ? spans.at(-1)[1] : null;
  if (want) await row.locator(`.assign-range[data-to="${want}"]`).first().waitFor({ state: 'attached' }).catch(() => {}); // 합쳐졌으면 끝이 달라도
}
const chipSpan = async (row, i = 0) => {
  const c = row.locator('.assign-range').nth(i);
  return [await c.getAttribute('data-from'), await c.getAttribute('data-to')];
};

// 13차: 배분 대상 고르기(메인도로+골목길 / 메인도로만 / 골목길만) — 22차: 메인도로 바운더리가 없는 도시에도 있다.
async function pickMode(dlg, label) {
  await dlg.getByRole('radio', { name: label, exact: true }).check();
}

// 43차: dev_server는 휴무일 없음으로 시작한다(요일과 무관하게). 운영 기본(일·월 휴무)에 기대는 시나리오는 이걸로 감싼다.
const withSunMon = (fn) => async (page) => {
  const token = await adminLogin(page.request);
  await apiCall(page.request, 'settings_set', { key: 'holidays', value: { weekly: [0, 1], dates: [] } }, token);
  try {
    await fn(page);
  } finally {
    await apiCall(page.request, 'settings_set', { key: 'holidays', value: { weekly: [], dates: [] } }, token);
  }
};

scenario('assign_default_excludes_sun_mon', withSunMon(async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId); // 이 시나리오는 대상 바운더리를 안 봄 — 사람 행 기본값만 확인

  await login(page, '배준호', '0000');
  const dlg = await openAssignDialog(page);
  const row = dlg.locator('.assign-row', { hasText: '김봉근' });
  await row.waitFor();
  assert.equal(await row.locator('.assign-include').isChecked(), true); // 기본: surveyors 전원 포함
  assert.equal(await row.locator('[data-day="0"]').isChecked(), true); // 일
  assert.equal(await row.locator('[data-day="1"]').isChecked(), true); // 월
  for (const d of [2, 3, 4, 5, 6]) assert.equal(await row.locator(`[data-day="${d}"]`).isChecked(), false);
  await dlg.getByRole('button', { name: '닫기' }).click();
}));

// 리뷰 fix round 1: 구간이 비어도 화면이 멈추지 않고 전용 오류 문구가 뜨고 [미리보기]가 비활성 상태로 남아야 한다.
// 49차: 입력 칸 대신 달력 — 칩 ×로 구간을 다 빼면 "달력에서 근무 구간을 고르세요".
scenario('assign_clearing_start_date_shows_error', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId); // 대상 바운더리는 안 봄 — 입력 오류 문구만 확인

  await login(page, '배준호', '0000');
  const dlg = await openAssignDialog(page);
  const row = dlg.locator('.assign-row', { hasText: '김봉근' });
  await calSet(row, ['2026-12-01', '2026-12-10']);
  await dlg.locator('.assign-row', { hasText: '이광수' }).locator('.assign-include').uncheck();
  await dlg.locator('.assign-row', { hasText: '배준호' }).locator('.assign-include').uncheck();

  await row.getByRole('button', { name: '김봉근 12/01–12/10 구간 빼기' }).click();
  await dlg.getByText('달력에서 근무 구간을 고르세요').waitFor(); // 멈추지 않고 문구가 뜬다
  await row.getByText('달력에서 구간을 끌어 고르세요').waitFor();
  assert.equal(await dlg.getByRole('button', { name: '미리보기' }).isDisabled(), true);
  await dlg.getByRole('button', { name: '닫기' }).click();
});

// 메인도로 4단계: 미리보기는 화~토 주차 블록 + 작은 지도. 김봉근 12/1(화)~12/10(목), 이광수 12/1~12/5 → 2주.
scenario('assign_preview_weeks', withSunMon(async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await excludeSeedBoundaries(page.request, token, cityId);
  await addTargetBoundaries(page.request, token, cityId, [
    { bid: 'AS_P1', length_m: 200000 },
    { bid: 'AS_P2', length_m: 100000 },
  ]);

  await login(page, '배준호', '0000');
  const dlg = await openAssignDialog(page);
  const rowA = dlg.locator('.assign-row', { hasText: '김봉근' });
  const rowB = dlg.locator('.assign-row', { hasText: '이광수' });
  for (const row of [rowA, rowB]) {
    for (let d = 2; d <= 6; d++) await row.locator(`[data-day="${d}"]`).uncheck(); // 일·월(고정 휴무) 말고는 제외 없이
    assert.equal(await row.locator('[data-day="0"]').isDisabled(), true); // 일·월은 체크된 채 못 바꾼다
    assert.equal(await row.locator('[data-day="1"]').isChecked(), true);
  }
  await calSet(rowA, ['2026-12-01', '2026-12-10']); // 화~토만 → 8일(미리보기 5+3과 같다)
  await calSet(rowB, ['2026-12-01', '2026-12-05']); // 5일
  await dlg.locator('.assign-row', { hasText: '배준호' }).locator('.assign-include').uncheck(); // 포함 2명만

  await rowA.locator('.assign-days-count').getByText('8일').waitFor();
  await rowB.locator('.assign-days-count').getByText('5일').waitFor();

  await dlg.getByRole('button', { name: '미리보기' }).click();
  await dlg.getByText('배분 대상 2개 · 총 300.00 km · 2주').waitFor();
  await dlg.getByRole('heading', { name: '1주차 · 12/1(화)~12/5(토)', exact: false }).waitFor();
  await dlg.getByRole('heading', { name: '2주차 · 12/8(화)~12/10(목)', exact: false }).waitFor();
  // 2주차엔 김봉근만(이광수는 12/5까지) — 주차별 근무일
  const week2 = dlg.locator('.assign-week').nth(1);
  assert.equal(await week2.locator('tbody tr').count(), 1);
  await week2.locator('tbody tr', { hasText: '김봉근' }).getByText('3일').waitFor();
  // 지도: 대상 2개가 그려지고 [사람별 색]으로 바꿀 수 있다
  await dlg.locator('.assign-map .leaflet-interactive').nth(1).waitFor();
  // 107차: 사람별 덩어리 먼저(김봉근 P1 200 km · 이광수 P2 100 km) → 각자 이름순으로 첫 근무 주에 — 2주차는 배분 0(범례엔 배분된 주만)
  await dlg.locator('.assign-map-legend').getByText('1주차').waitFor();
  await dlg.getByRole('button', { name: '사람별 색' }).click();
  await dlg.locator('.assign-map-legend').getByText('김봉근').waitFor();
  await dlg.getByRole('button', { name: '닫기' }).click(); // 확정 안 함 — 배정 상태를 바꾸지 않는다
  await dlg.waitFor({ state: 'detached' });
}));

scenario('assign_stale_message', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await excludeSeedBoundaries(page.request, token, cityId);
  await addTargetBoundaries(page.request, token, cityId, [{ bid: 'AS_S1', length_m: 50000 }]);

  await login(page, '배준호', '0000');
  const dlg = await openAssignDialog(page);
  const row = dlg.locator('.assign-row', { hasText: '김봉근' });
  await calSet(row, ['2026-12-01', '2026-12-10']);
  await dlg.locator('.assign-row', { hasText: '이광수' }).locator('.assign-include').uncheck();
  await dlg.locator('.assign-row', { hasText: '배준호' }).locator('.assign-include').uncheck();
  await dlg.getByRole('button', { name: '미리보기' }).click();
  await dlg.locator('tbody tr', { hasText: '김봉근' }).getByText('1개').waitFor();

  await setManualDone(page.request, token, cityId, 'AS_S1', true); // 미리보기를 띄운 사이 상태가 바뀜(완료 처리)

  await dlg.getByRole('button', { name: '확정' }).click();
  await dlg.getByText('그사이 상태가 바뀌었습니다. 미리보기를 다시 만드세요.').waitFor();
});

scenario('assign_undo', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await excludeSeedBoundaries(page.request, token, cityId);
  await addTargetBoundaries(page.request, token, cityId, [{ bid: 'AS_U1', length_m: 30000 }]);

  await login(page, '배준호', '0000');
  const dlg = await openAssignDialog(page);
  const row = dlg.locator('.assign-row', { hasText: '김봉근' });
  await calSet(row, ['2026-12-01', '2026-12-10']);
  await dlg.locator('.assign-row', { hasText: '이광수' }).locator('.assign-include').uncheck();
  await dlg.locator('.assign-row', { hasText: '배준호' }).locator('.assign-include').uncheck();
  await dlg.getByRole('button', { name: '미리보기' }).click();
  await dlg.getByRole('button', { name: '확정' }).click();
  await dlg.waitFor({ state: 'detached' });

  const listRow = page.locator('.list tbody tr', { hasText: 'AS_U1' });
  await listRow.waitFor();
  assert.equal(await page.locator('#assignee-AS_U1').inputValue(), '김봉근');
  assert.equal(await listRow.locator('td').nth(3).textContent(), '1'); // 주차 열(메인도로 4단계)
  const toast = page.locator('.assign-toast');
  await toast.getByText('1개 배분했습니다').waitFor();

  await toast.getByRole('button', { name: '되돌리기' }).click();
  await toast.getByText('1개 되돌렸습니다').waitFor();
  assert.equal(await page.locator('#assignee-AS_U1').inputValue(), '');
  assert.equal(await page.locator('.list tbody tr', { hasText: 'AS_U1' }).locator('td').nth(3).textContent(), '');
});

// ---- 64차: 배분 창 지도 — 바운더리를 사람에게 고정(누르기·Shift+끌기·Alt+누르기·목록) → 나머지 균등 → 확정·기본 고정·되돌리기 ----
// 한 줄로 늘어선 8칸(각 10 km, 서→동 PN_0…PN_7). 김봉근 = PN_0·PN_1 고정(누르기), 이광수 = PN_5~7 고정(사각형). 같은 근무일이면 몫 40 km씩 →
// 자유 3칸(30 km)은 김봉근 20 · 이광수 10.
scenario('b64_assign_map_pins_click_box_list_apply_undo', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  // 끝나면 되돌린다 — 시드 진행예정(예: 메인도로 M-9978)을 완료로 둔 채 남기면 뒤 시나리오(b62)가 깨진다
  const open0 = (await apiCall(page.request, 'dashboard', { city_id: cityId }, token)).boundaries.filter((b) => b.status === '진행예정').map((b) => b.bid);
  await excludeSeedBoundaries(page.request, token, cityId);
  try {
    await b64Body(page, token, cityId);
  } finally {
    for (let c = 0; c < 8; c++) await setManualDone(page.request, token, cityId, `PN_${c}`, true);
    for (const bid of open0) await setManualDone(page.request, token, cityId, bid, false);
  }
});

async function b64Body(page, token, cityId) {
  const cell = (c) => [[[c * 0.01, 0], [c * 0.01 + 0.009, 0], [c * 0.01 + 0.009, 0.009], [c * 0.01, 0.009], [c * 0.01, 0]]];
  await apiCall(page.request, 'boundaries_upsert', {
    city_id: cityId, rows: Array.from({ length: 8 }, (_, c) => ({ bid: `PN_${c}`, polygon: cell(c), link_count: 0, length_m: 10000 })),
  }, token);

  await login(page, '배준호', '0000');
  const dlg = await openAssignDialog(page);
  const rowA = dlg.locator('.assign-row', { hasText: '김봉근' });
  const rowB = dlg.locator('.assign-row', { hasText: '이광수' });
  await calSet(rowA, ['2026-12-01', '2026-12-05']);
  await calSet(rowB, ['2026-12-01', '2026-12-05']);
  await dlg.locator('.assign-row', { hasText: '배준호' }).locator('.assign-include').uncheck();

  const cellAt = (bid) => dlg.locator(`.assign-pinmap path[data-bid="${bid}"]`);
  await cellAt('PN_7').waitFor();
  const people = dlg.locator('.assign-pin-people');
  // 사람을 안 고르고 누르면 알려만 준다
  await cellAt('PN_0').click();
  await dlg.locator('.assign-pin-note').getByText('먼저 위에서 고정할 사람을 고르세요').waitFor();
  // 김봉근: 누르기 두 번
  await people.getByRole('button', { name: /^김봉근/ }).click();
  assert.equal(await people.getByRole('button', { name: /^김봉근/ }).getAttribute('aria-pressed'), 'true');
  await cellAt('PN_0').click();
  await cellAt('PN_1').click();
  await rowA.locator('.assign-pin-count').getByText('고정 2개 · 20.00 km').waitFor();
  await people.getByRole('button', { name: '김봉근 · 고정 2개 · 20.00 km' }).waitFor();
  // 이광수: Shift+끌기로 PN_5~7(PN_4 가운데는 사각형 밖)
  await people.getByRole('button', { name: /^이광수/ }).click();
  const b5 = await cellAt('PN_5').boundingBox();
  const b7 = await cellAt('PN_7').boundingBox();
  await page.keyboard.down('Shift');
  await page.mouse.move(b5.x + 2, b5.y - 6);
  await page.mouse.down();
  await page.mouse.move(b7.x + b7.width + 6, b7.y + b7.height + 6, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await rowB.locator('.assign-pin-count').getByText('고정 3개 · 30.00 km').waitFor();
  const groupB = dlg.locator('.assign-pin-group[data-name="이광수"]');
  for (const bid of ['PN_5', 'PN_6', 'PN_7']) await groupB.getByText(bid).waitFor();
  // Alt+누르기 = 풀기 → 목록(키보드)으로 다시 고정
  await cellAt('PN_7').click({ modifiers: ['Alt'] });
  await rowB.locator('.assign-pin-count').getByText('고정 2개 · 20.00 km').waitFor();
  await dlg.locator('.assign-pin-listbox summary').click();
  await dlg.getByRole('combobox', { name: '고정할 사람' }).selectOption('이광수');
  await dlg.getByRole('searchbox', { name: '바운더리 찾기' }).fill('PN_7');
  const box7 = dlg.locator('.assign-pin-list input[data-bid="PN_7"]');
  assert.equal(await dlg.locator('.assign-pin-list li:not([hidden])').count(), 1);
  await box7.focus();
  await page.keyboard.press('Space');
  await rowB.locator('.assign-pin-count').getByText('고정 3개 · 30.00 km').waitFor();
  // 지도 색: 고정 = 진하게
  assert.equal(await cellAt('PN_6').getAttribute('fill-opacity'), '0.6');
  assert.equal(await cellAt('PN_3').getAttribute('fill-opacity'), '0.15'); // 미배정

  // 미리보기: 고정 / 자동 / 합계 — 몫(40 km) 안에서 나머지가 고르게
  await dlg.getByRole('button', { name: '미리보기' }).click();
  const tbl = dlg.locator('.assign-pin-table');
  const cells = async (name) => (await tbl.locator(`tr[data-name="${name}"] td`).allInnerTexts()).slice(1, 5);
  await tbl.waitFor();
  assert.deepEqual(await cells('김봉근'), ['20.00 km', '20.00 km', '40.00 km', '5일']);
  assert.deepEqual(await cells('이광수'), ['30.00 km', '10.00 km', '40.00 km', '5일']);
  await page.waitForFunction(() => document.querySelector('.assign-pinmap path[data-bid="PN_3"]')?.getAttribute('fill-opacity') === '0.2'); // 자동 = 옅게
  // 미리보기 중 고정을 바꾸면 확정이 막히고 [다시 계산]
  await cellAt('PN_7').click({ modifiers: ['Alt'] });
  await dlg.getByText('고정을 바꿨습니다 — [다시 계산]을 누르면 반영됩니다').waitFor();
  assert.equal(await dlg.getByRole('button', { name: '확정' }).isDisabled(), true);
  await people.getByRole('button', { name: /^이광수/ }).click(); // 이미 골라 둔 사람 — 다시 누르면 고르기 해제
  await people.getByRole('button', { name: /^이광수/ }).click();
  await cellAt('PN_7').click();
  await dlg.getByRole('button', { name: '다시 계산' }).click();
  await dlg.locator('.assign-pin-stale:empty').waitFor({ state: 'attached' });
  assert.deepEqual(await cells('이광수'), ['30.00 km', '10.00 km', '40.00 km', '5일']);
  await dlg.getByRole('button', { name: '확정' }).click();
  await dlg.waitFor({ state: 'detached' });

  // 담당: 고정은 그대로, 사람마다 4칸
  await page.locator('.assign-toast').getByText('8개 배분했습니다').waitFor(); // 새로고침 뒤에 그려진다
  await page.locator('.list tbody tr', { hasText: 'PN_7' }).waitFor();
  const who = {};
  for (let c = 0; c < 8; c++) who[`PN_${c}`] = await page.locator(`#assignee-PN_${c}`).inputValue();
  for (const b of ['PN_0', 'PN_1']) assert.equal(who[b], '김봉근');
  for (const b of ['PN_5', 'PN_6', 'PN_7']) assert.equal(who[b], '이광수');
  assert.equal(Object.values(who).filter((n) => n === '김봉근').length, 4);
  assert.equal(Object.values(who).filter((n) => n === '이광수').length, 4);

  // 다시 열면 지난 고정이 미리 채워진다(params.people[].pins)
  const again = await openAssignDialog(page);
  await again.locator('.assign-row', { hasText: '김봉근' }).locator('.assign-pin-count').getByText('고정 2개 · 20.00 km').waitFor();
  await again.locator('.assign-row', { hasText: '이광수' }).locator('.assign-pin-count').getByText('고정 3개 · 30.00 km').waitFor();
  await again.locator('.assign-pinmap path[data-bid="PN_0"]').waitFor();
  await shots(page, 'b64-assign-pins');
  await page.setViewportSize({ width: 1280, height: 800 });
  await again.getByRole('button', { name: '닫기', exact: true }).click();
  await again.waitFor({ state: 'detached' });

  // 되돌리기 → 담당 비움
  const toast = page.locator('.assign-toast');
  await toast.getByRole('button', { name: '되돌리기' }).click();
  await toast.getByText('8개 되돌렸습니다').waitFor();
  for (let c = 0; c < 8; c++) assert.equal(await page.locator(`#assignee-PN_${c}`).inputValue(), '');
}

// ---- 48차: 오늘 조사 없음이면 [조사DB 올리기] 꺼짐 · 사람마다 근무 구간 여러 개 · 주차별/일일 계획 ----
scenario('b48_none_disables_upload_with_tip', async (page) => {
  await resetSubmission(page.request, '배준호');
  await login(page, '배준호', '0000');
  const today = page.locator('.today');
  await today.getByRole('button', { name: '오늘 조사 없음' }).click();
  await today.getByRole('button', { name: '확인' }).click();
  const off = today.getByRole('button', { name: '조사DB 올리기' });
  await off.waitFor();
  assert.equal(await off.getAttribute('aria-disabled'), 'true'); // 리뷰 M5: 포커스는 받아 이유를 읽을 수 있게(disabled 아님)
  await off.focus();
  assert.equal(await off.evaluate((b) => document.activeElement === b), true);
  assert.equal(await off.getAttribute('title'), '오늘 조사 없음으로 제출했습니다 — 바꾸려면 [조사DB 수정]');
  assert.equal(await off.getAttribute('aria-description'), '오늘 조사 없음으로 제출했습니다 — 바꾸려면 [조사DB 수정]');
  await today.getByRole('link', { name: '조사DB 수정' }).waitFor(); // 바꾸는 길은 그대로
  // 리뷰 I3: 관리자가 그 조사자를 고르면 같은 꺼진 버튼 + [없음 취소](확인 한 번) → 미제출로
  await logout(page);
  await loginAdmin(page);
  const t2 = page.locator('.today');
  await t2.getByLabel('대신 처리할 조사자').selectOption('배준호');
  assert.equal(await t2.getByRole('button', { name: '조사DB 올리기' }).getAttribute('aria-disabled'), 'true');
  await t2.getByRole('button', { name: '없음 취소' }).click();
  await t2.getByText('배준호 — 오늘 조사 없음을 취소할까요?').waitFor();
  await t2.getByRole('button', { name: '확인' }).click();
  await t2.locator('.pill.wait', { hasText: '배준호' }).waitFor(); // 미완료로
  await t2.getByLabel('대신 처리할 조사자').selectOption('배준호');
  await t2.getByRole('button', { name: '오늘 조사 없음' }).waitFor();
  assert.equal(await t2.getByRole('button', { name: '없음 취소' }).count(), 0);
});

scenario('b48_assign_ranges_gap_week', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await excludeSeedBoundaries(page.request, token, cityId);
  await addTargetBoundaries(page.request, token, cityId, [
    { bid: 'AS_R1', length_m: 100000 }, { bid: 'AS_R2', length_m: 100000 }, { bid: 'AS_R3', length_m: 100000 },
  ]);
  await login(page, '배준호', '0000');
  const dlg = await openAssignDialog(page);
  const rowA = dlg.locator('.assign-row', { hasText: '김봉근' });
  const rowB = dlg.locator('.assign-row', { hasText: '이광수' });
  await dlg.locator('.assign-row', { hasText: '배준호' }).locator('.assign-include').uncheck();
  for (const row of [rowA, rowB]) for (let d = 0; d <= 6; d++) await row.locator(`[data-day="${d}"]`).uncheck();
  // 49차: 달력에서 진짜 마우스로 두 번 끌어 구간 둘(2주차는 비움)
  await calSet(rowA, ['2026-12-01', '2026-12-05'], ['2026-12-15', '2026-12-19']);
  await calSet(rowB, ['2026-12-01', '2026-12-19']);
  assert.deepEqual([await chipSpan(rowA, 0), await chipSpan(rowA, 1)], [['2026-12-01', '2026-12-05'], ['2026-12-15', '2026-12-19']]);
  await rowA.locator('.assign-range').first().getByText('12/01–12/05 · 5일').waitFor();
  await rowA.locator('.assign-days-count').getByText('10일').waitFor();
  await dlg.getByRole('button', { name: '미리보기' }).click();
  await dlg.getByText('배분 대상 3개 · 총 300.00 km · 3주').waitFor();
  const week2 = dlg.locator('.assign-week').nth(1);
  await week2.getByRole('heading', { name: '2주차 · 12/8(화)~12/14(월)', exact: false }).waitFor();
  assert.equal(await week2.locator('tbody tr').count(), 1); // 김봉근은 2주차에 빠진다
  await week2.locator('tbody tr', { hasText: '이광수' }).waitFor();
  // 다시 고르기 → 구간 삭제 → 5일로 돌아온다
  await dlg.getByRole('button', { name: '다시 고르기' }).click();
  await rowA.getByRole('button', { name: '김봉근 12/15–12/19 구간 빼기' }).click();
  await rowA.locator('.assign-days-count').getByText('5일').waitFor();
  assert.equal(await rowA.locator('.assign-range').count(), 1);
  await dlg.getByRole('button', { name: '닫기' }).click();
  await dlg.waitFor({ state: 'detached' });
});

// 49차 A: 달력 — 겹쳐 끌면 합쳐지고, 구간을 한 번 누르면 빠지고, 키보드(Shift+→ · Enter)로도, 좁은 화면은 한 달.
scenario('b49_assign_calendar_drag_merge_click_keyboard', withSunMon(async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await excludeSeedBoundaries(page.request, token, cityId);
  await addTargetBoundaries(page.request, token, cityId, [{ bid: 'AS_C1', length_m: 100000 }]);
  await login(page, '배준호', '0000');
  const dlg = await openAssignDialog(page);
  const row = dlg.locator('.assign-row', { hasText: '김봉근' });
  await calSet(row, ['2026-12-01', '2026-12-05'], ['2026-12-15', '2026-12-19']);
  assert.equal(await row.locator('.assign-range').count(), 2);
  // 첫 구간 위로 더 끌면 늘어나 합쳐진다(12/03~12/09 → 12/01~12/09)
  await calDrag(dlg, '2026-12-09', '2026-12-03'); // 거꾸로 끌어도
  await row.locator('.assign-range[data-to="2026-12-09"]').waitFor();
  assert.deepEqual(await chipSpan(row, 0), ['2026-12-01', '2026-12-09']);
  // 둘째 구간 안 날을 한 번 누르면 그 구간이 빠진다
  await (await calShow(dlg, '2026-12-17')).click();
  await row.locator('.assign-range').nth(1).waitFor({ state: 'detached' });
  assert.equal(await row.locator('.assign-range').count(), 1);
  // 키보드: 12/22에 초점 → Shift+→ 3번 → Enter = 12/22~12/25, 칸은 aria-pressed
  await (await calShow(dlg, '2026-12-22')).focus();
  for (let i = 0; i < 3; i++) await page.keyboard.press('Shift+ArrowRight');
  assert.equal(await dlg.locator('.rangecal-day.pending').count(), 4); // 미리 보임
  await page.keyboard.press('Enter');
  await row.locator('.assign-range[data-from="2026-12-22"][data-to="2026-12-25"]').waitFor();
  assert.equal(await dlg.locator('.rangecal-day[data-day="2026-12-24"]').getAttribute('aria-pressed'), 'true');
  // 휴무(일·월)는 줄무늬, 한 번 눌러도 하루짜리 구간을 만들지 않는다
  const sun = dlg.locator('.rangecal-day[data-day="2026-12-27"]');
  assert.match(await sun.getAttribute('class'), /\boff\b/);
  await sun.click();
  assert.equal(await row.locator('.assign-range').count(), 2);
  // Esc는 늘이던 것만 취소(대화상자는 그대로)
  await (await calShow(dlg, '2026-12-29')).focus();
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Escape');
  assert.equal(await dlg.locator('.rangecal-day.pending').count(), 0);
  assert.equal(await dlg.isVisible(), true);
  // 좁은 화면: 한 달만, 가로 스크롤 없음
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await dlg.locator('.rangecal-month').nth(1).isVisible(), false);
  // 리뷰 M6: 달을 오가도 Tab으로 들어갈 칸(고를 수 있는 날 하나)이 늘 있다 — 이번 달 1일은 오늘 앞이라 disabled
  for (const name of ['이전 달', '이전 달', '다음 달']) {
    const b = dlg.getByRole('button', { name, exact: true });
    if (await b.isEnabled()) await b.click();
    assert.equal(await dlg.locator('.rangecal-day[tabindex="0"]:not([disabled])').count(), 1, name);
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
  await dlg.getByRole('button', { name: '닫기' }).click();
}));

scenario('b48_plan_dialog_tabs_and_csv', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await excludeSeedBoundaries(page.request, token, cityId);
  await addTargetBoundaries(page.request, token, cityId, [{ bid: 'AS_PL1', length_m: 3000 }, { bid: 'AS_PL2', length_m: 2000 }]);
  await login(page, '배준호', '0000');
  const dlg = await openAssignDialog(page);
  const row = dlg.locator('.assign-row', { hasText: '김봉근' });
  for (let d = 0; d <= 6; d++) await row.locator(`[data-day="${d}"]`).uncheck();
  await calSet(row, ['2026-12-01', '2026-12-02']);
  await dlg.locator('.assign-row', { hasText: '이광수' }).locator('.assign-include').uncheck();
  await dlg.locator('.assign-row', { hasText: '배준호' }).locator('.assign-include').uncheck();
  await dlg.getByRole('button', { name: '미리보기' }).click();
  await dlg.getByRole('button', { name: '확정' }).click();
  await dlg.waitFor({ state: 'detached' });

  await page.locator('.assign-bar').getByRole('button', { name: '계획 보기' }).click();
  const plan = page.locator('dialog.plan-dlg');
  await plan.getByRole('tab', { name: '주차별' }).waitFor();
  assert.equal(await plan.getByRole('tab', { name: '주차별' }).getAttribute('aria-selected'), 'true');
  const wrow = plan.locator('tbody tr', { hasText: '김봉근' });
  await wrow.waitFor();
  assert.match(await wrow.textContent(), /골목길1주차2026-12-01~2026-12-02김봉근2일AS_PL\d AS_PL\d25\.00/);
  await plan.locator('tbody tr.plan-total').getByText('합계').waitFor();
  await plan.getByRole('tab', { name: '일일' }).click();
  assert.equal(await plan.getByRole('tab', { name: '일일' }).getAttribute('aria-selected'), 'true');
  assert.equal(await plan.locator('tbody tr').count(), 2); // 12/1, 12/2
  await plan.locator('tbody tr', { hasText: '2026-12-01' }).waitFor();
  // 표 행은 한 줄(40차)
  const heights = await plan.locator('tbody tr').evaluateAll((trs) => trs.map((tr) => tr.getBoundingClientRect().height));
  assert.ok(heights.every((h) => h < 48), JSON.stringify(heights));

  const ymd = today.replaceAll('-', '');
  for (const [btn, name, head] of [['주차별 계획 CSV', `_주차별계획_${ymd}.csv`, '종류,주차,기간,조사자,근무일,바운더리,개수,km'], ['일일 계획 CSV', `_일일계획_${ymd}.csv`, '종류,날짜,주차,조사자,바운더리,개수,km,비고']]) {
    const [dl] = await Promise.all([page.waitForEvent('download'), plan.getByRole('button', { name: btn }).click()]);
    assert.ok(dl.suggestedFilename().endsWith(name), dl.suggestedFilename());
    const text = readFileSync(await dl.path(), 'utf8');
    assert.ok(text.startsWith(`﻿${head}\r\n`), JSON.stringify(text.slice(0, 80)));
    assert.match(text, /김봉근/);
  }
  await plan.getByRole('button', { name: '닫기' }).click();
  await plan.waitFor({ state: 'detached' });
  // 되돌려 둔다(다른 시나리오가 이 배분에 기대지 않게)
  const toast = page.locator('.assign-toast');
  await toast.getByRole('button', { name: '되돌리기' }).click();
  await toast.getByText('2개 되돌렸습니다').waitFor();
});

// 리뷰 fix round 1: 토스트는 항상 cards[0](골목길)에 붙었다 — 메인도로에 배분하면 메인도로 카드에 붙어야 한다.
scenario('main_road_assign_toast_in_assign_bar', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  // 다른 시나리오(assign_preview_weeks 등)의 excludeSeedBoundaries가 그때 진행예정이던 바운더리를
  // 전부(종류 안 가리고) manual_done으로 끝내 놓는다 — 미배정으로만 되돌리면 안 되고 진행예정으로도 되돌려야 한다.
  await setManualDone(page.request, token, cityId, MAIN_BIDS[1], false);
  await setAssignee(page.request, token, cityId, MAIN_BIDS[1], null);

  await login(page, '배준호', '0000');
  await page.locator('.assign-bar').getByRole('button', { name: '구역 자동 배분' }).click();
  const dlg = page.locator('dialog.dlg');
  await pickMode(dlg, '메인도로만');
  await dlg.getByRole('heading', { name: '구역 자동 배분 · 메인도로', exact: true }).waitFor();
  const row = dlg.locator('.assign-row', { hasText: '김봉근' });
  await calSet(row, ['2026-12-01', '2026-12-10']);
  await dlg.locator('.assign-row', { hasText: '이광수' }).locator('.assign-include').uncheck();
  await dlg.locator('.assign-row', { hasText: '배준호' }).locator('.assign-include').uncheck();
  await dlg.getByRole('button', { name: '미리보기' }).click();
  await dlg.locator('.assign-week-head').first().waitFor(); // 주차 블록 ≥1
  await dlg.locator('.assign-map .leaflet-interactive').first().waitFor(); // 미리보기 지도
  await dlg.getByRole('button', { name: '확정' }).click();
  await dlg.waitFor({ state: 'detached' });

  await page.locator('.assign-bar .assign-toast').getByText('배분했습니다', { exact: false }).waitFor();
  assert.equal(await page.locator('.list-kind .assign-toast').count(), 0); // 20차: 표 카드가 아니라 위 한 줄에
  const mainRow = page.locator('.list-main tbody tr', { hasText: MAIN_BIDS[1] });
  assert.match(await mainRow.locator('td').nth(3).textContent(), /^\d+$/); // 주차 열에 저장된 주차

  await page.locator('.assign-bar .assign-toast').getByRole('button', { name: '되돌리기' }).click();
  await page.locator('.assign-bar .assign-toast').getByText('되돌렸습니다', { exact: false }).waitFor();
  assert.equal(await page.locator('.list-main tbody tr', { hasText: MAIN_BIDS[1] }).locator('td').nth(3).textContent(), '');
  await setAssignee(page.request, token, cityId, MAIN_BIDS[1], null); // 원상복구
});

scenario('assign_screen_shots', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await excludeSeedBoundaries(page.request, token, cityId);
  await addTargetBoundaries(page.request, token, cityId, [{ bid: 'AS_SHOT1', length_m: 40000 }]);

  await login(page, '배준호', '0000');
  const dlg = await openAssignDialog(page);
  await dlg.locator('.assign-row').first().waitFor();
  await shots(page, '20-assign');
});

// ---- Task 20b(도시별 총 조사기간) ----
// today는 dev_server가 실제 현재 시각(riyadhToday(new Date()))으로 돌려주므로 상대 날짜로만 계산한다(하드코딩 금지).
function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function shortDate(iso) {
  return iso.slice(5).replace('-', '/'); // mmdd(lib/format.js)와 같은 모양('YYYY-MM-DD' → 'MM/DD')
}
// Task 25: [조사기간] 메뉴는 [도시 설정] 안으로 옮겨졌다 — 13차: [조사기간 바꾸기] 하나(메인도로·골목길 함께).
async function openPeriod(page) {
  await page.locator('.page-head').getByRole('button', { name: '도시 설정' }).click();
  await page.locator('dialog.dlg').getByRole('button', { name: '조사기간 바꾸기' }).click();
}
function setPeriod(request, token, cityId, from, to) {
  return apiCall(request, 'city_set_period', { city_id: cityId, from, to }, token);
}

scenario('period_line_and_remaining_days', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await setPeriod(page.request, token, cityId, null, null); // 미설정으로 시작(다른 시나리오가 뭘 남겼든 상관없이)

  await login(page, '배준호', '0000');
  await page.getByText('조사기간 미설정').waitFor(); // 관리자에게만
  await logout(page);
  await login(page, '김봉근', '1111'); // 관리자 아님
  assert.equal(await page.getByText('조사기간 미설정').count(), 0);
  await logout(page);

  // 관리자 대화상자로 직접 설정 — main.js 전체 새로고침 없이 그 줄만 바로 바뀌고, 리스트·지도(.list-area·.map-fold)는 그대로여야 한다.
  await login(page, '배준호', '0000');
  await page.locator('.list-area').waitFor();
  const from1 = addDays(today, -2);
  const to1 = addDays(today, 5);
  await openPeriod(page);
  const dlg = page.locator('dialog.dlg');
  await dlg.getByLabel('시작일').fill(from1);
  await dlg.getByLabel('종료일').fill(to1);
  await dlg.getByRole('button', { name: '저장' }).click();
  await dlg.waitFor({ state: 'detached' });
  await page.getByText(`조사기간 ${shortDate(from1)} ~ ${shortDate(to1)} · 남은 6일`).waitFor(); // 오늘 포함 6일(-0~+5)
  await page.locator('.list-area').waitFor(); // 지워지지 않았다
  await page.locator('.map-panel').waitFor();

  // 시작 전(API로 바꾸고 새로고침 — 날짜 분기만 본다)
  const from2 = addDays(today, 3);
  const to2 = addDays(today, 10);
  await setPeriod(page.request, token, cityId, from2, to2);
  await page.reload();
  await page.getByText(`조사기간 ${shortDate(from2)} ~ ${shortDate(to2)} · 시작 전 · 3일 뒤 시작`).waitFor();

  // 종료됨
  const from3 = addDays(today, -10);
  const to3 = addDays(today, -1);
  await setPeriod(page.request, token, cityId, from3, to3);
  await page.reload();
  await page.getByText(`조사기간 ${shortDate(from3)} ~ ${shortDate(to3)} · 종료됨`).waitFor();

  // 해제
  await openPeriod(page);
  await page.locator('dialog.dlg').getByRole('button', { name: '해제' }).click();
  await page.locator('dialog.dlg').waitFor({ state: 'detached' });
  await page.getByText('조사기간 미설정').waitFor();
  await shots(page, '20b-period');
});

// 리뷰 fix round 1: 대화상자가 열려 있는 동안 배경 새로고침(탭 전환 복귀 등, visibilitychange)이 main.js의
// current를 새 객체로 바꿔도, 저장이 그 시점의 current를 정확히 반영해야 한다(예전 버전은 연 시점의 dash를
// 직접 고쳐서 고아가 됐고, 배분 화면은 페이지를 새로고침하기 전까지 옛 조사기간을 계속 썼다).
scenario('period_dialog_refreshes_current_after_background_update', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await setPeriod(page.request, token, cityId, null, null);

  await login(page, '배준호', '0000');
  await openPeriod(page);
  const dlg = page.locator('dialog.dlg');
  await dlg.waitFor();

  // 대화상자를 연 채로 배경 새로고침을 흉내 낸다 — main.js가 startPolling()에서 단 visibilitychange
  // 리스너는 document.visibilityState === 'visible'만 보므로, 테스트 페이지가 실제로 보이는 상태라면
  // 이벤트를 쏘는 것만으로 main.js의 refresh()가 돈다(current가 새 객체로 바뀐다).
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));

  const from = addDays(today, 1);
  const to = addDays(today, 15);
  await dlg.getByLabel('시작일').fill(from);
  await dlg.getByLabel('종료일').fill(to);
  await dlg.getByRole('button', { name: '저장' }).click();
  await dlg.waitFor({ state: 'detached' });
  await page.getByText(`조사기간 ${shortDate(from)} ~ ${shortDate(to)} · 시작 전 · 1일 뒤 시작`).waitFor();

  // 새로고침 없이 배분 화면을 열어 새 조사기간이 바로 반영됐는지 본다(기본값과 범위 밖 막기 둘 다).
  const assignDlg = await openAssignDialog(page);
  const rowLee = assignDlg.locator('.assign-row', { hasText: '이광수' }); // assign_defaults 없음 → 도시 조사기간이 기본값
  await rowLee.waitFor();
  assert.deepEqual(await chipSpan(rowLee), [from, to]);
  // 49차: 새 조사기간 밖 날은 달력에서 못 고른다(범위 밖 막기)
  await calPick(rowLee);
  await calShow(assignDlg, from);
  assert.equal(await assignDlg.locator('.rangecal-day:not([disabled])').evaluateAll((bs, [f, t]) => bs.length > 0 && bs.every((b) => b.dataset.day >= f && b.dataset.day <= t), [from, to]), true);

  await assignDlg.getByRole('button', { name: '닫기' }).click();
  await setPeriod(page.request, token, cityId, null, null);
});

scenario('assign_defaults_from_city_period', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  const from = addDays(today, -3); // 이미 지난 시작일 — max(오늘, from) = 오늘이어야
  const to = addDays(today, 20);
  await setPeriod(page.request, token, cityId, from, to);
  // 이 시나리오 전용 대상 바운더리로 김봉근만 확정해 assign_defaults를 스스로 만든다(다른 시나리오의 뒷정리
  // 순서에 기대지 않는다 — 파일 상단 격리 규칙). 이광수는 건드리지 않아 assign_defaults가 없는 채로 남는다.
  // 확정 날짜는 도시 조사기간 안쪽이어야 한다(안 그러면 이번 작업의 새 입력 오류에 막힌다) — 도시 기간의
  // 기본값(오늘~to)과는 다른 값을 써서 "assign_defaults가 우선"임을 구분해서 본다.
  await excludeSeedBoundaries(page.request, token, cityId);
  await addTargetBoundaries(page.request, token, cityId, [{ bid: 'PD_SETUP', length_m: 10000 }]);
  const setupFrom = addDays(today, 2);
  const setupTo = addDays(today, 8);

  await login(page, '배준호', '0000');
  let dlg = await openAssignDialog(page);
  const setupRow = dlg.locator('.assign-row', { hasText: '김봉근' });
  await calSet(setupRow, [setupFrom, setupTo]);
  await dlg.locator('.assign-row', { hasText: '이광수' }).locator('.assign-include').uncheck();
  await dlg.locator('.assign-row', { hasText: '배준호' }).locator('.assign-include').uncheck();
  await dlg.getByRole('button', { name: '미리보기' }).click();
  await dlg.getByRole('button', { name: '확정' }).click();
  await dlg.waitFor({ state: 'detached' });

  // 다시 열어 확인: 이광수(assign_defaults 없음) → 도시 조사기간. 김봉근(assign_defaults 있음) → 그 값이 우선.
  dlg = await openAssignDialog(page);
  const rowLee = dlg.locator('.assign-row', { hasText: '이광수' });
  await rowLee.waitFor();
  assert.deepEqual(await chipSpan(rowLee), [today, to]);

  const rowKim = dlg.locator('.assign-row', { hasText: '김봉근' });
  assert.deepEqual(await chipSpan(rowKim), [setupFrom, setupTo]);

  await dlg.getByRole('button', { name: '닫기' }).click();
  await setPeriod(page.request, token, cityId, null, null);
});

scenario('assign_outside_period_blocked', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  const from = today;
  const to = addDays(today, 10);
  await setPeriod(page.request, token, cityId, from, to);

  await login(page, '배준호', '0000');
  const dlg = await openAssignDialog(page);
  const row = dlg.locator('.assign-row', { hasText: '배준호' });
  // 49차: 조사기간 밖(오늘 앞·종료일 뒤) 날은 달력에서 못 고른다 — 끝 날 너머로 끌어도 구간은 종료일까지
  await calPick(row);
  const last = await calShow(dlg, to);
  assert.equal(await dlg.locator('.rangecal-day:not([disabled])').evaluateAll((bs, [f, t]) => bs.every((b) => b.dataset.day >= f && b.dataset.day <= t), [from, to]), true);
  assert.equal(await dlg.locator('.rangecal-day[disabled]').count() > 0, true);
  const over = dlg.locator(`.rangecal-day[data-day="${addDays(to, 1)}"]`);
  if (await over.count()) assert.equal(await over.isDisabled(), true);
  await calDrag(dlg, from, to);
  await last.waitFor();
  await dlg.locator('.assign-row', { hasText: '김봉근' }).locator('.assign-include').uncheck();
  await dlg.locator('.assign-row', { hasText: '이광수' }).locator('.assign-include').uncheck();
  assert.deepEqual(await chipSpan(row), [from, to]);
  assert.equal(await dlg.getByText(/밖입니다/).count(), 0);

  await dlg.getByRole('button', { name: '닫기' }).click();
  await setPeriod(page.request, token, cityId, null, null);
});

// ---- 종류별 배분 기간 + 겹치면 메인도로 우선(사용자 2026-11-04) ----
// 일·월 아닌 날 수(제외요일 기본값 = 일·월)
function tueToSat(from, to) {
  let n = 0;
  for (let d = from; d <= to; d = addDays(d, 1)) if (![0, 1].includes(new Date(`${d}T00:00:00Z`).getUTCDay())) n++;
  return n;
}

scenario('kind_period_main_blocks_alley_days', withSunMon(async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  const from = today;
  const to = addDays(today, 20);
  const mainFrom = addDays(today, 1);
  const mainTo = addDays(today, 10);
  await excludeSeedBoundaries(page.request, token, cityId);
  await setManualDone(page.request, token, cityId, MAIN_BIDS[1], false); // 메인 대상 1칸
  await setAssignee(page.request, token, cityId, MAIN_BIDS[1], null);
  await addTargetBoundaries(page.request, token, cityId, [{ bid: 'KP_A1', length_m: 20000 }]);

  // 13차: [도시 설정]의 조사기간은 하나(메인도로·골목길 함께)
  await login(page, '배준호', '0000');
  await openPeriod(page);
  let dlg = page.locator('dialog.dlg', { hasText: '조사기간' });
  await dlg.getByLabel('시작일').fill(from);
  await dlg.getByLabel('종료일').fill(to);
  await dlg.getByRole('button', { name: '저장' }).click();
  await dlg.waitFor({ state: 'detached' });
  // 저장 뒤 대시보드 다시 받기(REFRESH_EVENT)가 끝나 머리줄이 새 값으로 다시 그려진 다음에 — 그 전에 열면 [도시 설정]이 옛 값(미설정)
  await page.getByText(`조사기간 ${shortDate(from)} ~ ${shortDate(to)}`).waitFor();
  await page.locator('.page-head').getByRole('button', { name: '도시 설정' }).click();
  await page.locator('dialog.dlg .period-line').getByText(`메인도로·골목길 · ${shortDate(from)} ~ ${shortDate(to)}`).waitFor();
  assert.equal(await page.locator('dialog.dlg .period-kind').count(), 0); // 종류별 줄 없음
  await page.locator('dialog.dlg').getByRole('button', { name: '닫기' }).click();

  // 메인도로만: 기본 기간 = 같은 조사기간, 김봉근만 확정
  await page.locator('.assign-bar').getByRole('button', { name: '구역 자동 배분' }).click();
  dlg = page.locator('dialog.dlg');
  await pickMode(dlg, '메인도로만');
  const leeMain = dlg.locator('.assign-row', { hasText: '이광수' });
  assert.equal((await chipSpan(leeMain))[1], to);
  const kimMain = dlg.locator('.assign-row', { hasText: '김봉근' });
  await calSet(kimMain, [mainFrom, mainTo]);
  assert.equal(await kimMain.locator('.assign-main-off').textContent(), ''); // 메인은 안 막힘
  await leeMain.locator('.assign-include').uncheck();
  await dlg.locator('.assign-row', { hasText: '배준호' }).locator('.assign-include').uncheck();
  await dlg.getByRole('button', { name: '미리보기' }).click();
  await dlg.getByRole('button', { name: '확정' }).click();
  await dlg.waitFor({ state: 'detached' });

  // 골목길(메인은 이제 미배정 없음 → 골목길이 기본): 김봉근은 메인 날이 빠진다, 이광수는 그대로
  await openAssignDialog(page);
  await dlg.getByRole('heading', { name: '구역 자동 배분 · 골목길', exact: true }).waitFor();
  const kim = dlg.locator('.assign-row', { hasText: '김봉근' });
  await calSet(kim, [from, to]);
  // 13차 리뷰 I1: '함께'로 바꾸면 지난 메인 run의 날로 막지 않는다(미리보기 가능)
  await pickMode(dlg, '메인도로+골목길');
  assert.equal(await kim.locator('.assign-main-off').textContent(), '');
  await kim.locator('.assign-day:not([disabled])').first().click(); // 19차: 메인도로 날 하나는 골라야 미리보기
  assert.equal(await dlg.getByRole('button', { name: '미리보기' }).isEnabled(), true);
  await pickMode(dlg, '골목길만');
  const blocked = tueToSat(mainFrom, mainTo);
  const left = tueToSat(from, to) - blocked;
  assert.ok(blocked > 0);
  await kim.getByText(`메인도로 ${blocked}일 제외`).waitFor();
  assert.equal(await kim.locator('.assign-days-count').textContent(), `${left}일`);
  const lee = dlg.locator('.assign-row', { hasText: '이광수' });
  assert.equal(await lee.locator('.assign-main-off').textContent(), '');
  await lee.locator('.assign-include').uncheck();
  await dlg.locator('.assign-row', { hasText: '배준호' }).locator('.assign-include').uncheck();
  await dlg.getByRole('button', { name: '미리보기' }).click();
  await dlg.locator('.assign-week-head').first().waitFor();
  const dayCells = await dlg.locator('.assign-week tbody tr', { hasText: '김봉근' }).locator('td:nth-child(2)').allTextContents();
  assert.equal(dayCells.reduce((s, t) => s + parseInt(t, 10), 0), left); // 미리보기 주차 근무일 합 = 폼의 N일
  await dlg.getByRole('button', { name: '닫기' }).click();

  // 원상복구: 메인 run 되돌리기 · 기간 해제
  await apiCall(page.request, 'assign_undo', { city_id: cityId }, token);
  await setAssignee(page.request, token, cityId, MAIN_BIDS[1], null);
  await setPeriod(page.request, token, cityId, null, null);
}));

// 13차: 메인도로+골목길 함께 배분 — 두 종류 다 배정, 같은 사람 같은 날 겹침 없음, 되돌리기 한 번에 둘 다.
scenario('combined_assign_both_kinds_no_overlap_one_undo', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  const from = addDays(today, 1);
  const to = addDays(today, 41); // 19차 리뷰 I1: 6주 기간
  await excludeSeedBoundaries(page.request, token, cityId);
  await setManualDone(page.request, token, cityId, MAIN_BIDS[1], false);
  await setAssignee(page.request, token, cityId, MAIN_BIDS[1], null);
  await addTargetBoundaries(page.request, token, cityId, [{ bid: 'CB_A1', length_m: 20000 }, { bid: 'CB_A2', length_m: 20000 }]);
  await setPeriod(page.request, token, cityId, from, to);

  await login(page, '배준호', '0000');
  await page.locator('.assign-bar').getByRole('button', { name: '구역 자동 배분' }).click(); // 두 종류 다 미배정이면 함께가 기본
  const dlg = page.locator('dialog.dlg');
  await dlg.getByRole('heading', { name: '구역 자동 배분 · 메인도로+골목길' }).waitFor();
  assert.equal(await dlg.getByRole('radio', { name: '메인도로+골목길', exact: true }).isChecked(), true);
  const kim = dlg.locator('.assign-row', { hasText: '김봉근' });
  assert.equal((await chipSpan(dlg.locator('.assign-row', { hasText: '이광수' })))[1], to); // 지난 배분 없는 사람 = 조사기간
  await calSet(kim, [from, to]);
  await dlg.locator('.assign-row', { hasText: '이광수' }).locator('.assign-include').uncheck();
  await dlg.locator('.assign-row', { hasText: '배준호' }).locator('.assign-include').uncheck();
  // 19차: 메인도로 날을 안 고르면 미리보기 불가 → 김봉근의 2일(2번째·6번째 근무일)을 메인도로로
  await dlg.locator('.dlg-msg', { hasText: '메인도로 날을 정한 사람이 없습니다' }).waitFor();
  assert.equal(await dlg.getByRole('button', { name: '미리보기' }).isDisabled(), true);
  const dayBtns = kim.locator('.assign-day');
  const picked = [await dayBtns.nth(1).getAttribute('data-main-day'), await dayBtns.nth(5).getAttribute('data-main-day')];
  await dayBtns.nth(1).click();
  await dayBtns.nth(5).click();
  assert.equal(await dayBtns.nth(5).getAttribute('aria-pressed'), 'true');
  await kim.locator('.assign-main-count', { hasText: '메인도로 2일' }).waitFor();
  await dlg.getByRole('button', { name: '미리보기' }).click();
  const person = dlg.locator('.assign-people tbody tr[data-name="김봉근"]');
  await person.waitFor();
  const [mainCell, alleyCell, pattern] = await person.locator('td').evaluateAll((tds) => tds.slice(1).map((td) => td.textContent));
  assert.match(pattern, /^\d+주 [메골]+( · \d+주 [메골]+)+$/); // 19차: 주마다 메/골 날짜 배치
  assert.equal((pattern.match(/메/g) ?? []).length, 2);
  assert.match(mainCell, /^1개 · /);
  assert.match(alleyCell, /^2개 · /);
  const datesOf = (t) => t.split(' · ')[2].split(', ');
  assert.deepEqual(datesOf(mainCell), picked.map(shortDate)); // 메인은 고른 2일에만
  assert.deepEqual(datesOf(mainCell).filter((d) => datesOf(alleyCell).includes(d)), []); // 미리보기에서도 겹침 없음
  await dlg.locator('.assign-kind h3', { hasText: '메인도로' }).waitFor();
  await dlg.locator('.assign-kind h3', { hasText: '골목길' }).waitFor();
  await shots(page, '13-assign-both');
  await dlg.getByRole('button', { name: '확정' }).click();
  await dlg.waitFor({ state: 'detached' });

  const toast = page.locator('.assign-toast');
  await toast.getByText('메인도로 1개 · 골목길 2개 배분했습니다').waitFor();
  let dash = await apiCall(page.request, 'dashboard', { city_id: cityId }, token);
  const get = (bid) => dash.boundaries.find((b) => b.bid === bid);
  for (const bid of [MAIN_BIDS[1], 'CB_A1', 'CB_A2']) assert.equal(get(bid).assignee, '김봉근', bid);
  // 서버에 남은 두 run의 김봉근 main_days = 고른 2일(다음에 열면 미리 채움) · 골목길 날과 겹치지 않는다
  const mp = dash.last_assign.main.people.find((p) => p.name === '김봉근');
  assert.deepEqual(mp.main_days, picked);
  assert.deepEqual(dash.last_assign.alley.people.find((p) => p.name === '김봉근').main_days, picked);
  assert.ok(datesOf(alleyCell).every((d) => !picked.map(shortDate).includes(d)), `${alleyCell} / ${picked}`);
  // 다시 열면 고른 날이 미리 눌려 있다
  await page.locator('.assign-bar').getByRole('button', { name: '구역 자동 배분' }).click();
  await page.locator('dialog.dlg').getByRole('radio', { name: '메인도로+골목길', exact: true }).check();
  const again = page.locator('dialog.dlg .assign-row', { hasText: '김봉근' });
  for (const d of picked) assert.equal(await again.locator(`[data-main-day="${d}"]`).getAttribute('aria-pressed'), 'true', d);
  // 리뷰 I1: 함께 모드는 넓은 대화상자 · 900px에서 6주 줄이 사람 목록 안에서 가로로 넘치지 않음 · 주 묶음 앞 "M/D~"
  await page.setViewportSize({ width: 900, height: 900 });
  assert.equal(await page.locator('dialog.dlg.wide').count(), 1);
  assert.match(await again.locator('.assign-main-wk').first().textContent(), /^\d+\/\d+~$/);
  assert.ok(await page.locator('dialog.dlg .assign-rows').evaluate((e) => e.scrollWidth <= e.clientWidth));
  if (process.env.B19_SHOT) await page.locator('dialog.dlg').screenshot({ path: process.env.B19_SHOT });
  // 리뷰 M3: 도우미 버튼을 눌러 다시 그려도 초점이 그 버튼에 남는다
  await again.getByRole('button', { name: '자동(고르게)' }).click();
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.mainAction), 'auto');
  await again.getByRole('button', { name: '모두 지우기' }).click();
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.mainAction), 'clear');
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator('dialog.dlg').getByRole('button', { name: '닫기' }).click();

  await toast.getByRole('button', { name: '되돌리기' }).click();
  await toast.getByText('3개 되돌렸습니다').waitFor();
  dash = await apiCall(page.request, 'dashboard', { city_id: cityId }, token);
  for (const bid of [MAIN_BIDS[1], 'CB_A1', 'CB_A2']) assert.equal(get(bid).assignee, null, bid);

  await setPeriod(page.request, token, cityId, null, null); // 원상복구
});

// 22차(사용자 2026-11-06): 메인도로 바운더리가 없는 도시도 대상 라디오·메인도로 날을 보여 주고 없다고만 알린다.
// 바운더리가 아예 없으면 버튼은 있고 대화상자가 '배분할 바운더리가 없습니다'. 함께 → 메인 run은 건너뛰고 골목길만, 고른 날은 비운다.
scenario('assign_no_main_city_combined_alley_only', async (page) => {
  const token = await adminLogin(page.request);
  const { today } = await cityIdAndToday(page.request, token);
  const name = `골목시${Date.now() % 100000}`;
  const cityId = await newCity(page.request, token, name);
  const from = addDays(today, 1);
  const to = addDays(today, 20);
  await setPeriod(page.request, token, cityId, from, to);

  await login(page, '배준호', '0000');
  await page.locator('.tab', { hasText: name }).click();
  await page.locator('.tab.on', { hasText: name }).waitFor();
  let dlg = await openAssignDialog(page); // 바운더리 0개 — 버튼은 있고 메시지만
  await dlg.locator('.dlg-msg', { hasText: '배분할 바운더리가 없습니다' }).waitFor();
  assert.equal(await dlg.getByRole('button', { name: '미리보기' }).isDisabled(), true);
  await dlg.getByRole('button', { name: '닫기' }).click();

  await addTargetBoundaries(page.request, token, cityId, [{ bid: 'NM_A1', length_m: 20000 }, { bid: 'NM_A2', length_m: 20000 }]);
  await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
  await page.locator('.list-kind .list-table, .list-kind table').getByText('NM_A1').first().waitFor();
  dlg = await openAssignDialog(page);
  await dlg.getByRole('heading', { name: '구역 자동 배분 · 골목길', exact: true }).waitFor(); // 기본 = 골목길(메인 없음)
  for (const m of ['메인도로+골목길', '메인도로만', '골목길만']) assert.equal(await dlg.getByRole('radio', { name: m, exact: true }).isVisible(), true, m);
  await dlg.locator('.assign-note', { hasText: '메인도로 바운더리가 없습니다 — [도시 설정]에서 추가하면 배분됩니다' }).waitFor();
  await pickMode(dlg, '메인도로만');
  await dlg.locator('.dlg-msg', { hasText: '메인도로 바운더리가 없습니다' }).waitFor();
  assert.equal(await dlg.getByRole('button', { name: '미리보기' }).isDisabled(), true);

  await pickMode(dlg, '메인도로+골목길');
  for (const n of ['이광수', '배준호']) await dlg.locator('.assign-row', { hasText: n }).locator('.assign-include').uncheck();
  const kim = dlg.locator('.assign-row', { hasText: '김봉근' });
  await calSet(kim, [from, to]);
  assert.equal(await dlg.getByRole('button', { name: '미리보기' }).isEnabled(), true); // 메인 날 안 골라도 막지 않음
  const day = kim.locator('.assign-day:not([disabled])').nth(1);
  const picked = await day.getAttribute('data-main-day');
  await day.click();
  await kim.locator('.assign-main-count', { hasText: '메인도로 1일' }).waitFor();
  if (process.env.B22_SHOT) await dlg.screenshot({ path: process.env.B22_SHOT });
  await dlg.getByRole('button', { name: '미리보기' }).click();
  await dlg.locator('.assign-note', { hasText: '메인도로 배분할 바운더리가 없어 메인도로 날은 비워 둡니다' }).waitFor();
  const [mainCell, alleyCell] = await dlg.locator('.assign-people tbody tr[data-name="김봉근"] td').evaluateAll((tds) => tds.slice(1, 3).map((td) => td.textContent));
  assert.equal(mainCell, '–');
  assert.match(alleyCell, /^2개 · /);
  assert.ok(!alleyCell.split(' · ')[2].split(', ').includes(shortDate(picked)), alleyCell);
  const sent = [];
  page.on('request', (r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'assign_apply' && sent.push(r.postDataJSON()));
  await dlg.getByRole('button', { name: '확정' }).click();
  await dlg.waitFor({ state: 'detached' });
  const toast = page.locator('.assign-toast');
  await toast.getByText('2개 배분했습니다').waitFor();
  assert.equal(sent.length, 1); // 골목길 run 하나만
  const dash = await apiCall(page.request, 'dashboard', { city_id: cityId }, token);
  assert.equal(dash.last_assign.main, null);
  assert.deepEqual(dash.last_assign.alley.people.find((p) => p.name === '김봉근').main_days, [picked]);
  for (const bid of ['NM_A1', 'NM_A2']) assert.equal(dash.boundaries.find((b) => b.bid === bid).assignee, '김봉근', bid);
  await toast.getByRole('button', { name: '되돌리기' }).click();
  await toast.getByText('2개 되돌렸습니다').waitFor();

  await apiCall(page.request, 'city_delete', { city_id: cityId, confirm_name: name, trash_drive: false }, token);
});

// 13차 리뷰 M1: 골목길 run이 서버엔 들어갔는데 응답을 못 받으면(시간 초과·끊김) 메인 되돌리기는 stale —
// '메인도로만 배분됐습니다' 같은 틀린 토스트 대신 '결과를 확인하지 못했습니다'와 새로고침.
scenario('combined_assign_alley_response_lost', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await excludeSeedBoundaries(page.request, token, cityId);
  await setManualDone(page.request, token, cityId, MAIN_BIDS[1], false);
  await setAssignee(page.request, token, cityId, MAIN_BIDS[1], null);
  await addTargetBoundaries(page.request, token, cityId, [{ bid: 'CL_A1', length_m: 20000 }]);
  await setPeriod(page.request, token, cityId, addDays(today, 1), addDays(today, 27));

  await login(page, '배준호', '0000');
  await page.route('**/api', async (route) => {
    const body = jsonBody(route.request());
    if (body.action === 'assign_apply' && body.items.some((it) => it.bid === 'CL_A1')) {
      await route.fetch(); // 서버엔 들어간다
      await route.abort('timedout'); // 응답만 잃는다
      return;
    }
    await route.continue();
  });
  await page.locator('.assign-bar').getByRole('button', { name: '구역 자동 배분' }).click();
  const dlg = page.locator('dialog.dlg');
  await dlg.getByRole('heading', { name: '구역 자동 배분 · 메인도로+골목길' }).waitFor();
  await dlg.locator('.assign-row', { hasText: '이광수' }).locator('.assign-include').uncheck();
  await dlg.locator('.assign-row', { hasText: '배준호' }).locator('.assign-include').uncheck();
  await dlg.locator('.assign-row', { hasText: '김봉근' }).locator('.assign-day:not([disabled])').first().click(); // 19차: 메인도로 날
  await dlg.getByRole('button', { name: '미리보기' }).click();
  await dlg.getByRole('button', { name: '확정' }).click();
  await dlg.waitFor({ state: 'detached' });
  const toast = page.locator('.assign-toast');
  await toast.getByText('결과를 확인하지 못했습니다 — 새로고침해 확인하세요').waitFor();
  assert.equal(await toast.getByRole('button', { name: '되돌리기' }).count(), 0);
  await page.unroute('**/api');

  const dash = await apiCall(page.request, 'dashboard', { city_id: cityId }, token);
  const who = (bid) => dash.boundaries.find((b) => b.bid === bid).assignee;
  assert.equal(who('CL_A1'), '김봉근'); // 실제로는 둘 다 들어갔다
  assert.equal(who(MAIN_BIDS[1]), '김봉근');
  await apiCall(page.request, 'assign_undo', { city_id: cityId }, token); // 원상복구: 골목 → 메인
  await apiCall(page.request, 'assign_undo', { city_id: cityId }, token);
  await setPeriod(page.request, token, cityId, null, null);
});

// 리뷰 I1: 토스트의 되돌리기는 자기 run만 — 메인 → 골목 순으로 배분한 뒤 골목 토스트를 연타해도 메인 배분은 그대로.
scenario('kind_period_undo_alley_only', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await setPeriod(page.request, token, cityId, null, null);
  await excludeSeedBoundaries(page.request, token, cityId);
  await setManualDone(page.request, token, cityId, MAIN_BIDS[1], false);
  await setAssignee(page.request, token, cityId, MAIN_BIDS[1], null);
  await addTargetBoundaries(page.request, token, cityId, [{ bid: 'KP_U1', length_m: 10000 }]);

  await login(page, '배준호', '0000');
  const assignKim = async (card, from, to) => {
    await page.locator('.assign-bar').getByRole('button', { name: '구역 자동 배분' }).click();
    const dlg = page.locator('dialog.dlg');
    await pickMode(dlg, card === '.list-main' ? '메인도로만' : '골목길만');
    const kim = dlg.locator('.assign-row', { hasText: '김봉근' });
    await calSet(kim, [from, to]);
    await dlg.locator('.assign-row', { hasText: '이광수' }).locator('.assign-include').uncheck();
    await dlg.locator('.assign-row', { hasText: '배준호' }).locator('.assign-include').uncheck();
    await dlg.getByRole('button', { name: '미리보기' }).click();
    await dlg.getByRole('button', { name: '확정' }).click();
    await dlg.waitFor({ state: 'detached' });
  };
  await assignKim('.list-main', '2026-12-01', '2026-12-05');
  await assignKim('.list', '2026-12-08', '2026-12-12');
  const toast = page.locator('.assign-bar .assign-toast');
  await toast.getByText('1개 배분했습니다').waitFor();

  await toast.getByRole('button', { name: '되돌리기' }).dblclick(); // 연타
  await toast.getByText('1개 되돌렸습니다').waitFor();
  const dash = await apiCall(page.request, 'dashboard', { city_id: cityId }, token);
  const who = (bid) => dash.boundaries.find((b) => b.bid === bid).assignee;
  assert.equal(who('KP_U1'), null);
  assert.equal(who(MAIN_BIDS[1]), '김봉근'); // 메인 배분은 그대로
  assert.notEqual(dash.last_assign.main, null);

  await apiCall(page.request, 'assign_undo', { city_id: cityId }, token); // 원상복구
  await setAssignee(page.request, token, cityId, MAIN_BIDS[1], null);
});

// ---- Task 21 ----
scenario('add_user_then_login', async (page) => {
  await login(page, '배준호', '0000');
  await sideClick(page, '사용자 관리');
  const dlg = page.locator('dialog.dlg');

  // Cloudflare WAF가 요청 바디의 "is_admin":false를 403으로 막는다 — 화면이 실제로 'admin' 필드로 보내는지
  // (그리고 'is_admin'은 절대 안 보내는지) 여기서 실제 요청 바디를 가로채 확인한다.
  let userSaveBody;
  await page.route('**/api', async (route) => {
    const body = jsonBody(route.request());
    if (body.action === 'user_save' && body.name === '새사람') userSaveBody = body;
    await route.continue();
  });

  await dlg.getByLabel('이름', { exact: true }).fill('새사람'); // 줄마다 [이름 바꾸기](aria-label '… 이름 바꾸기')와 구분
  await dlg.getByLabel('PIN (숫자 1~6자리)').fill('2468');
  await dlg.getByLabel('PIN 확인').fill('2468');
  await dlg.getByRole('button', { name: '추가' }).click();
  await dlg.locator('tbody tr', { hasText: '새사람' }).waitFor();
  assert.ok(userSaveBody, 'user_save 요청을 못 잡음');
  assert.equal('is_admin' in userSaveBody, false, 'is_admin 필드는 Cloudflare WAF가 요청 바디에서 403으로 막는다');
  assert.equal(userSaveBody.admin, false);
  await shots(page, '21-users');
  await dlg.getByRole('button', { name: '닫기' }).click();
  await dlg.waitFor({ state: 'detached' });

  await logout(page);
  await login(page, '새사람', '2468'); // 방금 추가한 사람으로 바로 로그인돼야 한다
  await page.locator('#app-header .who-name', { hasText: '새사람' }).waitFor({ state: 'attached' }); // 41차: 좁은 폭에선 이름이 서랍 안
});

// 6차 A: 소유자는 숨은 admin(예전 owner_self_demote_message는 소유자 = 배준호였다) — [사용자 관리]에 자기 줄이 없어
// '소유자 본인 행 체크 막기'는 화면에서 더는 볼 수 없다(소유자 행 forbidden 규칙은 TS 테스트가 본다). 대신 소유자라서
// 배준호(이제 소유자 아닌 관리자)의 관리자 칸을 켜고 끌 수 있는지 본다.
scenario('admin_owner_hidden_from_users_dialog', async (page) => {
  await loginAdmin(page);
  await page.locator('#app-header').getByText('admin', { exact: true }).waitFor();
  await page.locator('#app-header').getByRole('button', { name: '내 PIN 바꾸기' }).waitFor(); // 자기 줄이 없어 PIN은 여기서
  await sideClick(page, '사용자 관리');
  const dlg = page.locator('dialog.dlg');
  const row = dlg.locator('tbody tr', { hasText: '배준호' });
  await row.waitFor();
  const firstCells = await dlg.locator('tbody tr td:first-child').allTextContents();
  assert.equal(firstCells.some((t) => t.startsWith('admin')), false, '[사용자 관리]에 admin 없음');
  assert.equal(await row.getByRole('checkbox', { name: '배준호 관리자' }).isDisabled(), false);
  await dlg.getByRole('button', { name: '닫기' }).click();
});

// 리뷰 fix round 1: 체크 하나를 누르면 그 자리에서 바로 저장 호출이 나가는데, 응답 전까지는 아직
// 바뀌지 않은 row로 다시 그려서 막 클릭한 체크가 잠깐 옛 값으로 되돌아가 보였다(disabled=true인 채로도) —
// user_save만 일부러 늦춰 그 순간을 잡는다. 충돌 없는 사람(새로 만든, 관리자 아님)의 조사자 체크로 확인.
scenario('checkbox_save_shows_pending_value_while_saving', async (page) => {
  const token = await adminLogin(page.request);
  await apiCall(page.request, 'user_save', { name: '느린사람', admin: false, is_surveyor: false, active: true, pin: '1357' }, token);

  await page.route('**/api', async (route) => {
    const body = jsonBody(route.request());
    if (body.action === 'user_save') await new Promise((r) => setTimeout(r, 1200)); // 이 action만 늦춘다
    await route.continue();
  });

  await login(page, '배준호', '0000');
  await sideClick(page, '사용자 관리');
  const dlg = page.locator('dialog.dlg');
  const row = dlg.locator('tbody tr', { hasText: '느린사람' });
  await row.waitFor();
  // 37차: 조사자 칸은 역할 고르기가 됐다 — 같은 저장 중 동작을 '사용 중' 체크로 본다
  const surveyorCheck = row.getByRole('checkbox', { name: '느린사람 사용 중' });
  assert.equal(await surveyorCheck.isChecked(), true);

  await surveyorCheck.click();
  await page.waitForTimeout(300); // 응답(1200ms 지연) 전 — 이 사이에 옛 값(true)으로 보이면 안 된다
  assert.equal(await surveyorCheck.isChecked(), false);
  assert.equal(await surveyorCheck.isDisabled(), true);

  await page.waitForFunction(() => {
    const input = document.querySelector('dialog.dlg input[aria-label="느린사람 사용 중"]');
    return input != null && !input.disabled;
  });
  assert.equal(await surveyorCheck.isChecked(), false); // 응답 뒤에도 바뀐 값 그대로

  await dlg.getByRole('button', { name: '닫기' }).click();
});

// 브리프의 세 시나리오엔 없지만, 본인 PIN 변경이 토큰을 끝내고 로그인 화면으로 보내는 로직은 분기가 있는
// 비trivial한 동작이라 하나는 돌려본다(ponytail 원칙) — 바뀐 뒤 토큰이 끝나는 걸 REFRESH_EVENT가 쏜
// dashboard 호출의 401로 main.js가 알아채 로그인 화면으로 보내고, 새 PIN으로 다시 들어갈 수 있는지까지.
scenario('self_pin_change_forces_relogin', async (page) => {
  await login(page, '배준호', '0000');
  await sideClick(page, '사용자 관리');
  const dlg = page.locator('dialog.dlg');
  const row = dlg.locator('tbody tr', { hasText: '배준호' });
  await row.waitFor();
  await row.getByRole('button', { name: 'PIN 바꾸기' }).click();
  await row.getByLabel('배준호 새 PIN', { exact: true }).fill('5555'); // exact 없으면 '…확인' 라벨도 걸린다
  await row.getByLabel('배준호 새 PIN 확인').fill('5555');
  await row.getByRole('button', { name: '확인' }).click();

  await dlg.getByText('PIN이 바뀌어 다시 로그인합니다').waitFor();
  await page.getByLabel('이름').waitFor(); // main.js가 401을 받아 뒤에서 로그인 화면으로 바꿔 둔다

  await dlg.getByRole('button', { name: '닫기' }).click();
  await login(page, '배준호', '5555'); // 새 PIN으로 다시 들어갈 수 있어야 한다
  await page.locator('#app-header .who-name', { hasText: '배준호' }).waitFor({ state: 'attached' });

  // 뒤에 오는 다른 시나리오들은 여전히 배준호/0000으로 로그인한다(파일 상단 격리 규칙) — 되돌려 둔다.
  const token = await page.evaluate(() => localStorage.getItem('ksa_token'));
  await apiCall(page.request, 'user_set_pin', { name: '배준호', pin: '0000' }, token);
});

scenario('deadline_change_shows', async (page) => {
  await login(page, '배준호', '0000');
  await sideClick(page, '설정'); // [도시 설정]과 구분
  const dlg = page.locator('dialog.dlg');
  await dlg.getByLabel('마감 시각').fill('18:30');
  await dlg.getByRole('button', { name: '저장', exact: true }).click();
  await dlg.waitFor({ state: 'detached' });

  await page.getByText('마감 18:30').waitFor(); // main.js가 REFRESH_EVENT로 대시보드를 다시 불러온다
});

// 15차(사용자 2026-11-05 "시간 마감되어도 업로드 버튼은 없애지 마"): 마감 시각이 지나고 도시 조사기간도 끝났어도 조사자 화면에
// [조사DB 올리기]가 그대로 있고 누르면 exe 화면이 열린다. 제출 뒤 [조사DB 수정]도 같다. exe는 context.route로 '켜짐'(9차와 같이).
scenario('upload_button_kept_after_deadline_and_period_end', async (page) => {
  await page.context().route('http://127.0.0.1:47615/**', (route) => {
    const req = route.request();
    if (req.url().endsWith('/api/ping')) {
      return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': req.headers().origin ?? '*' }, body: '{"app":"ksa-uploader"}' });
    }
    return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: '<title>KSA 업로더</title>가짜 exe' });
  });
  const token = await adminLogin(page.request);
  const before = await apiCall(page.request, 'dashboard', {}, token);
  const { city_id: cityId, today } = before;
  await apiCall(page.request, 'settings_set', { key: 'deadline', value: '00:00' }, token); // 오늘 마감은 이미 지났다
  await setPeriod(page.request, token, cityId, addDays(today, -20), addDays(today, -1)); // 어제로 끝난 조사기간
  try {
    await resetSubmission(page.request, '배준호');
    await login(page, '배준호', '0000');
    const box = page.locator('.today');
    await box.getByText('마감 00:00').waitFor();
    await page.getByText('종료됨').waitFor();
    const up = box.getByRole('link', { name: '조사DB 올리기' });
    await up.waitFor();
    const [exe] = await Promise.all([page.context().waitForEvent('page'), up.click()]);
    await exe.waitForLoadState();
    assert.equal(await exe.title(), 'KSA 업로더');
    await exe.close();
    await markDone(page.request, '배준호', '0000'); // 제출 뒤
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
    const edit = box.getByRole('link', { name: '조사DB 수정' });
    await edit.waitFor();
    const [exe2] = await Promise.all([page.context().waitForEvent('page'), edit.click()]);
    await exe2.waitForLoadState();
    assert.equal(await exe2.title(), 'KSA 업로더');
  } finally {
    // 원래대로: 마감(마이그레이션이 늘 값을 넣어 null은 없다 — API도 HH:MM만 받는다)·기간·배준호 제출 상태
    if (before.deadline != null) await apiCall(page.request, 'settings_set', { key: 'deadline', value: before.deadline }, token);
    await setPeriod(page.request, token, cityId, before.period_from, before.period_to);
    const mine = before.submissions.find((x) => x.name === '배준호');
    if (!mine) await resetSubmission(page.request, '배준호');
    else if (mine.state !== '완료') await markDone(page.request, '배준호', '0000'); // '없음'으로(완료였으면 markDone이 이미 같은 결과가 아님 — 시드엔 없음)
  }
});

// 15차(속도): 긴 표(행 > 150)는 보이는 데만 그린다 — 스크롤하면 그 행이, 지도에서 고르면 그 행까지 스크롤해 그려진다.
// 같은 값의 60초 새로고침은 리스트·지도를 다시 안 그린다(그린 표가 그대로). 시간 숫자는 기록만(느슨하게).
scenario('long_list_windowed_and_refresh_skips_same_data', async (page) => {
  const token = await adminLogin(page.request);
  // 계산이 대기 중이면 같은 값이어도 다시 그린다(fix round 1 I2) — 다른 시나리오가 남긴 queued run을 끝난 run으로 덮는다.
  await apiCall(page.request, '__test_add_run', { day: (await cityIdAndToday(page.request, token)).today, status: 'ok' });
  const name = '긴표시';
  const cityId = await newCity(page.request, token, name);
  try {
    const sq = (k) => {
      const x = 46.5 + (k % 20) * 0.004, y = 24.5 + Math.floor(k / 20) * 0.004;
      return [[[x, y], [x + 0.003, y], [x + 0.003, y + 0.003], [x, y + 0.003], [x, y]]];
    };
    const rows = Array.from({ length: 400 }, (_, k) => ({ bid: `ZD_${String(k).padStart(4, '0')}`, polygon: sq(k), link_count: 1, length_m: 1000 }));
    for (let i = 0; i < rows.length; i += 200) await apiCall(page.request, 'boundaries_upsert', { city_id: cityId, rows: rows.slice(i, i + 200) }, token);
    await login(page, '배준호', '0000');
    await page.locator('.today').waitFor();
    const t0 = Date.now();
    await page.goto(`${BASE}#city=${cityId}`);
    await page.reload();
    const list = page.locator('.list-kind.list');
    await list.getByText('400개 중 400개').waitFor({ timeout: 15_000 });
    await list.locator('tr[data-bid="ZD_0000"]').waitFor();
    console.log(`     (400행 도시 첫 표 ${Date.now() - t0} ms)`);
    const drawn = await list.locator('tbody tr[data-bid]').count();
    assert.ok(drawn < 100, `그린 행 ${drawn}`);
    assert.equal(await list.locator('tr[data-bid="ZD_0399"]').count(), 0);
    // select를 바꿔(포커스가 그 행에 남는다) 저장한 뒤 맨 아래로 스크롤 → 마지막 행이 그려진다(fix round 2 N1: 포커스로 창이 멈추지 않음)
    const savedSel = page.waitForResponse((r) => r.url().endsWith('/api') && r.request().postDataJSON()?.action === 'set_assignee');
    await list.locator('#assignee-ZD_0001').selectOption('김봉근');
    await savedSel;
    await page.waitForFunction(() => !document.querySelector('.list-kind .saving'));
    await list.locator('#assignee-ZD_0001').focus(); // 바꾼 뒤 그 칸에 포커스가 남은 상태(클릭·Tab)
    await list.locator('#date-ZD_0002-end').focus(); // 값 그대로인 날짜 칸 포커스도 창을 안 멈춘다
    await list.locator('.scroll').evaluate((sc) => (sc.scrollTop = sc.scrollHeight));
    await list.locator('tr[data-bid="ZD_0399"]').waitFor();
    // 사용자: 지도에서 누르면 표는 안 움직인다(스크롤 그대로) — 안 그린 행이면 강조할 것도 없다
    const top0 = await list.locator('.scroll').evaluate((sc) => sc.scrollTop);
    const page0 = await page.evaluate(() => scrollY);
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('boundary:focus', { detail: { bid: 'ZD_0200', from: 'map' } })));
    await page.waitForTimeout(150);
    assert.equal(await list.locator('.scroll').evaluate((sc) => sc.scrollTop), top0, '지도 누르기에 표가 스크롤됨');
    assert.equal(await page.evaluate(() => scrollY), page0, '지도 누르기에 화면이 움직임');
    // 행 클릭 길(from 없음) → 안 그린 행이면 그 행까지 그려 강조(15차)
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('boundary:focus', { detail: { bid: 'ZD_0200' } })));
    await list.locator('tr.selected[data-bid="ZD_0200"]').waitFor();
    // 같은 값 새로고침 → 표를 다시 안 만든다
    await list.locator('table').evaluate((t) => (t.dataset.mark = '1'));
    const refreshed = page.waitForResponse((r) => r.url().endsWith('/api') && r.request().postDataJSON()?.action === 'dashboard');
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); // 67차: dashboard:refresh는 강제 새로고침 — 60초·화면 복귀 경로(같은 값이면 안 그림)는 visibilitychange로
    await refreshed;
    await page.waitForTimeout(300);
    assert.equal(await list.locator('table[data-mark="1"]').count(), 1, '같은 값인데 다시 그림');
    // 값이 바뀌면(배정) 다시 그린다 — 스크롤 위치의 행이 그대로 보인다
    await apiCall(page.request, 'set_assignee', { city_id: cityId, bid: 'ZD_0200', name: '김봉근' }, token);
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
    await list.locator('table:not([data-mark])').waitFor();
    assert.equal(await list.locator('#assignee-ZD_0200').inputValue(), '김봉근');
  } finally {
    await apiCall(page.request, 'city_delete', { city_id: cityId, confirm_name: name, trash_drive: false }, token);
  }
});

// 15차 fix round 1(I1): 내가 바꾼 값을 다른 관리자가 되돌리면 다음 새로고침에 보인다(서버 값이 지금 화면과 다르면 다시 그린다).
scenario('refresh_shows_revert_after_my_edit', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId); // ZD_001 = 김봉근
  try {
    await login(page, '배준호', '0000');
    const sel = page.locator('#assignee-ZD_001');
    await sel.waitFor();
    const saved = page.waitForResponse((r) => r.url().endsWith('/api') && r.request().postDataJSON()?.action === 'set_assignee');
    await sel.selectOption('배준호');
    await saved;
    await page.waitForFunction(() => document.querySelector('#assignee-ZD_001')?.value === '배준호');
    await setAssignee(page.request, token, cityId, 'ZD_001', '김봉근'); // 다른 관리자가 되돌림
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
    await page.waitForFunction(() => document.querySelector('#assignee-ZD_001')?.value === '김봉근');
  } finally {
    await resetBoundaries(page.request, token, cityId);
  }
});

// 15차 fix round 1(I2): 멈춘 계산(queued) — 데이터가 그대로여도 30분이 지나면 새로고침이 안내·[다시 계산]을 다시 켠다.
scenario('stale_run_notice_follows_clock', async (page) => {
  const { today } = await cityIdAndToday(page.request, await adminLogin(page.request));
  await page.clock.install();
  await apiCall(page.request, '__test_add_run', { day: today, status: 'queued', age_min: 0 });
  try {
    await login(page, '배준호', '0000');
    const sec = page.locator('.done-today');
    await sec.locator('.run-line', { hasText: '계산 중…' }).waitFor();
    assert.equal(await sec.getByRole('button', { name: '다시 계산' }).isDisabled(), true);
    await page.clock.fastForward('31:00');
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
    await sec.getByText(STALE_TEXT).waitFor();
    assert.equal(await sec.getByRole('button', { name: '다시 계산' }).isDisabled(), false);
  } finally {
    await apiCall(page.request, '__test_add_run', { day: today, status: 'ok' });
  }
});

// 15차 fix round 1(I3): 처음 txt 목록을 못 받아도 같은 값 새로고침에서 다시 받아 [내려받기]가 켜진다.
scenario('txt_list_retried_on_same_data_refresh', async (page) => {
  let failed = false;
  await page.route('**/api', (route) => {
    if (!failed && route.request().postDataJSON()?.action === 'txt_files') {
      failed = true;
      return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"internal"}' });
    }
    return route.continue();
  });
  await page.clock.install();
  await login(page, '배준호', '0000');
  await page.waitForFunction(() => document.querySelector('.list tr[data-bid="ZD_001"] td.bid')?.title === 'txt 목록을 불러오지 못했습니다');
  await page.clock.fastForward('01:05');
  await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
  await waitDlReady(page, 'ZD_001');
});

// ---- Task 25(도시 수정·삭제) ----
// 시나리오마다 자기 도시를 API로 새로 만든다(테스트시는 다른 시나리오가 쓰므로 건드리지 않는다).
async function newCity(request, token, name) {
  const { id } = await apiCall(request, 'city_create', { name }, token);
  return id;
}
// 51차: [골목길 연장 다시 계산]을 저장하는 시나리오가 공유 도시를 바꾸지 않게 — 시작 때 찍은 골목 바운더리(snap)의 연장·링크 수로 되돌리고
// rk4_length_m은 시드처럼 null(행에서 빼면 서버가 null로 쓴다). 그 사이 지운 bid는 건너뛴다.
async function restoreAlley(request, cityId, token, snap) {
  const now = new Set((await apiCall(request, 'dashboard', { city_id: cityId, polygons: false }, token)).boundaries.map((b) => b.bid));
  const rows = snap.filter((b) => b.kind !== 'main' && now.has(b.bid) && b.polygon?.length)
    .map(({ bid, polygon, link_count, length_m }) => ({ bid, polygon, link_count, length_m }));
  if (rows.length) await apiCall(request, 'boundaries_upsert', { city_id: cityId, rows }, token);
}

async function openCitySettings(page, cityId, query = '') {
  await login(page, '배준호', '0000');
  await page.locator('.page-head').waitFor(); // 로그인 응답 전에 goto하면 login 요청이 끊겨 로그인 화면으로 돌아간다(간헐)
  // 해시만 바뀌는 goto는 문서를 다시 안 읽는다(main.js는 hashchange를 안 본다) — 로그인 직후 첫 dashboard가 해시보다 먼저
  // 나가면 앞 도시로 열려 간헐 실패했다. 다시 읽고 그 도시 dashboard가 온 뒤에 [도시 설정].
  await page.goto(`${BASE}${query}#city=${cityId}`);
  const loaded = page.waitForResponse((r) => r.url().endsWith('/api') && r.request().postDataJSON()?.action === 'dashboard' && r.request().postDataJSON()?.city_id === cityId, { timeout: 20_000 });
  await page.reload();
  await loaded;
  await page.locator('.page-head').getByRole('button', { name: '도시 설정' }).click();
  const dlg = page.locator('dialog.dlg');
  await dlg.waitFor();
  return dlg;
}

// Plan 4 T4 리뷰 M3·I1: 기존 도시(바운더리 그대로)에 [도시 설정] → KSA 도로망만 올리기. 첫 finish가 409 network_mismatch면
// [이어서 하기]가 파일 단계(Drive 확인 asset_sessions)부터 다시 돌아 저장까지.
scenario('city_settings_ksa_network_upload', async (page) => {
  const { root, linkMd5 } = makeKsaFolders();
  const token = await adminLogin(page.request);
  const name = `도로망설정${Date.now() % 100000}`;
  const cityId = await newCity(page.request, token, name);
  try {
    let dlg = await openCitySettings(page, cityId, '?fail=network_mismatch_once');
    await dlg.locator('#city-network-state', { hasText: 'KSA 도로망: 없음' }).waitFor();
    await dlg.getByRole('button', { name: 'KSA 도로망 올리기' }).click();
    dlg = page.locator('dialog.dlg');
    await dlg.getByRole('heading', { name: `${name} KSA 도로망 올리기` }).waitFor();
    assert.equal(await dlg.locator('#imp-bnd').count(), 0); // 바운더리 칸 없음
    await dlg.locator('#imp-ksa').setInputFiles(join(root, 'part'));
    await dlg.getByRole('button', { name: '검사' }).click();
    await dlg.locator('.imp-problems .imp-group', { hasText: 'KSA 도로망 파일 없음' }).getByText('_vertex.dat', { exact: true }).waitFor();
    assert.equal(await dlg.getByRole('button', { name: 'KSA 도로망 올리기' }).isDisabled(), true);
    await dlg.getByRole('button', { name: '다시 고르기' }).click();
    await dlg.locator('#imp-ksa').setInputFiles(join(root, 'full'));
    await dlg.getByRole('button', { name: '검사' }).click();
    await dlg.getByRole('button', { name: 'KSA 도로망 올리기' }).click();

    await dlg.getByRole('alert').getByText('Drive의 KSA 도로망 파일이 방금 올린 것과 다릅니다', { exact: false }).waitFor({ timeout: 20_000 });
    assert.equal(await dlg.locator('.imp-file').count(), 4);
    const verify = page.waitForRequest((r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'asset_sessions');
    await dlg.getByRole('button', { name: '이어서 하기' }).click();
    await verify; // 파일 단계로 되돌아가 Drive 확인부터
    await dlg.getByText('KSA 도로망을 올렸습니다').waitFor({ timeout: 20_000 });
    assert.equal(await dlg.getByText('바운더리 저장').count(), 0);
    const { network_md5 } = await apiCall(page.request, '__test_city_network_md5', { name });
    assert.equal(network_md5, linkMd5);
    await dlg.getByRole('button', { name: '닫기' }).last().click();

    await page.locator('.page-head').getByRole('button', { name: '도시 설정' }).click();
    await page.locator('dialog.dlg #city-network-state', { hasText: `KSA 도로망: 있음 (${linkMd5.slice(0, 8)})` }).waitFor();
  } finally {
    rmSync(root, { recursive: true, force: true });
    await apiCall(page.request, 'city_delete', { city_id: cityId, confirm_name: name, trash_drive: false }, token);
  }
});

// 47차 R6: [도시 설정] [골목길 연장 다시 계산] — 예전 규칙 값(480 m·3개, RK3 포함)인 'match' 출처 바운더리를 하나 심고 →
// 모달 [취소]는 요청 0·값 그대로, [저장]이면 새 규칙(ROAD_K 4~9, 길이 2/3, 51차: LINK_K 안 봄·바운더리끼리 중복 없이) 값 481 m·4개.
// bid ZA_RC는 ZD_001보다 앞이라 같은 자리의 링크를 먼저 가져간다(엔진 assign_links와 같은 순서). txt가 Drive에 있는 ZD_001은 txt 그대로.
scenario('b47_alley_recalc_modal', async (page) => {
  const token = await adminLogin(page.request);
  const city = (await apiCall(page.request, 'dashboard', {}, token)).cities.find((c) => c.name === '테스트시');
  const ringA = [[39.0, 21.0], [39.0, 21.1], [39.1, 21.1], [39.1, 21.0], [39.0, 21.0]];
  await apiCall(page.request, 'boundaries_upsert', { city_id: city.id, rows: [{ bid: 'ZA_RC', polygon: [ringA], link_count: 3, length_m: 480 }] }, token);
  const snap = (await apiCall(page.request, 'dashboard', { city_id: city.id }, token)).boundaries;
  const row = async (bid) => (await apiCall(page.request, 'dashboard', { city_id: city.id }, token)).boundaries.find((b) => b.bid === bid);
  const zd001 = await row('ZD_001');
  try {
    let upserts = 0;
    page.on('request', (r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'boundaries_upsert' && upserts++);
    const dlg = await openCitySettings(page, city.id);
    await dlg.locator('#city-alley-length').getByText('길이의 2/3 이상', { exact: false }).waitFor();
    assert.equal(await dlg.locator('#city-alley-length .imp-warn').count(), 0); // 메인 등급 1·2·3 — 경고 없음
    const open = async () => {
      await dlg.getByRole('button', { name: '골목길 연장 다시 계산' }).click();
      const m = page.getByRole('dialog', { name: '골목길 연장 다시 계산' });
      await m.locator('#alley-recalc-summary', { hasText: /바뀌는 바운더리 [1-9][0-9]*개/ }).waitFor({ timeout: 20_000 }); // 앞 시나리오가 남긴 바운더리가 있어도
      await m.getByText('완료된 바운더리는 완료 연장(done_m)이 그대로 고정됩니다', { exact: false }).waitFor();
      return m;
    };
    let m = await open();
    await m.getByRole('button', { name: '취소' }).click();
    await m.waitFor({ state: 'detached' });
    assert.equal(upserts, 0);
    assert.deepEqual([(await row('ZA_RC')).length_m, (await row('ZA_RC')).link_count], [480, 3]);

    m = await open();
    // 리뷰 M7: SUM_LEN을 켜 보고(다시 셈) 끈 채로 저장 — 공유 '테스트시'의 SUM_LEN 출처 연장을 영구히 바꾸지 않게
    await m.getByLabel('SUM_LEN 출처도 다시 계산').check();
    await m.getByLabel('SUM_LEN 출처도 다시 계산').uncheck();
    // 리뷰 I6: txt 바운더리도 다시 셈(기본 켬) — ZD_001은 txt 그대로라 연장 그대로
    assert.equal(await m.getByLabel('txt 바운더리도 다시 셈').isChecked(), true);
    await m.locator('#alley-recalc-txt-line', { hasText: /txt 바운더리 [1-9][0-9]*개: txt에 적힌 링크 그대로 다시 더함/ }).waitFor();
    await m.locator('#alley-recalc-summary', { hasText: /바뀌는 바운더리 [1-9][0-9]*개/ }).waitFor();
    await m.getByRole('button', { name: /^저장 [(][1-9][0-9]*개[)]$/ }).click();
    const done = page.getByRole('dialog', { name: '저장했습니다' });
    await done.getByText(/골목길 연장 [1-9][0-9]*개를 바꿨습니다/).waitFor({ timeout: 20_000 });
    await done.getByRole('button', { name: '확인' }).click();
    assert.ok(upserts >= 1);
    const after = await row('ZA_RC');
    assert.deepEqual([after.length_m, after.link_count, after.rk4_length_m], [481, 4, 45 + 79]); // RK4 = LINK_K 4·5 링크 5·6
    const z = await row('ZD_001');
    assert.deepEqual([z.length_m, z.link_count], [zd001.length_m, zd001.link_count]); // txt 출처는 그대로
  } finally {
    await apiCall(page.request, 'boundary_delete', { city_id: city.id, bids: ['ZA_RC'] }, token);
    await restoreAlley(page.request, city.id, token, snap); // 51차: 다시 계산이 바꾼 ZD_002(매칭 출처)·RK4를 시드대로 — b49가 '도로망 없음'을 본다
  }
});

// 47차 리뷰 I1: txt 목록을 못 읽으면 아무것도 안 바꾸고 멈춤(모달), 비어 오면 [그래도 다시 계산]을 눌러야만 이어서 — 링크가 없는 새 도시라
// 이어 가면 링크 SHP 없음에서 멈춘다(저장 요청 0).
scenario('b47_alley_recalc_txt_list_guard', async (page) => {
  const token = await adminLogin(page.request);
  const name = `txt검사${Date.now() % 100000}`;
  const cityId = await newCity(page.request, token, name);
  const ringA = [[39.0, 21.0], [39.0, 21.1], [39.1, 21.1], [39.1, 21.0], [39.0, 21.0]];
  await apiCall(page.request, 'boundaries_upsert', { city_id: cityId, rows: [{ bid: 'ZD_RC2', polygon: [ringA], link_count: 3, length_m: 480 }] }, token);
  try {
    let upserts = 0;
    page.on('request', (r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'boundaries_upsert' && upserts++);
    let failTxt = true;
    await page.route('**/api', (route) => (failTxt && jsonBody(route.request()).action === 'txt_files'
      ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"internal"}' })
      : route.fallback()));
    const dlg = await openCitySettings(page, cityId);
    const go = dlg.getByRole('button', { name: '골목길 연장 다시 계산' });
    await go.click();
    const err = page.getByRole('alertdialog', { name: '다시 계산하지 않았습니다' });
    await err.getByText('Drive의 txt 목록을 읽지 못했습니다 — 아무것도 바꾸지 않았습니다').waitFor({ timeout: 20_000 });
    assert.equal(await page.getByRole('dialog', { name: '골목길 연장 다시 계산' }).count(), 0);
    await err.getByRole('button', { name: '확인' }).click();

    failTxt = false; // 이 도시엔 txt 폴더가 없다 → 빈 목록
    await go.click();
    const ask = page.getByRole('alertdialog', { name: 'txt 파일이 없습니다' });
    await ask.getByText('txt 파일을 하나도 못 찾았습니다 — txt로 정한 연장이 있었다면 다시 계산 값으로 바뀝니다').waitFor({ timeout: 20_000 });
    await ask.getByRole('button', { name: '취소' }).click();
    await ask.waitFor({ state: 'detached' });
    await go.click();
    await ask.getByRole('button', { name: '그래도 다시 계산' }).click();
    await dlg.locator('#city-alley-length').getByText('Drive에 이 도시 링크 SHP가 없습니다', { exact: false }).waitFor({ timeout: 20_000 });
    assert.equal(upserts, 0);
    const b = (await apiCall(page.request, 'dashboard', { city_id: cityId }, token)).boundaries.find((x) => x.bid === 'ZD_RC2');
    assert.deepEqual([b.length_m, b.link_count], [480, 3]);
  } finally {
    await apiCall(page.request, 'city_delete', { city_id: cityId, confirm_name: name, trash_drive: false }, token);
  }
});

// 52차: 다시 계산의 txt는 txt_texts로 묶어 받는다(asset_get 한 장씩 아님). 하나가 Drive 한도로 실패하면 모달에 그 이름·이유가 보이고
// [실패한 것만 다시 받기]가 그 이름만 다시 보내 받으면 목록이 사라진다. 저장은 안 한다(취소).
scenario('b52_recalc_txt_fail_listed_and_retry', async (page) => {
  const token = await adminLogin(page.request);
  const city = (await apiCall(page.request, 'dashboard', {}, token)).cities.find((c) => c.name === '테스트시');
  const sent = [];
  let failOne = null;
  let txtGets = 0;
  page.on('request', (r) => r.url().endsWith('/api') && jsonBody(r).action === 'asset_get' && /txt/.test(jsonBody(r).kind ?? '') && txtGets++);
  await page.route('**/api', async (route) => {
    const body = jsonBody(route.request());
    if (body.action !== 'txt_texts') return route.fallback();
    sent.push(body.names);
    const res = await route.fetch();
    const out = await res.json();
    if (sent.length === 1) { // 첫 묶음: 하나를 Drive 한도 실패로 바꾼다
      failOne = Object.keys(out.texts).sort()[0];
      delete out.texts[failOne];
      out.failed[failOne] = 'rate_limited';
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(out) });
  });
  const dlg = await openCitySettings(page, city.id);
  await dlg.getByRole('button', { name: '골목길 연장 다시 계산' }).click();
  const m = page.getByRole('dialog', { name: '골목길 연장 다시 계산' });
  const fail = m.locator('#alley-recalc-txt-fail');
  await fail.getByText(`${failOne ?? ''} — Drive 요청 한도, 다시 시도하세요`, { exact: false }).waitFor({ timeout: 20_000 });
  assert.ok(failOne, 'txt_texts 응답에 받은 txt가 있어야 함');
  assert.equal(await fail.locator('li').count(), 1);
  assert.ok((await fail.locator('li').textContent()).startsWith(`${failOne} — `));
  await m.locator('#alley-recalc-detail', { hasText: 'txt를 읽지 못한 1개 그대로' }).waitFor();
  await m.getByRole('button', { name: '실패한 것만 다시 받기' }).click();
  await m.locator('#alley-recalc-txt-fail').waitFor({ state: 'hidden', timeout: 20_000 });
  assert.deepEqual(sent.at(-1), [failOne]); // 실패한 이름만
  await m.getByText('다시 받기: 1개 모두 받음').waitFor();
  assert.equal(await m.locator('#alley-recalc-detail', { hasText: 'txt를 읽지 못한' }).count(), 0);
  assert.equal(txtGets, 0); // 한 장씩 받기(asset_get) 안 씀
  await m.getByRole('button', { name: '취소' }).click();
  await m.waitFor({ state: 'detached' });
});

// 54차: 형식이 틀린 txt는 실패 줄에 단서(첫 줄·서버가 알아본 인코딩·크기) — Drive 판이 뭔지 보이게. 서버 응답을 깨진 글로 바꾼다.
scenario('b54_recalc_bad_txt_preview', async (page) => {
  const token = await adminLogin(page.request);
  const city = (await apiCall(page.request, 'dashboard', {}, token)).cities.find((c) => c.name === '테스트시');
  let bad = null;
  await page.route('**/api', async (route) => {
    if (jsonBody(route.request()).action !== 'txt_texts') return route.fallback();
    const out = await (await route.fetch()).json();
    bad = Object.keys(out.texts).sort()[0];
    if (bad) {
      out.texts[bad] = 'ÇáÑíÇÖ garbage line\r\n2nd\r\n';
      out.meta[bad] = { encoding: 'not-utf-8', bytes: 5837 };
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(out) });
  });
  const dlg = await openCitySettings(page, city.id);
  await dlg.getByRole('button', { name: '골목길 연장 다시 계산' }).click();
  const m = page.getByRole('dialog', { name: '골목길 연장 다시 계산' });
  const li = m.locator('#alley-recalc-txt-fail li');
  await li.first().waitFor({ timeout: 20_000 });
  assert.ok(bad, 'txt_texts 응답에 받은 txt가 있어야 함');
  assert.equal(await li.textContent(), `${bad} — KSA txt 형식이 아님 (첫 줄: 'ÇáÑíÇÖ garbage line', 인코딩 not-utf-8, 5.7 KB)`);
  assert.equal(await m.getByRole('button', { name: '실패한 것만 다시 받기' }).isVisible(), false); // 형식 문제는 다시 받아도 같다
  await m.getByRole('button', { name: '취소' }).click();
  await m.waitFor({ state: 'detached' });
});

scenario('city_settings_rename', async (page) => {
  const token = await adminLogin(page.request);
  const cityId = await newCity(page.request, token, `이름전${Date.now() % 100000}`);
  const dlg = await openCitySettings(page, cityId);
  const newName = `이름후${Date.now() % 100000}`;
  await dlg.getByLabel('도시 이름', { exact: true }).fill(newName);
  await dlg.getByRole('button', { name: '이름 바꾸기' }).click();
  await dlg.waitFor({ state: 'detached' });
  await page.locator('nav.tabs').getByRole('button', { name: newName, exact: true, includeHidden: true }).waitFor({ state: 'attached' });
  await shots(page, '25-city-renamed');

  // 다른 도시 이름이면 그 자리에서 오류(대화상자는 그대로)
  await page.locator('.page-head').getByRole('button', { name: '도시 설정' }).click();
  await dlg.getByLabel('도시 이름', { exact: true }).fill('테스트시');
  await dlg.getByRole('button', { name: '이름 바꾸기' }).click();
  await dlg.getByRole('alert').getByText('같은 이름의 도시(또는 Drive 폴더)가 이미 있습니다').waitFor();
  await dlg.getByRole('button', { name: '닫기' }).click();
  await apiCall(page.request, 'city_delete', { city_id: cityId, confirm_name: newName, trash_drive: false }, token);
});

scenario('city_delete_needs_typed_name', async (page) => {
  const token = await adminLogin(page.request);
  const name = `삭제시${Date.now() % 100000}`;
  const cityId = await newCity(page.request, token, name);
  const dlg = await openCitySettings(page, cityId);
  await dlg.getByText('이 도시의 바운더리·배정·날짜·일일 조사거리가 홈페이지에서 지워집니다. 조사DB·ETC는 남습니다.').waitFor();
  const del = dlg.getByRole('button', { name: '도시 삭제' });
  assert.equal(await del.isDisabled(), true);
  await dlg.getByLabel('확인하려면 도시 이름을 그대로 입력').fill(name.slice(0, -1));
  assert.equal(await del.isDisabled(), true);
  await dlg.getByLabel('확인하려면 도시 이름을 그대로 입력').fill(name);
  assert.equal(await del.isDisabled(), false);
  await shots(page, '25-city-settings');
  await del.click();
  await dlg.waitFor({ state: 'detached' });

  await page.locator('nav.tabs').getByRole('button', { name: '테스트시', exact: true, includeHidden: true }).waitFor({ state: 'attached' }); // 첫 도시로
  await page.locator('nav.tabs').getByRole('button', { name, exact: true, includeHidden: true }).waitFor({ state: 'detached' }); // 다시 불러오기(REFRESH_EVENT)를 기다린다
  assert.equal(await page.evaluate(() => location.hash), ''); // #city= 버림
  assert.equal(await page.locator('#load-banner').isVisible(), false);
});

scenario('city_delete_with_drive_checkbox', async (page) => {
  const token = await adminLogin(page.request);
  const name = `휴지통시${Date.now() % 100000}`;
  const cityId = await newCity(page.request, token, name);
  const dlg = await openCitySettings(page, cityId);
  const note = '바운더리·링크 SHP 폴더를 Drive 휴지통으로 옮깁니다(30일 안에 복구 가능)';
  assert.equal(await dlg.getByText(note).count(), 0); // 기본은 꺼짐
  const check = dlg.getByLabel('Drive 파일까지 같이 지우기');
  assert.equal(await check.isChecked(), false);
  await check.check();
  await dlg.getByText(note).waitFor();

  const sent = page.waitForRequest((r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'city_delete');
  await dlg.getByLabel('확인하려면 도시 이름을 그대로 입력').fill(name);
  await dlg.getByRole('button', { name: '도시 삭제' }).click();
  const body = (await sent).postDataJSON();
  assert.deepEqual({ ...body, action: undefined }, { city_id: cityId, confirm_name: name, trash_drive: true, action: undefined });
  await dlg.waitFor({ state: 'detached' });
  await page.locator('nav.tabs').getByRole('button', { name, exact: true, includeHidden: true }).waitFor({ state: 'detached' }); // 다시 불러오기(REFRESH_EVENT)를 기다린다
});

// ---- 5차 A: 소유자 권한 · 조사자 일괄 추가 · 오늘 보기 ----
// 일괄 추가가 조사자 6명을 늘린다 — 배정 화면 등 조사자 수에 기대는 앞 시나리오들 뒤(파일 끝)에 둔다.
scenario('owner_sees_admin_controls_second_admin_does_not', async (page) => {
  await loginAdmin(page); // 6차 A: 소유자 = 숨은 admin(배준호는 이제 소유자 아닌 관리자)
  await sideClick(page, '사용자 관리');
  let dlg = page.locator('dialog.dlg');
  await dlg.getByRole('checkbox', { name: '부관리자 관리자' }).waitFor();
  await dlg.getByRole('checkbox', { name: '김봉근 관리자' }).waitFor();
  assert.equal(await dlg.locator('tbody tr', { hasText: '부관리자' }).getByRole('button', { name: 'PIN 바꾸기' }).count(), 1);
  await dlg.getByRole('button', { name: '닫기' }).click();
  await logout(page);

  await login(page, '부관리자', '3333');
  await sideClick(page, '사용자 관리');
  dlg = page.locator('dialog.dlg');
  const kim = dlg.locator('tbody tr', { hasText: '김봉근' });
  await kim.waitFor();
  assert.equal(await dlg.getByRole('checkbox', { name: /관리자$/ }).count(), 0, '관리자 체크는 소유자만');
  assert.equal(await kim.getByLabel('김봉근 역할').count(), 1); // 조사자 행은 그대로 수정 가능(37차: 조사자 체크 → 역할 고르기)
  assert.equal(await kim.getByRole('button', { name: 'PIN 바꾸기' }).count(), 1);
  for (const name of ['배준호', '부관리자']) {
    const row = dlg.locator('tbody tr', { hasText: name });
    assert.equal(await row.getByRole('checkbox').count(), 0, `${name} 행은 읽기 전용`);
  }
  // 자기 PIN은 누구나 바꾼다(리뷰 1차 판정) — 자기 행에만 [PIN 바꾸기], 다른 관리자 행엔 없음.
  assert.equal(await dlg.locator('tbody tr', { hasText: '배준호' }).getByRole('button').count(), 0);
  assert.equal(await dlg.locator('tbody tr', { hasText: '부관리자' }).getByRole('button', { name: 'PIN 바꾸기' }).count(), 1);
  await shots(page, '5a-users-non-owner');
  await dlg.getByRole('button', { name: '닫기' }).click();
});

scenario('bulk_add_surveyors', async (page) => {
  await login(page, '부관리자', '3333'); // 소유자가 아닌 관리자도 쓸 수 있다
  await sideClick(page, '사용자 관리');
  const dlg = page.locator('dialog.dlg');
  await dlg.locator('tbody tr', { hasText: '김봉근' }).waitFor();
  await dlg.getByLabel('명단 (한 줄에 한 명, 또는 쉼표로)').fill(['맹수영', '최호진', '정범구', '이광수', '김봉근', '우스만, 말릭1, 말릭2', '맹수영', ''].join('\n'));
  await dlg.getByLabel('공통 PIN, 숫자 1~6자리').fill('0');
  await dlg.getByRole('button', { name: '모두 등록' }).click();
  // 앞 시나리오(sheet_import_name_mapping)가 우스만을 미리 만들 수 있어 개수는 실행 순서에 따라 6+2 또는 5+3 — 실패 0과
  // 이광수·김봉근 건너뜀만 고정해서 본다.
  const summary = dlg.getByText(/\d명 추가 · 이미 있음 \d명 · 실패 0명 — 이미 있음: .*이광수, 김봉근/);
  await summary.waitFor({ timeout: 15_000 });
  const m = /(\d)명 추가 · 이미 있음 (\d)명/.exec(await summary.textContent());
  assert.equal(Number(m[1]) + Number(m[2]), 8);
  for (const name of ['맹수영', '최호진', '정범구', '우스만', '말릭1', '말릭2']) {
    await dlg.locator('tbody tr', { hasText: name }).waitFor();
  }
  await dlg.getByRole('button', { name: '닫기' }).click();
  await logout(page);
  await login(page, '말릭2', '0'); // PIN 0으로 바로 로그인
  await page.locator('#app-header .who-name', { hasText: '말릭2' }).waitFor({ state: 'attached' });
});

scenario('b102_no_today_view_done_ids', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId); // ZD_001=진행중, ZD_002=진행예정
  await setManualDone(page.request, token, cityId, 'ZD_001', true);
  await setManualDone(page.request, token, cityId, 'ZD_002', true);
  await login(page, '배준호', '0000');
  const list = page.locator('.list');
  await list.locator('tbody tr', { hasText: 'ZD_002' }).waitFor();
  // 102차: [오늘 보기]는 뺐다([오늘 완료]와 같은 것).
  assert.equal(await page.getByRole('button', { name: '오늘 보기' }).count(), 0);
  // 93차: [완료 바운더리] — 지금까지 완료된 ID를 'A','B' 꼴로 대화상자에(골라 복사). 메인도로 표엔 없음.
  assert.equal(await page.locator('.list-main').getByRole('button', { name: '완료 바운더리' }).count(), 0);
  await list.getByRole('button', { name: '완료 바운더리' }).click();
  const dlg = page.locator('dialog.notice[aria-label="완료 바운더리"]');
  const ids = await dlg.getByLabel('완료 바운더리 ID').inputValue();
  assert.match(ids, /^'[^']+'(,'[^']+')*$/, ids);
  assert.ok(ids.split(',').includes("'ZD_001'") && ids.split(',').includes("'ZD_002'"), ids);
  assert.equal(await dlg.getByLabel('완료 바운더리 ID').evaluate((a) => a.readOnly), true);
  await shots(page, 'b93-done-ids');
  await dlg.getByRole('button', { name: '확인' }).click();
  await dlg.waitFor({ state: 'detached' });
  await resetBoundaries(page.request, token, cityId);
});

// 리뷰 1차 판정: 관리자가 아니어도 자기 PIN은 바꾼다 — 헤더 [내 PIN 바꾸기] → 다시 로그인.
scenario('surveyor_changes_own_pin', async (page) => {
  await login(page, '이광수', '9999');
  await sideClick(page, '내 PIN 바꾸기');
  const dlg = page.locator('dialog.dlg');
  await dlg.getByLabel('새 PIN (숫자 1~6자리)').fill('4242');
  await dlg.getByLabel('새 PIN 확인').fill('4242');
  await dlg.getByRole('button', { name: '바꾸기' }).click();
  await dlg.getByText('PIN이 바뀌어 다시 로그인합니다').waitFor();
  await page.getByLabel('이름').waitFor(); // 토큰이 끝나 로그인 화면으로
  await dlg.getByRole('button', { name: '닫기' }).click();
  await login(page, '이광수', '4242');
  await page.locator('#app-header .who-name', { hasText: '이광수' }).waitFor({ state: 'attached' });
  const token = await page.evaluate(() => localStorage.getItem('ksa_token'));
  await apiCall(page.request, 'user_set_pin', { name: '이광수', pin: '9999' }, token); // 되돌린다(격리 규칙)
});

// ---- Plan 4 T9(일일 조사 완료 현황·다시 계산·마지막 계산·메인도로 계산 방식) ----
// dev_server 시드: 어제 daily_done(김봉근 1234 m·2개, 배준호 800 m·0개) + 어제 주행(김봉근 12.4, 배준호 8.1), 오늘은 없음.
function shiftDay(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const md = (day) => day.slice(5).split('-').map(Number).join('/');

scenario('daily_done_section_below_kpi', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  // 계산된 날 = 오늘−2까지(오늘·어제 run 없음). 다른 시나리오가 심은 last_processed_day·run에 안 기대게 직접 맞춘다.
  await apiCall(page.request, '__test_set_last_processed_day', { city_id: cityId, day: shiftDay(today, -2) });
  await apiCall(page.request, '__test_add_run', { day: shiftDay(today, -2), status: 'ok' });
  await login(page, '김봉근', '1111'); // 조사자도 본다
  const sec = page.locator('.done-today');
  await sec.getByRole('heading', { name: `일일 조사 연장 (${md(today)})` }).waitFor(); // 61차: 카드 = 조사자별 진행 현황, 날짜 줄 = 일일 조사 연장
  await openDoneDetail(page);
  // 38차: 진행률(KPI) 바로 밑, 오늘 제출 위 → 60차(지도 중심): 왼쪽 패널 = KPI → 오늘 제출, 이 카드는 지도 위 오른쪽 카드
  // 72차: 오늘 제출 줄은 아래 표 서랍 맨 위(손잡이 바로 밑)에 고정
  assert.deepEqual(await page.evaluate(() => [!!document.querySelector('.stage > .done-today.float-right'),
    !!document.querySelector('.stage > .top .kpi'), document.querySelector('.drawer > .drawer-grip')?.nextElementSibling?.classList.contains('today')]), [true, true, true]);
  await sec.getByText('아직 계산 전입니다').waitFor();
  assert.equal(await sec.getByRole('button', { name: '다시 계산' }).count(), 0); // 관리자만
  const input = sec.getByLabel('날짜 고르기');
  assert.equal(await input.getAttribute('min'), '2026-08-01'); // 6차 A: 14일 제한 대신 서비스 시작일(그 밖은 daily_done_for)

  const yesterday = shiftDay(today, -1);
  const handle = await input.elementHandle();
  await input.fill(yesterday);
  await sec.getByRole('heading', { name: `일일 조사 연장 (${md(yesterday)})` }).waitFor();
  await sec.locator('.done-day-total', { hasText: '2.03 km' }).waitFor(); // 61차: 그날 합계만(옛 줄은 구분 없음 → done_m 합)
  assert.equal(await handle.evaluate((n) => n.isConnected), true); // 입력은 다시 만들지 않는다(리뷰 I3)
  const lines = await page.locator('.done-today .done-line').allTextContents();
  assert.deepEqual(lines, [
    '김봉근 · 완료 바운더리 2개 · 조사 1.23 km (구분 없음) · 주행 12.40 km', // 37차 전 줄(시드) = 구분 없음
    '배준호 · 완료 바운더리 0개 · 조사 0.80 km (구분 없음) · 주행 8.10 km',
    '도시 합계 · 완료 바운더리 2개 · 조사 2.03 km (구분 없음) · 주행 20.50 km',
  ]);
  await shots(page, 'p4-daily-done');

  // run이 있는 도시에서 run도 daily_done 줄도 없던 지난 날 → last_processed_day 이하여도 계산 전(최종 리뷰 M5).
  // 오늘−2는 마지막 run 날(계산됨)이고 주행만(김봉근 9.7) 있어 줄로 보인다(M6).
  await input.fill(shiftDay(today, -4));
  await sec.getByText('아직 계산 전입니다').waitFor();
  await input.fill(shiftDay(today, -2));
  await sec.locator('.done-line', { hasText: '김봉근 · 완료 바운더리 0개 · 메인도로 0.00 km · RK4 0.00 km · 골목길 0.00 km · 주행 9.70 km' }).waitFor();
});

scenario('compute_request_button', async (page) => {
  const { today } = await cityIdAndToday(page.request, await adminLogin(page.request));
  await apiCall(page.request, '__test_add_run', { day: today, status: 'ok' }); // 다른 시나리오가 남긴 queued run 덮기(M3로 버튼이 막힘)
  await login(page, '배준호', '0000');
  const sec = page.locator('.done-today');
  await sec.getByLabel('날짜 고르기').fill(shiftDay(today, -7)); // 오늘−7 = rst 없음
  const hint = sec.getByText('rst는 7일만 보관해 다시 계산할 수 없습니다');
  await hint.waitFor();
  assert.equal(await hint.getAttribute('role'), null); // 안내라 alert 아님(리뷰 M2)
  assert.equal(await sec.getByRole('button', { name: '다시 계산' }).isDisabled(), true);

  await sec.getByLabel('날짜 고르기').fill(today);
  const sent = page.waitForRequest((r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'compute_request' && r.postDataJSON()?.day === today);
  await sec.getByRole('button', { name: '다시 계산' }).click();
  await sent;
  await page.locator('.done-today .run-line', { hasText: `마지막 계산(${md(today)}분): 계산 중…` }).waitFor();
  assert.equal(await sec.getByRole('button', { name: '다시 계산' }).isDisabled(), true); // 대기 중엔 또 못 누름(리뷰 M3)

  // 30분 넘게 queued로 멈춘 요청(Actions가 안 집음) → 안내 + 다시 누를 수 있음
  await apiCall(page.request, '__test_add_run', { day: today, status: 'queued', age_min: 31 });
  await page.reload();
  await page.locator('.done-today').getByText('계산이 30분 넘게 시작되지 않았습니다 — 다시 요청할 수 있습니다').waitFor();
  assert.equal(await page.locator('.done-today').getByRole('button', { name: '다시 계산' }).isDisabled(), false);

  // GitHub 연결 전(503) → 그 자리에 안내
  await apiCall(page.request, '__test_add_run', { day: today, status: 'ok' });
  await page.goto(`${BASE}?fail=github_not_configured`);
  await page.locator('.done-today').getByRole('button', { name: '다시 계산' }).click();
  await page.locator('.done-today').getByText('GitHub 연결 전이라 계산을 요청할 수 없습니다').waitFor();
});

scenario('last_run_line_shows_failure', async (page) => {
  const { today } = await cityIdAndToday(page.request, await adminLogin(page.request));
  await apiCall(page.request, '__test_add_run', { day: today, status: 'failed', error: '도시 A 실패' });
  await login(page, '배준호', '0000');
  await page.locator('.done-today .run-line.err', { hasText: '실패 — 도시 A 실패' }).waitFor();
  await shots(page, 'p4-last-run-failed');

  await logout(page);
  await login(page, '김봉근', '1111'); // 조사자: 실패만, 이유 글은 안 보임
  await page.locator('.done-today .run-line.err', { hasText: '실패' }).waitFor();
  assert.equal(await page.getByText('도시 A 실패').count(), 0);

  await apiCall(page.request, '__test_add_run', { day: today, status: 'ok', warnings: ['탭 없음', 'rst 없음: 김봉근'] });
  await logout(page);
  await login(page, '배준호', '0000');
  const line = page.locator('.done-today .run-line', { hasText: '성공 · 경고 2개' });
  await line.waitFor();
  assert.equal(await line.evaluate((n) => n.classList.contains('err')), false);
  await line.getByText('보기').click();
  await line.getByText('탭 없음').waitFor();
});

scenario('city_settings_main_calc', async (page) => {
  const token = await adminLogin(page.request);
  const name = `계산방식${Date.now() % 100000}`;
  const cityId = await newCity(page.request, token, name);
  try {
    let dlg = await openCitySettings(page, cityId);
    await dlg.getByRole('heading', { name: '메인도로 계산 방식' }).waitFor();
    assert.equal(await dlg.getByLabel('rst 링크').isChecked(), true); // 기본 rst
    const saved = page.waitForResponse((r) => r.url().endsWith('/api') && r.request().postDataJSON()?.action === 'city_set_main_calc');
    const reloaded = page.waitForResponse((r) => r.url().endsWith('/api') && r.request().postDataJSON()?.action === 'dashboard');
    await dlg.getByLabel('GPSLog 매칭').check();
    assert.equal((await saved).status(), 200);
    await reloaded; // REFRESH_EVENT → 새 current(다시 열 때 그 값을 쓴다)
    assert.equal((await apiCall(page.request, 'dashboard', { city_id: cityId }, token)).main_calc, 'gps');
    await dlg.getByRole('button', { name: '닫기' }).click();
    await page.locator('.page-head').getByRole('button', { name: '도시 설정' }).click();
    dlg = page.locator('dialog.dlg');
    assert.equal(await dlg.getByLabel('GPSLog 매칭').isChecked(), true);
  } finally {
    await apiCall(page.request, 'city_delete', { city_id: cityId, confirm_name: name, trash_drive: false }, token);
  }
});

// ---- 6차 A: admin 로그인 · 시트 내보내기 · 지난 날 일일 완료 현황 ----
scenario('admin_login_pin_only', async (page) => {
  await page.goto(BASE);
  await page.getByLabel('이름').locator('option', { hasText: '김봉근' }).waitFor({ state: 'attached' });
  const options = await page.getByLabel('이름').locator('option').allTextContents();
  assert.equal(options.includes('admin'), false, '이름 목록에 admin 없음');
  await page.getByRole('button', { name: 'admin 로그인' }).click();
  assert.equal(await page.getByLabel('이름').count(), 0); // PIN 칸만
  await page.getByLabel('admin PIN (숫자 1~6자리)').fill('1');
  await page.getByRole('button', { name: '들어가기' }).click();
  await page.getByText('PIN이 맞지 않습니다.').waitFor(); // 보통 로그인과 같은 문구·잠금
  await page.getByRole('button', { name: '이름으로 로그인' }).click();
  await page.getByLabel('이름').waitFor();
  await loginAdmin(page);
  await page.locator('#app-header').getByText('관리자', { exact: true }).waitFor();
  await shots(page, '6a-admin-home');
});

// 11차 B: [시트 업로드] — 테스트시엔 연결된 탭이 없어 대화상자에서 '테스트시 V1'을 고르고 → 미리 보기 숫자 → 업로드 →
// 바뀌어야 할 칸만 바뀌고(사람 메모·SQL 헬퍼·잔여 라벨·다른 탭은 그대로) → 다시 열면 탭을 묻지 않고 바뀌는 칸 없음 → [도시 설정]에 그 탭.
scenario('sheet_upload_overwrites_existing_tab', async (page) => {
  await login(page, '김봉근', '1111'); // 조사자에겐 버튼 없음
  await page.locator('.done-today h2').waitFor();
  assert.equal(await page.getByRole('button', { name: '시트 업로드' }).count(), 0);
  await logout(page);

  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  const day = (n) => { const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };

  await loginAdmin(page);
  const sec = page.locator('.done-today');
  await sec.getByRole('button', { name: '시트 업로드' }).click();
  const dlg = page.locator('dialog.dlg');
  await dlg.getByText('이 도시에 연결된 시트 탭이 없습니다 — 덮어쓸 탭을 골라 주세요').waitFor();
  assert.equal(await dlg.getByRole('button', { name: '업로드' }).isDisabled(), true);
  await dlg.locator('#sheet-upload-tab option', { hasText: '테스트시 V1' }).waitFor({ state: 'attached' });
  // 리뷰 M2: 다른 탭을 골랐다가 '탭 고르기'로 되돌리면 [업로드]는 꺼진다(앞 미리 보기 숫자로 켜진 채 남지 않게)
  await dlg.locator('#sheet-upload-tab').selectOption('시트완료시 현황');
  await dlg.locator('#sheet-upload-preview', { hasText: "시트 '시트완료시 현황': 바뀌는 칸" }).waitFor();
  assert.equal(await dlg.getByRole('button', { name: '업로드' }).isDisabled(), false);
  await dlg.locator('#sheet-upload-tab').selectOption('');
  await dlg.locator('#sheet-upload-preview', { hasText: '덮어쓸 탭을 골라 주세요' }).waitFor();
  assert.equal(await dlg.getByRole('button', { name: '업로드' }).isDisabled(), true);
  await dlg.locator('#sheet-upload-tab').selectOption('테스트시 V1');
  // 숫자는 앞 시나리오들이 테스트시에 남긴 바운더리·일일 기록에 따라 달라진다 — 모양만 보고, 칸은 업로드 뒤 하나하나 본다.
  const preview = dlg.locator('#sheet-upload-preview', { hasText: /^시트 '테스트시 V1': 바뀌는 칸 \d+개 \(바운더리 \d+행 · 일일 \d+칸 · 새 행 \d+ · 새 이름 열 \d+\)$/ });
  await preview.waitFor();
  console.log('     preview:', await preview.textContent());
  assert.deepEqual((await apiCall(page.request, '__test_sheet_tabs', {}))['테스트시 V1'][5], undefined); // 미리 보기는 안 쓴다
  await shots(page, '11b-sheet-upload-preview');

  await dlg.getByRole('button', { name: '업로드' }).click();
  const done = page.locator('dialog.notice[aria-label="시트에 올렸습니다"]'); // 39차: 카드 밑 줄 대신 대화상자
  await done.getByText(/^시트 '테스트시 V1'에 \d+칸 덮어썼습니다/).waitFor();
  assert.match(await done.getByRole('link', { name: '시트 열기' }).getAttribute('href'), /^https:\/\/docs\.google\.com\/spreadsheets\/d\/.+#gid=\d+$/);
  await closeNotice(page, '시트에 올렸습니다');
  const tabs = await apiCall(page.request, '__test_sheet_tabs', {});
  const g = tabs['테스트시 V1'];
  assert.deepEqual([g[3][4], g[3][7], g[3][12], g[3][9]], ['진행중', '사람 메모', "'ZD_001'", '9.7']); // 상태는 앱 값, 비고·SQL 헬퍼 그대로
  assert.deepEqual([g[2][10], g[2][12], g[4][6], g[4][12]], ['15.2', '"SRC_FILE" in (', '조사완료일', ')']);
  assert.deepEqual([g[4][8].slice(0, 10), g[4][9], g[4][10]], [day(1), '12.4', '8.1']); // 어제 줄('YYYY-MM-DD(요일)')은 잔여 줄의 빈 일자 칸에(ci/sheet.py와 같은 규칙)
  const zd2 = g.findIndex((r) => r[1] === 'ZD_002');
  assert.ok(zd2 >= 5, String(zd2)); // 새 바운더리 행은 잔여 줄(5행) 다음부터(앞 시나리오가 만든 바운더리도 bid 순으로 붙는다)
  assert.deepEqual(g[zd2].slice(1, 3), ['ZD_002', '배준호']); // 연장·상태는 앞 시나리오에 따라 다르다
  assert.equal(g[5][0], '2'); // NO는 이어서
  assert.ok(!g.flat().some((c) => String(c).startsWith('M-')), '메인도로는 안 쓴다');
  assert.deepEqual(tabs['기존탭'], [['손대면 안 됨']]);

  // 탭이 도시에 저장됐다 — 다시 열면 바로 미리 보기, 바뀌는 칸 없음
  await sec.getByRole('button', { name: '시트 업로드' }).click();
  await dlg.locator('#sheet-upload-preview', { hasText: "시트 '테스트시 V1': 바뀌는 칸이 없습니다" }).waitFor();
  assert.equal(await dlg.locator('#sheet-upload-tab').isVisible(), false);
  await dlg.getByRole('button', { name: '취소' }).click();
  await page.locator('.page-head').getByRole('button', { name: '도시 설정' }).click();
  const settings = page.locator('dialog.dlg');
  await settings.locator('#city-sheet-tab:not([disabled])').waitFor();
  assert.equal(await settings.locator('#city-sheet-tab').inputValue(), '테스트시 V1');
  await settings.locator('#city-sheet-tab').selectOption(''); // 연결 해제 → 다음 업로드는 다시 묻는다
  await settings.locator('#city-sheet-tab:not([disabled])').waitFor();
  assert.deepEqual(await apiCall(page.request, 'city_sheet_tab', { city_id: cityId }, token), { sheet_tab: null, sheet_only: false });
});

scenario('done_section_any_past_day_and_nav', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  const shift = (n) => {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  };
  const md = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
  const old = shift(-40);
  await apiCall(page.request, '__test_add_daily_done', { city_id: cityId, day: old, name: '김봉근', done_m: 4321, done_boundaries: 3 });

  await login(page, '김봉근', '1111'); // 조사자도 날짜별로 본다
  const sec = page.locator('.done-today');
  await sec.getByRole('heading', { name: `일일 조사 연장 (${md(today)})` }).waitFor(); // 61차
  await openDoneDetail(page);
  assert.equal(await sec.getByRole('button', { name: '다음 날', exact: true }).isDisabled(), true); // 오늘 뒤로는 못 감
  assert.equal(await sec.locator('#done-date').getAttribute('min'), '2026-08-01'); // 14일 제한 대신 서비스 시작일
  const fetched = page.waitForRequest((r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'daily_done_for');
  await sec.locator('#done-date').fill(old);
  assert.equal((await fetched).postDataJSON().day, old);
  await sec.getByRole('heading', { name: `일일 조사 연장 (${md(old)})` }).waitFor();
  await sec.locator('.done-day-total', { hasText: '4.32 km' }).waitFor(); // 61차: 14일 밖 날도 합계
  await sec.locator('.done-line', { hasText: '김봉근 · 완료 바운더리 3개 · 조사 4.32 km (구분 없음)' }).waitFor();
  await sec.getByRole('button', { name: '이전 날', exact: true }).click();
  await sec.getByRole('heading', { name: `일일 조사 연장 (${md(shift(-41))})` }).waitFor();
  // 앞 시나리오가 run·last_processed_day를 심었는지에 따라 '계산 전' 또는 '완료 없음' — 어느 쪽이든 줄은 없다
  await sec.locator('.done-body .lab').first().waitFor();
  assert.equal(await sec.locator('.done-line').count(), 0);
  await sec.getByRole('button', { name: '다음 날', exact: true }).click();
  await sec.locator('.done-line', { hasText: '김봉근 · 완료 바운더리 3개' }).waitFor();
  // 60초 새로고침과 같은 경로로 다시 그려도 고른 날·내용 유지(받아 둔 날은 다시 안 부른다)
  await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
  await page.waitForTimeout(300);
  assert.equal(await sec.locator('#done-date').inputValue(), old);
  await sec.locator('.done-line', { hasText: '김봉근 · 완료 바운더리 3개' }).waitFor();
});

// ---- 9차: 업로더 설치 ----
// exe(127.0.0.1:47615)는 e2e에 없다 — context.route로 '꺼짐'(연결 거부)·'켜짐'(ping 응답 + CORS)을 흉내 낸다(이 PC에 진짜 exe가
// 떠 있어도 가로채므로 영향 없음). 관리자가 [설정]에서 exe를 올리고 → 조사자가 패널에서 내려받고 → 켜진 뒤 [다시 확인]으로 exe 화면.
scenario('installer_panel_download_and_recheck', async (page) => {
  let exeUp = false;
  await page.context().route('http://127.0.0.1:47615/**', (route) => {
    if (!exeUp) return route.abort('connectionrefused');
    const req = route.request();
    if (req.url().endsWith('/api/ping')) {
      return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': req.headers().origin ?? '*' }, body: '{"app":"ksa-uploader"}' });
    }
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<title>KSA 업로더</title>가짜 exe' });
  });
  const upload = (p) => p.locator('.today').getByRole('link', { name: /조사DB (올리기|수정)/ });

  // 1) 아직 아무도 안 올림 → 패널 + 안내
  await login(page, '김봉근', '1111');
  await upload(page).click();
  const panel = page.getByRole('region', { name: '업로더 설치 안내' });
  await panel.getByText('KSA 업로더가 실행 중이 아니거나 설치되어 있지 않습니다.').waitFor();
  await panel.getByText('관리자가 아직 업로더를 올리지 않았습니다').waitFor();
  await panel.getByText('Windows 보호 창이 뜨면 [추가 정보] → [실행]').waitFor();
  await panel.getByRole('button', { name: '이미 설치했어요 — 다시 확인' }).click();
  await panel.getByText('아직 업로더가 응답하지 않습니다', { exact: false }).waitFor();
  // 60초 새로고침과 같은 경로로 다시 그려도 패널이 남는다
  await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
  await page.waitForTimeout(300);
  await panel.waitFor();
  await shots(page, '9-installer-panel');
  // 안내는 가운데 창(모달)이라 뒤 화면을 가린다 — [닫기]로 닫으면 사라진다
  await panel.getByRole('button', { name: '닫기' }).click();
  await panel.waitFor({ state: 'detached' });
  // 로그아웃(페이지 새로 안 읽음) 뒤 다른 사람으로 들어오면 앞 사람의 패널이 남지 않는다
  await logout(page);
  await page.getByLabel('이름').selectOption('배준호');
  await page.getByLabel('PIN').fill('0000');
  await page.getByRole('button', { name: '들어가기' }).click();
  await page.locator('#app-header .who-name', { hasText: '배준호' }).waitFor({ state: 'attached' });
  await page.locator('.today').waitFor();
  assert.equal(await panel.count(), 0);

  // 2) 관리자가 [설정]에서 exe 올리기(조각 256 KiB × 2 + 꼬리). 55차: 이름에 판 번호(KSA_Uploader_v23.exe) — 같은 이름 .sha256의
  // version= 줄과 같아야 올린다(없거나 다르면 가운데 대화상자로 알리고 아무것도 안 올림)
  const dir = mkdtempSync(join(tmpdir(), 'ksa-exe-'));
  const exeBytes = randomBytes(600_000);
  const exePath = join(dir, 'KSA_Uploader_v23.exe');
  const shaPath = join(dir, 'KSA_Uploader_v23.exe.sha256');
  writeFileSync(exePath, exeBytes);
  const sha = createHash('sha256').update(exeBytes).digest('hex');
  try {
    await page.evaluate(() => localStorage.clear());
    await loginAdmin(page);
    await sideClick(page, '설정');
    const dlg = page.locator('dialog.dlg').first();
    await dlg.getByText('업로더: 아직 안 올림').waitFor();
    const versionBox = page.getByRole('alertdialog', { name: '업로더 exe의 판 번호가 맞지 않습니다' });
    await dlg.locator('#settings-installer').setInputFiles(exePath); // .sha256 없이
    await versionBox.getByText('KSA_Uploader_v23.exe.sha256도 같이 골라 주세요', { exact: false }).waitFor();
    await versionBox.getByRole('button', { name: '확인' }).click();
    await versionBox.waitFor({ state: 'detached' });
    writeFileSync(shaPath, `${sha}\r\npython=3 pyinstaller=6\r\nversion=22\r\n`); // 이름은 v23, 빌드는 v22
    await dlg.locator('#settings-installer').setInputFiles([exePath, shaPath]);
    await versionBox.getByText('exe 이름은 v23인데 .sha256의 판(version=)은 v22입니다', { exact: false }).waitFor();
    await versionBox.getByRole('button', { name: '확인' }).click();
    await dlg.getByText('업로더: 아직 안 올림').waitFor(); // 아무것도 안 올라감
    writeFileSync(shaPath, `${sha}\r\npython=3 pyinstaller=6\r\nversion=23\r\n`);
    await dlg.locator('#settings-installer').setInputFiles([exePath, shaPath]);
    await dlg.getByText(new RegExp(String.raw`^업로더: KSA_Uploader_v23\.exe · 0\.6 MB · \d{4}-\d{2}-\d{2} · sha256 ${sha.slice(0, 8)} · v23$`)).waitFor({ timeout: 20_000 });
    await dlg.getByRole('button', { name: '닫기' }).click();

    // 3) 조사자: 패널의 [업로더 내려받기] → 같은 바이트
    await page.evaluate(() => localStorage.clear());
    await login(page, '김봉근', '1111');
    await upload(page).click();
    await panel.getByText('KSA_Uploader_v23.exe · 0.6 MB').waitFor();
    await panel.getByText('내려받은 KSA_Uploader_v23.exe를 바탕화면(또는 C:\\KSA)에 두고 더블클릭').waitFor(); // 55차: 받은 이름 그대로
    const [dl] = await Promise.all([page.waitForEvent('download'), panel.getByRole('button', { name: '업로더 내려받기' }).click()]);
    assert.equal(dl.suggestedFilename(), 'KSA_Uploader_v23.exe');
    assert.ok(readFileSync(await dl.path()).equals(exeBytes));
    await panel.getByText('브라우저 다운로드 목록을 확인하세요', { exact: false }).waitFor();
    assert.ok((await drivePaths(page.request)).includes(`${SYS}설치/KSA_Uploader_v23.exe`)); // 14차: 배치에 맞는 설치 폴더
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 4) exe가 켜짐 → [다시 확인]이 exe 화면을 열고 패널은 닫힌다
  exeUp = true;
  const [popup] = await Promise.all([page.context().waitForEvent('page'), panel.getByRole('button', { name: '이미 설치했어요 — 다시 확인' }).click()]);
  await popup.waitForLoadState();
  assert.equal(popup.url(), 'http://127.0.0.1:47615/');
  await popup.close();
  await panel.waitFor({ state: 'detached' });

  // 5) 처음부터 켜져 있으면 패널 없이 바로 exe 화면
  const [popup2] = await Promise.all([page.context().waitForEvent('page'), upload(page).click()]);
  await popup2.waitForLoadState();
  assert.equal(popup2.url(), 'http://127.0.0.1:47615/');
  assert.equal(await page.getByRole('region', { name: '업로더 설치 안내' }).count(), 0);
});

// ---- 14차: Drive 폴더 정리 — dev_server DRIVE_LAYOUT(old = 옛 배치 미리 있음, 없으면 빈 Drive → 시스템 밑) ----
// 같은 시나리오들을 `DRIVE_LAYOUT=old`로 다시 돌리면(installer·list_txt·map_links·drive_layout) 옛 배치에서도 그대로 되는지 본다.
const SYS = process.env.DRIVE_LAYOUT === 'old' ? 'KSA_조사관리/' : 'KSA_조사관리/시스템/';
const drivePaths = (request, live = false) => apiCall(request, '__test_drive_paths', live ? { live } : {}); // live = 휴지통 빼고(21차)

scenario('drive_layout_files_in_place', async (page) => {
  const paths = await drivePaths(page.request);
  assert.ok(paths.includes(`${SYS}네트워크_링크/테스트시/link.shp`), paths.join(' '));
  assert.ok(paths.includes(`${SYS}조사구역_바운더리/테스트시/txt/ZD_001.txt`));
  // 옮겨 가는 폴더의 파일은 한 배치에만 — 반대쪽에 쪼개져 생긴 게 없다(조사DB·ETC는 언제나 바로 밑)
  const moved = /^KSA_조사관리\/(시스템\/)?(계산용|결과|조사구역_바운더리|네트워크_링크|설치)\//;
  for (const p of paths) {
    const m = p.match(moved);
    if (m) assert.equal(!!m[1], process.env.DRIVE_LAYOUT !== 'old', p);
  }
  assert.ok(paths.every((p) => !p.startsWith('KSA_조사관리/시스템/조사DB') && !p.startsWith('KSA_조사관리/시스템/ETC')));
  // 현황이 그 자리에서 읽는다: [내려받기] txt(링크 SHP 읽기는 map_links·main_road 시나리오가 같은 배치로)
  await login(page, '김봉근', '1111');
  await waitDlReady(page, 'ZD_001');
  const [dl] = await Promise.all([page.waitForEvent('download'), dlBtn(page, 'ZD_001').click()]);
  assert.equal(readFileSync(await dl.path(), 'utf8'), FIXTURE_TXT());
});

// 14차 fix 1: [설정] → Drive 폴더 — 다섯 폴더의 자리(배치에 맞게), 시스템은 dev_server 시드 쓰기로 이미 하나라 [만들기]는 숨김.
scenario('settings_drive_folders', async (page) => {
  await loginAdmin(page);
  await sideClick(page, '설정');
  const box = page.locator('dialog.dlg .drive-folders');
  await box.getByText('시스템 폴더: 1개').waitFor();
  const where = process.env.DRIVE_LAYOUT === 'old' ? '예전 자리' : '시스템 안';
  await box.getByText(`네트워크_링크: ${where}`).waitFor();
  await box.getByText(`조사구역_바운더리: ${where}`).waitFor();
  assert.equal(await box.getByRole('button', { name: '시스템 폴더 만들기' }).isVisible(), false);
  assert.equal(await box.locator('.drive-warn').count(), 0);
  await shots(page, '14-settings-drive-folders');
});

// ---- 10차 외부 API ----
async function openApiDialog(page) {
  await login(page, '배준호', '0000');
  await sideClick(page, '설정');
  await page.getByRole('dialog', { name: '설정' }).getByRole('button', { name: '외부 API' }).click();
  return page.getByRole('dialog', { name: '외부 API' });
}

scenario('api_key_shown_once_then_revoke', async (page) => {
  const dlg = await openApiDialog(page);
  const label = `e2e키${Date.now() % 100000}`;
  await dlg.getByLabel('새 키 이름').fill(label);
  await dlg.getByRole('button', { name: '새 키 만들기' }).click();
  const shown = dlg.getByLabel(`API 키 — ${label}`);
  await shown.waitFor();
  const key = await shown.inputValue();
  assert.match(key, /^ksa_[a-z2-7]{40}$/);
  const row = dlg.locator('.api-row', { hasText: label });
  await row.getByText(`…${key.slice(-4)}`).waitFor();
  const ok = await page.request.get(`${BASE}api/v1/cities`, { headers: { Authorization: `Bearer ${key}` } });
  assert.equal(ok.status(), 200);
  assert.ok((await ok.json()).some((c) => c.name === '테스트시'));
  await shots(page, '10-api');

  // 다시 열면 키 원문은 없다
  await dlg.getByRole('button', { name: '닫기' }).click();
  await page.getByRole('dialog', { name: '설정' }).getByRole('button', { name: '외부 API' }).click();
  const again = page.getByRole('dialog', { name: '외부 API' });
  const row2 = again.locator('.api-row', { hasText: label });
  await row2.waitFor();
  assert.equal(await again.getByLabel(`API 키 — ${label}`).count(), 0);
  await row2.getByRole('button', { name: '끊기' }).click();
  await row2.getByRole('button', { name: '정말 끊기?' }).click();
  await again.locator('.api-row.off', { hasText: label }).getByText('끊김').waitFor();
  const gone = await page.request.get(`${BASE}api/v1/cities`, { headers: { Authorization: `Bearer ${key}` } });
  assert.equal(gone.status(), 401);
});

scenario('api_webhook_create_ping_toggle_delete', async (page) => {
  const dlg = await openApiDialog(page);
  const label = `e2ehook${Date.now() % 100000}`;
  await dlg.getByLabel('웹훅 이름').fill(label);
  await dlg.getByLabel('받는 주소 (https)').fill('http://hooks.test/x');
  await dlg.getByRole('button', { name: '새 웹훅' }).click();
  await dlg.getByText('이름, https 주소, 이벤트(하나 이상)를 넣어 주세요').waitFor();
  await dlg.getByLabel('받는 주소 (https)').fill(`https://hooks.test/${label}`);
  await dlg.getByRole('button', { name: '새 웹훅' }).click();
  const secret = await dlg.getByLabel(`웹훅 서명 비밀값 — ${label}`).inputValue();
  assert.match(secret, /^whsec_[0-9a-f]{48}$/);
  const row = dlg.locator('.api-row', { hasText: label });
  await row.getByText('아직 보낸 적 없음', { exact: false }).waitFor();
  await row.getByRole('button', { name: '테스트 보내기' }).click();
  await dlg.locator('.api-row', { hasText: label }).getByText('ping · 성공(200)', { exact: false }).waitFor();
  const hits = await apiCall(page.request, '__test_webhook_hits', {});
  const ping = hits.find((h) => h.url.endsWith(label) && h.event === 'ping');
  assert.ok(ping, JSON.stringify(hits));
  assert.equal(JSON.parse(ping.body).event, 'ping');

  await dlg.locator('.api-row', { hasText: label }).getByRole('button', { name: '끄기' }).click();
  await dlg.locator('.api-row.off', { hasText: label }).getByRole('button', { name: '켜기' }).waitFor();
  const r = dlg.locator('.api-row', { hasText: label });
  await r.getByRole('button', { name: '삭제' }).click();
  await r.getByRole('button', { name: '정말 삭제?' }).click();
  await dlg.locator('.api-row', { hasText: label }).waitFor({ state: 'detached' });
});

// 103차(사용자 「각 바운더리 속성별로 필터할 수 있게 해줘. 속성 줄에 만들어줘」): 표 머리 칸 = 고르기. 상태·조사자는 위 줄 필터와 같은 값.
scenario('b103_list_col_filters', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId); // ZD_001=진행중, ZD_002=진행예정
  await login(page, '배준호', '0000');
  const list = page.locator('.list');
  await list.locator('tbody tr', { hasText: 'ZD_002' }).waitFor();
  const st = list.getByLabel('상태 거르기');
  assert.equal(await st.evaluate((s) => s.closest('th') != null), true);
  await st.selectOption('진행예정');
  await list.locator('tbody tr', { hasText: 'ZD_001' }).waitFor({ state: 'detached' });
  const pills = await list.locator('tbody tr .status-pill').allTextContents();
  assert.ok(pills.length > 0 && pills.every((t) => t.startsWith('진행예정')), pills.join(','));
  await list.locator('.status-filter.on', { hasText: '진행예정' }).waitFor(); // 위 줄 상태 버튼도 같이
  assert.equal(await list.getByLabel('상태 거르기').evaluate((s) => s.classList.contains('on')), true);
  await list.getByLabel('상태 거르기').selectOption('');
  await list.locator('tbody tr', { hasText: 'ZD_001' }).waitFor();
  // 주차 빈 칸 등 다른 칸도 고르기가 있다
  for (const n of ['조사자', '주차', '연장 km', '시작일', '완료일', '비고']) assert.equal(await list.getByLabel(`${n} 거르기`).count(), 1, n);
  const who = await list.getByLabel('조사자 거르기').evaluate((s) => s.options[1].value);
  await list.getByLabel('조사자 거르기').selectOption(who);
  await page.waitForFunction((w) => document.querySelector('#list-assignee-filter')?.value === w, who); // 위 줄 조사자 고르기도 같이
  // 103차(사용자 「done-day-total 이걸 아예 날짜 선택 밑 칸으로 … 숫자 위에 작게 어떤 연장인지 타이틀」)
  const sec = page.locator('.done-today');
  await sec.locator('.done-day-sum .done-day-total').waitFor();
  const [rowBox, sumBox] = await Promise.all([sec.locator('.done-day').boundingBox(), sec.locator('.done-day-sum').boundingBox()]);
  assert.ok(sumBox.y >= rowBox.y + rowBox.height - 1, JSON.stringify([rowBox, sumBox]));
  assert.equal(await sec.locator('.done-day-sum .done-day-cap').textContent(), '그날 새로 끝낸 링크 연장 (조사자 합 · 주행거리 아님)');
  assert.equal(await sec.locator('.done-day .done-day-total').count(), 0);
  await shots(page, 'b103-list-col-filters');
  await resetBoundaries(page.request, token, cityId);
});

// 103차(사용자 「api, 웹훅 로그도 볼 수 있게 해줘」): [로그 보기] → 조회 API 요청(키 이름·엔드포인트·조건·결과)·웹훅 시도 표.
scenario('b103_api_logs_view', async (page) => {
  const dlg = await openApiDialog(page);
  const label = `e2e로그${Date.now() % 100000}`;
  await dlg.getByLabel('새 키 이름').fill(label);
  await dlg.getByRole('button', { name: '새 키 만들기' }).click();
  const key = await dlg.getByLabel(`API 키 — ${label}`).inputValue();
  assert.equal((await page.request.get(`${BASE}api/v1/summary?city=${encodeURIComponent('테스트시')}`, { headers: { Authorization: `Bearer ${key}` } })).status(), 200);
  await dlg.getByLabel('웹훅 이름').fill(label);
  await dlg.getByLabel('받는 주소 (https)').fill(`https://hooks.test/${label}`);
  await dlg.getByRole('button', { name: '새 웹훅' }).click();
  await dlg.locator('.api-row', { hasText: label }).getByRole('button', { name: '테스트 보내기' }).click();
  await dlg.locator('.api-row', { hasText: label }).getByText('ping · 성공(200)', { exact: false }).waitFor();
  await page.waitForTimeout(300); // 요청 기록은 응답 뒤에 쌓인다
  await dlg.getByRole('button', { name: '로그 보기' }).click();
  const req = dlg.getByRole('table', { name: '조회 API 요청' });
  await req.locator('tr', { hasText: label }).filter({ hasText: 'summary' }).first().waitFor();
  assert.ok((await req.locator('tr', { hasText: label }).first().textContent()).includes('200'));
  await dlg.getByRole('table', { name: '웹훅 보내기' }).locator('tr', { hasText: label }).filter({ hasText: 'ping' }).first().waitFor();
  await dlg.getByRole('button', { name: '새로고침' }).waitFor();
  await shots(page, 'b103-api-logs');
});

// 104차(사용자 「업로드 된 것들 폴더 이름을 … 페이지에서 바꿀 수 있는 방법도 … 관리자나 admin만」): 제출 날짜 줄 [이름 바꾸기](관리자만) →
// 대화상자에서 올린 이름 → 새 이름(그날 제출 없는 조사자만) → 배지가 새 이름으로. 조사자에겐 버튼이 없다.
scenario('b104_upload_rename', async (page) => {
  const token = await adminLogin(page.request);
  await resetSubmission(page.request, '김봉근');
  await resetSubmission(page.request, '배준호');
  try {
    await markDone(page.request, '김봉근', '1111');
    await loginAdmin(page);
    const today = page.locator('.today');
    await today.locator('.pill.ok', { hasText: '김봉근' }).waitFor();
    await today.locator('.sub-nav').getByRole('button', { name: '이름 바꾸기' }).click();
    const dlg = page.getByRole('dialog', { name: '업로드 이름 바꾸기' });
    await dlg.getByLabel('올린 이름').selectOption('김봉근');
    assert.equal(await dlg.getByLabel('새 이름').locator('option', { hasText: '김봉근' }).count(), 0); // 그날 낸 사람은 새 이름 후보가 아님
    await dlg.getByLabel('새 이름').selectOption('배준호');
    await shots(page, 'b104-upload-rename');
    await dlg.getByRole('button', { name: '바꾸기' }).click();
    const done = page.getByRole('dialog', { name: '업로드 이름을 바꿨습니다' });
    await done.getByText('김봉근 → 배준호', { exact: false }).waitFor();
    await done.getByRole('button', { name: '확인' }).click();
    const dash = await apiCall(page.request, 'dashboard', {}, token);
    assert.equal(dash.submissions.some((x) => x.name === '김봉근'), false);
    assert.equal(dash.submissions.find((x) => x.name === '배준호')?.state, '없음');
    await today.locator('.pill.ok', { hasText: '배준호' }).waitFor();

    await logout(page);
    await login(page, '김봉근', '1111');
    await page.locator('.today .sub-nav').waitFor();
    assert.equal(await page.locator('.today').getByRole('button', { name: '이름 바꾸기' }).count(), 0);
  } finally {
    await resetSubmission(page.request, '김봉근');
    await resetSubmission(page.request, '배준호');
  }
});

// ---- 11차 A: [전체] 탭 ----
// 맨 앞 고정 탭 [전체] → 모든 도시 KPI·도시별 표(합계 줄)·한 지도(모든 도시 바운더리, 링크 없음). 줄 클릭·지도 [이 도시로 가기] → 그 도시.
// 해시 #city=all(새로고침 유지, &view=map 전체 보기도), 390px 가로 스크롤 없음. 자기 도시를 만들고 끝나면 지운다.
scenario('overview_all_tab', async (page) => {
  const token = await adminLogin(page.request);
  const name = `개요시${Date.now() % 100000}`;
  const cityId = await newCity(page.request, token, name);
  const ring = [[39.1, 21.4], [39.12, 21.4], [39.12, 21.42], [39.1, 21.4]];
  await apiCall(page.request, 'boundaries_upsert', { city_id: cityId, rows: [{ bid: 'OV_1', polygon: [ring], link_count: 0, length_m: 2500, kind: 'alley' }] }, token);
  try {
    await login(page, '배준호', '0000');
    await page.locator('.tab.on').waitFor();
    assert.equal(await page.locator('nav.tabs .tab').first().innerText(), '전체'); // 맨 앞 고정
    assert.equal(await page.evaluate(() => location.hash), ''); // 해시 없으면 예전처럼 첫 도시
    await page.locator('nav.tabs .tab-all').click();
    await page.locator('.tab-all.on').waitFor();
    assert.equal(await page.evaluate(() => location.hash), '#city=all');

    const ov = await apiCall(page.request, 'overview', {}, token);
    const t = overviewTotals(ov.rows);
    assert.equal(await page.locator('.ov-kpi .big').innerText(), pct(t.done_m, t.total_m));
    // 41차 → 46차: 상태별 개수는 숫자 띠 밑 상태 비율 막대의 범례 — 완료·진행중·진행예정 차례, 넷째 칸 = 합
    assert.deepEqual(await page.locator('.ov-kpi .status-legend b').allInnerTexts(), [t.counts.완료, t.counts.진행중, t.counts.진행예정].map(String));
    assert.equal(await page.locator('.ov-kpi .kpi-fig').nth(1).locator('.val').innerText(), `${km(t.total_m)}km`); // 61차: 바운더리 수 칸은 뺐다 — 고리 옆 총 연장
    assert.equal(await page.locator('.ov-table tbody tr').count(), ov.rows.length);
    const total = await page.locator('.ov-total td').allInnerTexts();
    assert.deepEqual(total.slice(0, 4), ['합계', '', km(t.total_m), km(t.done_m)]);
    const mine = page.locator('.ov-row', { hasText: name });
    assert.equal((await mine.locator('td').nth(2).innerText()), '2.50');
    // 지도: 모든 도시 바운더리(테스트시 + 이 도시 — 둘 이상), 링크·[전체 바운더리 보기] 없음
    const rings = ov.rows.flatMap((r) => r.boundaries).reduce((n, b) => n + (b.polygon ?? []).filter((x) => x.length).length, 0);
    await page.waitForFunction((k) => document.querySelectorAll('.map-canvas .leaflet-overlay-pane path.bnd-alley, .map-canvas .leaflet-overlay-pane path.bnd-main').length === k, rings);
    assert.ok(ov.rows.filter((r) => r.boundaries.some((b) => b.polygon?.length)).length >= 2);
    // 27차: 링크는 [링크 보기]를 눌러야(처음 열기는 가볍게) — [링크 SHP 열기]·[전체 바운더리 보기]는 없음
    await (await mapTools(page), page.locator('.map-ov-links')).getByRole('button', { name: '링크 보기' }).waitFor();
    assert.equal(await page.locator('.map-link-pick').isVisible(), false);
    assert.equal(await page.locator('.map-showall').isVisible(), false);
    // 이 도시 바운더리를 누르면 도시·bid 안내 + [이 도시로 가기]
    // 다른 시나리오가 만든 도시 바운더리가 겹칠 수 있어 화면 좌표 클릭 대신 그 폴리곤(툴팁 글로 찾음)에 click을 쏜다
    const fired = await page.evaluate((tip) => {
      const m = document.querySelector('.map-canvas').__lmap;
      const l = Object.values(m._layers).find((x) => x.getTooltip?.()?.getContent?.()?.includes?.(tip));
      l?.fire('click');
      return !!l;
    }, `${name} · OV_1`);
    assert.ok(fired, 'pick');
    await page.locator('.map-pick').getByText(`${name} · OV_1 · 진행예정 · 2.50 km`).waitFor();
    await page.locator('.map-pick').getByRole('button', { name: '이 도시로 가기' }).click();
    await page.locator('.tab.on', { hasText: name }).waitFor();
    assert.equal(await page.evaluate(() => location.hash), `#city=${cityId}`);
    // 줄 클릭 → 그 도시
    await page.locator('nav.tabs .tab-all').click();
    await page.locator('.ov-row', { hasText: '테스트시' }).locator('td').nth(3).click();
    await page.locator('.tab.on', { hasText: '테스트시' }).waitFor();
    // 해시 새로고침 + 지도 전체 보기
    await page.locator('nav.tabs .tab-all').click();
    await page.locator('.ov-kpi').waitFor();
    await page.reload();
    await page.locator('.tab-all.on').waitFor();
    await page.locator('.ov-total').waitFor();
    await fullBtn(page).click();
    await page.locator('.map-card.map-full').waitFor();
    assert.equal(await page.evaluate(() => location.hash), '#city=all&view=map');
    await page.reload();
    await page.locator('.map-card.map-full').waitFor();
    await backBtn(page).click();
    assert.equal(await page.evaluate(() => location.hash), '#city=all');
    // 60초 새로고침 경로 — 폴리곤 없이 가볍게 받고(받아 둔 폴리곤을 붙임) 같은 화면·같은 바운더리 그대로
    const lightReq = page.waitForRequest((r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'overview' && r.postDataJSON()?.polygons === false);
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
    await lightReq;
    await page.waitForTimeout(300);
    await page.locator('.ov-total').waitFor();
    await page.waitForFunction((k) => document.querySelectorAll('.map-canvas .leaflet-overlay-pane path.bnd-alley, .map-canvas .leaflet-overlay-pane path.bnd-main').length === k, rings);
    // 휴대폰 폭
    await page.setViewportSize({ width: 390, height: 800 });
    await page.waitForTimeout(200);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
    await shots(page, '32-overview');
  } finally {
    await apiCall(page.request, 'city_delete', { city_id: cityId, confirm_name: name, trash_drive: false }, token);
  }
});

// 리뷰 fix round 1: 도시 리스트를 본 뒤 [전체]로 와도 새로고침이 지도 색·고른 안내를 바꾼다(C1·M3), [전체]에서도 시트 도시
// '다시 맞추기'(I1), 폴리곤 없는 시트 도시 바운더리는 '지도에 없는 바운더리'로 안 셈(M2), 늦게 온 [전체] 응답이 고른 도시를
// 덮지 않음(I3), ≤900px 표 가로 스크롤이 새로고침에도 그대로(M1).
scenario('overview_refresh_and_races', async (page) => {
  const token = await adminLogin(page.request);
  const stamp = Date.now() % 100000;
  const name = `개요새${stamp}`;
  const sheetName = `개요시트${stamp}`;
  const cityId = await newCity(page.request, token, name);
  const sheetId = await newCity(page.request, token, sheetName);
  const ring = [[39.2, 21.5], [39.22, 21.5], [39.22, 21.52], [39.2, 21.5]];
  await apiCall(page.request, 'boundaries_upsert', { city_id: cityId, rows: [{ bid: 'OV_2', polygon: [ring], link_count: 0, length_m: 1200, kind: 'alley' }] }, token);
  await apiCall(page.request, 'sheet_city_boundaries', { city_id: sheetId, rows: [{ bid: 'SH_1', length_m: 900 }] }, token);
  const layerInfo = (tip) =>
    page.evaluate((t) => {
      const m = document.querySelector('.map-canvas').__lmap;
      const l = Object.values(m._layers).find((x) => x.getTooltip?.()?.getContent?.()?.includes?.(t));
      return l ? { color: l.options.color, fill: l.options.fillColor, tip: l.getTooltip().getContent() } : null;
    }, tip);
  try {
    await login(page, '배준호', '0000');
    await page.locator('.list tbody tr').first().waitFor(); // 첫 도시 리스트가 먼저 그려진다(filter:change)
    await page.locator('nav.tabs .tab-all').click();
    await page.locator('.ov-total').waitFor();
    await page.waitForFunction((t) => {
      const m = document.querySelector('.map-canvas')?.__lmap;
      return m && Object.values(m._layers).some((x) => x.getTooltip?.()?.getContent?.()?.includes?.(t));
    }, `${name} · OV_2`);
    assert.equal(await page.locator('.map-unmapped').count(), 0); // M2: 시트 도시의 지도 없는 SH_1을 세지 않음
    const before = await layerInfo(`${name} · OV_2`);
    await page.evaluate((t) => {
      const m = document.querySelector('.map-canvas').__lmap;
      Object.values(m._layers).find((x) => x.getTooltip?.()?.getContent?.()?.includes?.(t)).fire('click');
    }, `${name} · OV_2`);
    await page.locator('.map-pick').getByText(`${name} · OV_2 · 진행예정 · 1.20 km`).waitFor();

    // C1·M3: 다른 사람이 완료로 바꿈 → 60초 새로고침 경로 → 지도 색·툴팁·고른 안내가 새 상태
    await apiCall(page.request, 'set_manual_done', { city_id: cityId, bid: 'OV_2', done: true }, token);
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
    await page.locator('.map-pick').getByText(`${name} · OV_2 · 완료 · 1.20 km`).waitFor();
    const after = await layerInfo(`${name} · OV_2`);
    assert.notEqual(after.color, before.color);
    assert.equal(after.color, after.fill); // 58차 기본 '상태 색' — 선도 상태 색
    assert.match(after.tip, / · 완료(<\/span>|$)/); // 78차: 말풍선 = HTML 두 줄

    // I1: [전체]에서 [시트에서 도시 만들기] — 기존 시트 도시는 '(다시 맞추기)'로 고를 수 있다
    await sideClick(page, '시트에서 도시 만들기');
    const dlg = page.locator('dialog.dlg');
    await dlg.locator('#sheet-city-target option', { hasText: `${sheetName} (다시 맞추기)` }).waitFor({ state: 'attached' });
    await page.keyboard.press('Escape');
    await dlg.waitFor({ state: 'detached' });

    // M1: ≤900px 표 가로 스크롤이 새로고침 뒤에도 그대로
    await page.setViewportSize({ width: 390, height: 800 });
    await page.evaluate(() => (document.querySelector('.ov-table .scroll').scrollLeft = 150));
    const left0 = await page.evaluate(() => document.querySelector('.ov-table .scroll').scrollLeft);
    assert.ok(left0 > 0);
    const light = page.waitForResponse((r) => r.url().endsWith('/api') && r.request().postDataJSON()?.action === 'overview');
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
    await light;
    await page.waitForTimeout(200);
    assert.equal(await page.evaluate(() => document.querySelector('.ov-table .scroll').scrollLeft), left0);
    await page.setViewportSize({ width: 1280, height: 800 });

    // I3: [전체] 응답이 늦는 사이 도시를 누르면 그 도시가 남는다(늦은 [전체] 응답은 버림)
    await page.locator('nav.tabs .tab', { hasText: '테스트시' }).click();
    await page.locator('.tab.on', { hasText: '테스트시' }).waitFor();
    let release;
    const gate = new Promise((r) => (release = r));
    await page.route('**/api', async (route) => {
      if (jsonBody(route.request()).action === 'overview') await gate;
      await route.continue();
    });
    const slow = page.waitForResponse((r) => r.url().endsWith('/api') && jsonBody(r.request()).action === 'overview');
    await page.locator('nav.tabs .tab-all').click();
    await page.locator('nav.tabs .tab', { hasText: name }).click();
    await page.locator('.tab.on', { hasText: name }).waitFor();
    release();
    await slow;
    await page.waitForTimeout(300);
    await page.unroute('**/api');
    assert.equal(await page.locator('.tab.on', { hasText: name }).count(), 1);
    assert.equal(await page.locator('.ov-total').count(), 0);
    assert.equal(await page.evaluate(() => location.hash), `#city=${cityId}`);

    // N1: [전체] 첫 로드가 오는 중에 60초 폴링(refresh)이 돌아도 사용자가 누른 [전체]가 남고, 다음 폴링도 [전체]
    let release2;
    const gate2 = new Promise((r) => (release2 = r));
    await page.route('**/api', async (route) => {
      if (route.request().postDataJSON()?.action === 'overview') await gate2;
      await route.continue();
    });
    const held = page.waitForRequest((r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'overview');
    await page.locator('nav.tabs .tab-all').click();
    await held;
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
    await page.waitForTimeout(300);
    release2();
    await page.locator('.tab-all.on').waitFor();
    await page.locator('.ov-total').waitFor();
    await page.unroute('**/api');
    assert.equal(await page.evaluate(() => location.hash), '#city=all');
    const nextPoll = page.waitForRequest((r) => r.url().endsWith('/api') && ['overview', 'dashboard'].includes(r.postDataJSON()?.action));
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
    assert.equal((await nextPoll).postDataJSON().action, 'overview');
    await page.waitForTimeout(300);
    await page.locator('.tab-all.on').waitFor();
    assert.equal(await page.locator('.ov-total').count(), 1);
  } finally {
    await apiCall(page.request, 'city_delete', { city_id: cityId, confirm_name: name, trash_drive: false }, token);
    await apiCall(page.request, 'city_delete', { city_id: sheetId, confirm_name: sheetName, trash_drive: false }, token);
  }
});

// ---- 27차: [전체]에서 한 도시 링크(경량 파일만) + 바운더리 이름 크기·숨김 ----
const NO_COMPACT = '이 도시는 아직 링크 경량 파일이 없습니다 — 관리자가 도시 탭을 한 번 열면 만들어집니다';
const linkFilesCalls = (page) => {
  const ids = [];
  page.on('request', (r) => {
    const b = r.url().endsWith('/api') ? r.postDataJSON?.() : null;
    if (b?.action === 'link_files') ids.push(b.city_id);
  });
  return ids;
};
const ovLinks = (page) => page.locator('.map-ov-links');

// [전체] 처음 열기는 링크를 안 받는다. [링크 보기]: 경량 파일이 없으면 안내만(원본 SHP·DBF 안 받음), 관리자가 도시 탭을 열어
// 경량이 생기면 .ksl만 받아 그 도시 링크를 그 도시 완료 색으로. 다른 도시로 바꾸면 앞 도시 링크를 놓는다. 떠나면 비운다.
scenario('b27_overview_links_compact_only', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await setManualDone(page.request, token, cityId, 'ZD_001', true);
  await apiCall(page.request, 'city_set_main_road_k', { city_id: cityId, road_k: [1, 2, 3, 8] }, token); // 리뷰 I1: 그 도시 메인 등급
  const name = `링크없는시${Date.now() % 100000}`;
  const other = await newCity(page.request, token, name);
  const ring = [[39.3, 21.6], [39.32, 21.6], [39.32, 21.62], [39.3, 21.6]];
  await apiCall(page.request, 'boundaries_upsert', { city_id: other, rows: [{ bid: 'NL_1', polygon: [ring], link_count: 0, length_m: 900, kind: 'alley' }] }, token);
  try {
    await linkCompact(page.request, { drop: true, tail: false });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const gets = assetGets(page);
    const lf = linkFilesCalls(page);
    await login(page, '김봉근', '1111'); // 조사자
    await openMap(page); // 36차: 조사자는 지도가 접혀 시작 — 펼쳐야 지도를 만든다
    await waitLinks(page, 'all', 10); // 도시 탭(경량 없음 → 원본)
    await page.locator('nav.tabs .tab-all').click();
    await page.locator('.ov-total').waitFor();
    await (await mapTools(page), ovLinks(page)).getByRole('button', { name: '링크 보기' }).waitFor();
    // 29차: 도시 탭에서 푼 링크는 메모리에 남아 [링크 보기]가 받지 않고 바로 띄운다 — 경량 없음 안내를 보려고 새로 연다
    await page.reload();
    await page.locator('.ov-total').waitFor();
    await (await mapTools(page), ovLinks(page)).getByRole('button', { name: '링크 보기' }).waitFor();
    gets.length = 0;
    lf.length = 0;
    await page.waitForTimeout(300);
    assert.deepEqual([gets, lf], [[], []]); // [전체] 처음 열기 = 링크 안 받음
    assert.equal(await linkCount(page, 'all'), 0); // 도시 탭 링크는 놓았다
    const opts = await (await mapTools(page), ovLinks(page)).getByLabel('링크를 볼 도시').locator('option').allTextContents();
    assert.deepEqual(opts.slice(0, 2), ['전체 도시', '지도 가운데 도시']); // 29차: 기본 = 전체 도시
    assert.ok(opts.includes('테스트시') && opts.includes(name), opts.join());

    // 경량 없음 → 안내만, 아무것도 안 받음
    await (await mapTools(page), ovLinks(page)).getByLabel('링크를 볼 도시').selectOption({ label: '테스트시' });
    await (await mapTools(page), ovLinks(page)).getByRole('button', { name: '링크 보기' }).click();
    await page.locator('.map-link-hint', { hasText: NO_COMPACT }).waitFor({ state: 'attached' });
    assert.deepEqual([gets, lf], [[], [cityId]]);
    assert.equal(await linkCount(page, 'all'), 0);

    // 관리자가 도시 탭을 한 번 연다 → 경량 생김
    const ctx = await page.context().browser().newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const adm = await ctx.newPage();
      await login(adm, '배준호', '0000');
      await waitLinks(adm, 'all', 10);
    } finally {
      await ctx.close();
    }
    const compact = await waitCompact(page.request, token, cityId);

    await (await mapTools(page), ovLinks(page)).getByRole('button', { name: '링크 보기' }).click();
    await waitLinks(page, 'all', 10);
    await waitDone(page);
    assert.equal(await linkCount(page, 'done'), 6); // 테스트시 ZD_001 완료 안 링크 — 도시 탭과 같다
    assert.deepEqual(gets, [compact.name]); // 경량만(SHP·DBF 없음)
    await page.locator('.map-link-hint', { hasText: '테스트시 링크 10개' }).waitFor({ state: 'attached' });
    assert.equal(await linkCount(page, 'main'), 4); // 리뷰 I1: 도시 탭과 같은 메인 등급(1·2·3·8 → 0·3·4·8)
    assert.equal(await page.locator('.map-link-class.main', { hasText: 'RK8' }).count(), 1);
    await (await mapTools(page)).getByRole('button', { name: '링크', exact: true }).waitFor(); // 끄고 켜기
    assert.ok((await page.locator('.map-link-classes label').count()) > 0); // 종별 고르기도 같다
    await page.locator('.map-card').scrollIntoViewIfNeeded();
    await shots(page, '33-overview-links');
    await page.setViewportSize({ width: 1280, height: 800 }); // shots가 390px로 두고 간다 — 화면 안 링크 수가 줄어든다
    await waitLinks(page, 'all', 10);
    await linkClass(page, 7).uncheck(); // 사람이 고친 체크는 60초 새로고침에도 그대로
    await waitLinks(page, 'all', 9);

    // 60초 새로고침 — 링크·완료 색 그대로, 더 안 받음
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
    await page.waitForTimeout(500);
    assert.equal(await linkCount(page, 'all'), 9);
    assert.equal(await linkClass(page, 7).isChecked(), false);
    assert.equal(await linkCount(page, 'main'), 4);
    assert.deepEqual(gets, [compact.name]);
    await linkClass(page, 7).check();
    await waitLinks(page, 'all', 10);
    assert.equal(await linkCount(page, 'done'), 6); // 완료 색도 그대로

    // 바운더리를 누르면 그 도시가 골라진다 → 링크 SHP가 없는 도시: 앞 도시 링크를 놓고 안내
    const fired = await page.evaluate((tip) => {
      const m = document.querySelector('.map-canvas').__lmap;
      const l = Object.values(m._layers).find((x) => x.getTooltip?.()?.getContent?.()?.includes?.(tip));
      l?.fire('click');
      return !!l;
    }, `${name} · NL_1`);
    assert.ok(fired);
    assert.equal(await (await mapTools(page), ovLinks(page)).getByLabel('링크를 볼 도시').inputValue(), String(other));
    // 리뷰 M2: 사람이 고른 도시는 60초 새로고침(안내 상자 다시 쓰기)이 되돌리지 않는다
    await (await mapTools(page), ovLinks(page)).getByLabel('링크를 볼 도시').selectOption({ label: '테스트시' });
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
    await page.waitForTimeout(500);
    await page.locator('.map-pick').getByText(`${name} · NL_1`).waitFor();
    assert.equal(await (await mapTools(page), ovLinks(page)).getByLabel('링크를 볼 도시').inputValue(), String(cityId));
    await (await mapTools(page), ovLinks(page)).getByLabel('링크를 볼 도시').selectOption({ label: name });
    await (await mapTools(page), ovLinks(page)).getByRole('button', { name: '링크 보기' }).click();
    await page.locator('.map-link-hint', { hasText: `${name}: 올린 링크 SHP가 없습니다` }).waitFor(); // 리뷰 I3: 팝오버 밖에 보인다
    assert.equal(await linkCount(page, 'all'), 0);
    assert.deepEqual(gets, [compact.name]);

    // 다시 테스트시 → 보관본(다시 안 받음). 도시 탭으로 갔다 오면 [전체]는 다시 빈 채로
    await (await mapTools(page), ovLinks(page)).getByLabel('링크를 볼 도시').selectOption({ label: '테스트시' });
    await (await mapTools(page), ovLinks(page)).getByRole('button', { name: '링크 보기' }).click();
    await waitLinks(page, 'all', 10);
    assert.deepEqual(gets, [compact.name]);
    await page.locator('.ov-row', { hasText: name }).locator('td').nth(3).click();
    await page.locator('.tab.on', { hasText: name }).waitFor();
    await page.locator('nav.tabs .tab-all').click();
    await page.locator('.ov-total').waitFor();
    await page.waitForTimeout(300);
    assert.equal(await linkCount(page, 'all'), 0);
    assert.equal(await page.locator('.map-link-hint', { hasText: '링크' }).count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await setManualDone(page.request, token, cityId, 'ZD_001', false);
    await apiCall(page.request, 'city_set_main_road_k', { city_id: cityId, road_k: [1, 2, 3] }, token);
    await apiCall(page.request, 'city_delete', { city_id: other, confirm_name: name, trash_drive: false }, token);
  }
});

// 이름 크기·숨김: 사람마다(이 브라우저), 새로고침해도, 도시 탭·[전체] 둘 다, 구글 엔진도. 숨겨도 누르기·안내는 그대로.
// 관리자 기본값(map_style label.size)은 안 고른 사람에게.
const labelPx = (page, sel = '.map-canvas .bnd-label:not(.bnd-label-main) span') =>
  page.locator(sel).first().evaluate((e) => getComputedStyle(e).fontSize);
const sizeBox = (page) => page.locator('.map-layers').getByLabel('바운더리 이름 크기');

scenario('b27_label_size_hide_persist', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  try {
    await login(page, '김봉근', '1111');
    await openMap(page); // 36차: 조사자는 지도가 접혀 시작 — 펼쳐야 지도를 만든다
    await page.locator('.map-canvas .bnd-label:not(.bnd-label-main)').first().waitFor({ timeout: MAP_WAIT }); // 35차: 겹치는 이름은 건너뛰므로(여러 도시 [전체]) 아무 골목길 이름
    assert.equal(await labelPx(page), '11px'); // 기본 = 예전 모양
    assert.equal(await page.locator('.map-ov-links').isVisible(), false); // [링크 보기]는 [전체]에만
    assert.equal(await labelPx(page, '.map-canvas .bnd-label-main span'), '10px');
    assert.equal(await (await mapTools(page), sizeBox(page)).inputValue(), '11');
    if (process.env.SHOTS) await page.locator('.map-card').screenshot({ path: `${SHOTS}web-34-map-label-11.png` });
    await (await mapTools(page), sizeBox(page)).selectOption({ label: '아주 크게' });
    assert.equal(await labelPx(page), '18px'); // 바로
    assert.equal(await labelPx(page, '.map-canvas .bnd-label-main span'), '17px');
    if (process.env.SHOTS) await page.locator('.map-card').screenshot({ path: `${SHOTS}web-34-map-label-18.png` });
    await page.reload();
    await page.locator('.map-canvas .bnd-label:not(.bnd-label-main)').first().waitFor({ timeout: MAP_WAIT }); // 35차: 겹치는 이름은 건너뛰므로(여러 도시 [전체]) 아무 골목길 이름
    assert.equal(await labelPx(page), '18px'); // 새로고침해도
    assert.equal(await (await mapTools(page), sizeBox(page)).inputValue(), '18');
    await page.locator('nav.tabs .tab-all').click();
    await page.locator('.ov-total').waitFor();
    await page.locator('.map-canvas .bnd-label:not(.bnd-label-main)').first().waitFor({ timeout: MAP_WAIT }); // 35차: 겹치는 이름은 건너뛰므로(여러 도시 [전체]) 아무 골목길 이름
    assert.equal(await labelPx(page), '18px'); // [전체]도

    // 숨김 — 이름 없음, 바운더리 누르기·안내는 그대로
    await (await mapTools(page), sizeBox(page)).selectOption({ label: '숨김' });
    assert.equal(await page.locator('.map-canvas .bnd-label').count(), 0);
    if (process.env.SHOTS) await page.locator('.map-card').screenshot({ path: `${SHOTS}web-34-map-label-hidden.png` });
    await page.evaluate(() => {
      const m = document.querySelector('.map-canvas').__lmap;
      Object.values(m._layers).find((x) => x.getTooltip?.()?.getContent?.()?.includes?.('테스트시 · ZD_002'))?.fire('click');
    });
    await page.locator('.map-pick').getByText(/^테스트시 · ZD_002 · /).waitFor();
    await page.reload();
    await page.locator('.ov-total').waitFor();
    await mapPaths(page).first().waitFor({ timeout: MAP_WAIT });
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.map-canvas .bnd-label').count(), 0); // 숨김도 새로고침해도
    assert.equal(await (await mapTools(page), sizeBox(page)).inputValue(), '0');
    await page.goto(`${BASE}#city=${cityId}`);
    await page.reload();
    await mapPaths(page).first().waitFor({ timeout: MAP_WAIT });
    await page.evaluate(() => { // 도시 탭: 지도 누르기 → 행 선택 그대로
      const m = document.querySelector('.map-canvas').__lmap;
      Object.values(m._layers).find((x) => x.getTooltip?.()?.getContent?.()?.includes?.('ZD_001 · '))?.fire('click');
    });
    await page.locator('.list tbody tr.selected', { hasText: 'ZD_001' }).waitFor();
    assert.equal(await page.locator('.map-canvas .bnd-label').count(), 0);

    // 다른 사람(같은 브라우저) = 자기 값(안 골랐으면 관리자 기본값). 관리자 기본값 14
    const style = structuredClone(DEFAULT_MAP_STYLE);
    style.label.size = 14;
    await apiCall(page.request, 'settings_set', { key: 'map_style', value: style }, token);
    await logout(page);
    await loginAt(page, `${BASE}?gmaps=fake`, '배준호', '0000'); // 구글 엔진
    await page.locator('.map-canvas .gmap-label:not(.bnd-label-main)').first().waitFor({ timeout: MAP_WAIT }); // 35차: 겹치는 이름은 건너뛰므로 아무 골목길 이름
    assert.equal(await labelPx(page, '.map-canvas .gmap-label:not(.bnd-label-main) span'), '14px');
    assert.equal(await (await mapTools(page), sizeBox(page)).inputValue(), '14');
    await (await mapTools(page), sizeBox(page)).selectOption({ label: '작게' });
    assert.equal(await labelPx(page, '.map-canvas .gmap-label:not(.bnd-label-main) span'), '10px');
    await (await mapTools(page), sizeBox(page)).selectOption({ label: '숨김' });
    assert.equal(await page.locator('.map-canvas .gmap-label').count(), 0);
    await page.reload();
    await page.locator('.list tbody tr', { hasText: 'ZD_001' }).waitFor();
    await page.waitForTimeout(500);
    assert.equal(await page.locator('.map-canvas .gmap-label').count(), 0);
    assert.equal(await (await mapTools(page), sizeBox(page)).inputValue(), '0');
    await page.evaluate(() => {
      const p = [...window.__gm.polygons].find((x) => x.opts.clickable && x.opts.zIndex === 2); // 골목길
      google.maps.event.trigger(p, 'click', { latLng: null });
    });
    await page.locator('.list tbody tr.selected').waitFor(); // 숨겨도 누르기 그대로
    assert.match(await page.evaluate(() => window.__gm.info.content.textContent), / · /);

    // 관리자 [지도 설정]: 이름 크기 기본값 고르기(저장 = 모두의 기본값), 사람 값이 먼저
    await (await mapTools(page)).getByRole('button', { name: '지도 설정' }).click();
    const dlg = page.locator('dialog.map-style-dlg');
    assert.equal(await dlg.locator('#ms-label-size').inputValue(), '14');
    await dlg.locator('#ms-label-size').selectOption({ label: '아주 크게' });
    // 리뷰 M4: 대화상자가 열린 동안은 고르는 기본값이 내 지도에도 보인다(내가 숨김을 골랐어도)
    await page.locator('.map-canvas .gmap-label:not(.bnd-label-main)').first().waitFor({ timeout: MAP_WAIT }); // 35차: 겹치는 이름은 건너뛰므로 아무 골목길 이름
    assert.equal(await labelPx(page, '.map-canvas .gmap-label:not(.bnd-label-main) span'), '18px');
    await dlg.getByRole('button', { name: '저장' }).click();
    await dlg.waitFor({ state: 'detached' });
    const saved = await apiCall(page.request, 'map_settings', {}, token);
    assert.equal(saved.map_style.label.size, 18);
    assert.equal(await page.locator('.map-canvas .gmap-label').count(), 0); // 닫으면 다시 내가 고른 숨김
    assert.equal(await (await mapTools(page), sizeBox(page)).inputValue(), '0');

    // 리뷰 M5 → 41차: 지도 도구는 어느 폭에서나 [레이어·설정] 팝오버 하나(지도 위엔 버튼만)
    await page.setViewportSize({ width: 390, height: 800 });
    const tool = page.locator('.map-card').getByRole('button', { name: '레이어·설정' });
    if ((await tool.getAttribute('aria-expanded')) === 'true') await tool.click(); // 앞에서 열어 둔 것 닫기
    await tool.waitFor();
    assert.equal(await tool.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('.map-layers').getByRole('button', { name: '골목길', exact: true }).isVisible(), false);
    assert.equal(await page.locator('.map-layers').getByLabel('바운더리 이름 크기').isVisible(), false);
    await tool.click();
    assert.equal(await tool.getAttribute('aria-expanded'), 'true');
    assert.equal(await page.locator('.map-layers').getByRole('button', { name: '골목길', exact: true }).isVisible(), true);
    assert.equal(await page.locator('.map-layers').getByLabel('바운더리 이름 크기').isVisible(), true);
    await tool.click();
    assert.equal(await page.locator('.map-layers').getByLabel('바운더리 이름 크기').isVisible(), false);
    await shots(page, '35-map-tools-compact');
    await page.setViewportSize({ width: 1280, height: 800 });
    assert.equal(await tool.isVisible(), true); // 41차: 넓은 폭에도 같은 버튼(닫혀 있음)
    assert.equal(await page.locator('.map-layers').getByLabel('바운더리 이름 크기').isVisible(), false);
  } finally {
    await resetMapStyle(page.request, token);
  }
});

// ---- 12차: 폴리곤 브라우저 보관 + 마지막 본 화면으로 시작 ----
// 도시를 본 뒤 해시 없이 다시 열면 그 도시, 그 열기·새로고침은 폴리곤 없이(polygons:false) 받아 보관본을 붙인다. 바운더리
// 모양을 다시 가져오면 다음 새로고침에 새 모양(rev가 바뀌어 폴리곤까지 다시). [전체]도 같다. 한 브라우저 두 사람은 각자 화면.
scenario('b12_poly_cache_last_view', async (page) => {
  const token = await adminLogin(page.request);
  const name = `보관시${Date.now() % 100000}`;
  const cityId = await newCity(page.request, token, name);
  const ring = (d) => [[39.3 + d, 21.6], [39.32 + d, 21.6], [39.32 + d, 21.62], [39.3 + d, 21.6]];
  await apiCall(page.request, 'boundaries_upsert', { city_id: cityId, rows: [{ bid: 'PC_1', polygon: [ring(0)], link_count: 0, length_m: 900, kind: 'alley' }] }, token);
  const sent = [];
  page.on('request', (r) => {
    const b = r.url().endsWith('/api') ? r.postDataJSON() : null;
    if (b?.action === 'dashboard' || b?.action === 'overview') sent.push(b);
  });
  const heavy = (action) => sent.filter((b) => b.action === action && b.polygons !== false).length;
  const hasLng = (lng) =>
    page.waitForFunction((x) => {
      const m = document.querySelector('.map-canvas')?.__lmap;
      return m && Object.values(m._layers).some((l) => l.getLatLngs && l.getTooltip?.() && Math.abs(l.getLatLngs().flat(3)[0].lng - x) < 1e-9);
    }, lng, { timeout: MAP_WAIT });
  const logoutHere = () => logout(page); // 같은 탭 그대로(리뷰 I1)
  const loginHere = async (who, pin) => {
    await page.getByLabel('이름').selectOption(who);
    await page.getByLabel('PIN').fill(pin);
    await page.getByRole('button', { name: '들어가기' }).click();
  };
  try {
    await login(page, '배준호', '0000');
    await page.locator('.tab.on').waitFor();
    await page.locator('nav.tabs .tab', { hasText: name }).click();
    await page.locator('.tab.on', { hasText: name }).waitFor();
    await hasLng(39.3);

    // 해시 없이 다시 열기 → 그 도시, 폴리곤 없이 받아 보관본으로
    sent.length = 0;
    await page.goto(BASE);
    await page.locator('.tab.on', { hasText: name }).waitFor();
    assert.equal(await page.evaluate(() => location.hash), `#city=${cityId}`);
    await hasLng(39.3);
    assert.ok(sent.some((b) => b.action === 'dashboard' && b.polygons === false));
    assert.equal(heavy('dashboard'), 0, JSON.stringify(sent));

    // 60초 새로고침 = 폴리곤 없음(응답에 polygon 없음)
    sent.length = 0;
    const resp = page.waitForResponse((r) => r.url().endsWith('/api') && r.request().postDataJSON()?.action === 'dashboard');
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
    assert.equal((await (await resp).text()).includes('"polygon"'), false);
    await page.waitForTimeout(300);
    assert.equal(heavy('dashboard'), 0);

    // 바운더리 모양 다시 가져오기 → 다음 새로고침에 새 모양(rev가 바뀌어 폴리곤까지 한 번)
    await apiCall(page.request, 'boundaries_upsert', { city_id: cityId, rows: [{ bid: 'PC_1', polygon: [ring(0.5)], link_count: 0, length_m: 900, kind: 'alley' }] }, token);
    sent.length = 0;
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
    await hasLng(39.8);
    assert.equal(heavy('dashboard'), 1);

    // [전체]도: 다시 열면 [전체], 폴리곤 없이
    await page.locator('nav.tabs .tab-all').click();
    await page.locator('.ov-total').waitFor();
    await page.waitForTimeout(300);
    sent.length = 0;
    await page.goto(BASE);
    await page.locator('.tab-all.on').waitFor();
    await page.locator('.ov-total').waitFor();
    assert.equal(await page.evaluate(() => location.hash), '#city=all');
    await hasLng(39.8);
    assert.equal(heavy('overview'), 0, JSON.stringify(sent));
    assert.equal(sent.filter((b) => b.action === 'dashboard').length, 0);

    // 17차: [전체]에서도 모양 다시 가져오기 → 다음 새로고침에 새 모양(DB 판 번호가 바뀌어 폴리곤까지 한 번), 그다음은 다시 가볍게
    await apiCall(page.request, 'boundaries_upsert', { city_id: cityId, rows: [{ bid: 'PC_1', polygon: [ring(1)], link_count: 0, length_m: 900, kind: 'alley' }] }, token);
    sent.length = 0;
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
    await hasLng(40.3);
    assert.equal(heavy('overview'), 1, JSON.stringify(sent));
    sent.length = 0;
    const ovResp = page.waitForResponse((r) => r.url().endsWith('/api') && r.request().postDataJSON()?.action === 'overview');
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
    assert.equal((await (await ovResp).text()).includes('"polygon"'), false);
    await page.waitForTimeout(300);
    assert.equal(heavy('overview'), 0, JSON.stringify(sent));
    await hasLng(40.3);

    // 한 브라우저 두 사람: 김봉근은 자기 화면(처음이라 첫 도시), 배준호는 [전체]
    await logoutHere();
    await loginHere('김봉근', '1111');
    await page.locator('.tab.on').waitFor();
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.tab-all.on').count(), 0);
    assert.equal(await page.evaluate(() => location.hash), '');
    await page.locator('nav.tabs .tab', { hasText: name }).click();
    await page.locator('.tab.on', { hasText: name }).waitFor();
    await logoutHere();
    await loginHere('배준호', '0000');
    await page.locator('.tab-all.on').waitFor();
    assert.equal(await page.evaluate(() => location.hash), '#city=all');
    await logoutHere();
    await loginHere('김봉근', '1111');
    await page.locator('.tab.on', { hasText: name }).waitFor();
    assert.equal(await page.evaluate(() => location.hash), `#city=${cityId}`);
    // 김봉근 기록이 배준호 화면으로 덮이지 않았다 — 배준호가 [전체]에서 나간 뒤에도
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('ksa_last_view')).views['김봉근']), `#city=${cityId}`);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('ksa_last_view')).views['배준호']), '#city=all');
    // 주소의 해시가 늘 이긴다
    await page.goto(`${BASE}#city=all`);
    await page.reload();
    await page.locator('.tab-all.on').waitFor();
  } finally {
    await apiCall(page.request, 'city_delete', { city_id: cityId, confirm_name: name, trash_drive: false }, token);
  }
});

// ---- 16차: 바운더리 현황 [편집] — 이름 수정 · 개별 삭제 · 표 전체 삭제(도시 이름 입력) · 조사자에겐 [편집] 없음 ----
// 그 도시 dashboard 응답을 20초까지 기다린다 — 전체 실행 부하에서 기본 5초를 가끔 넘겼다(24차 리뷰 c).
async function openCity(page, cityId, name, pin, query = '') {
  await login(page, name, pin);
  await page.goto(`${BASE}${query}#city=${cityId}`);
  const loaded = page.waitForResponse((r) => r.url().endsWith('/api') && r.request().postDataJSON()?.action === 'dashboard' && r.request().postDataJSON()?.city_id === cityId, { timeout: 20_000 });
  await page.reload();
  await loaded;
}

scenario('b16_boundary_edit_rename_delete_kind', async (page) => {
  const token = await adminLogin(page.request);
  const city = `편집시${Date.now() % 100000}`;
  const cityId = await newCity(page.request, token, city);
  try {
    await apiCall(page.request, 'boundaries_upsert', {
      city_id: cityId,
      rows: [...['E-1', 'E-2', 'E-3'].map((bid) => ({ bid, polygon: ASSIGN_POLY, link_count: 0, length_m: 100 })),
        { bid: 'M-E1', polygon: ASSIGN_POLY, link_count: 0, length_m: 50, kind: 'main' }],
    }, token);
    await setAssignee(page.request, token, cityId, 'E-1', '김봉근');
    await apiCall(page.request, 'set_status', { city_id: cityId, bid: 'E-1', status: '진행중' }, token);

    // 조사자에겐 [편집]이 없다
    await openCity(page, cityId, '김봉근', '1111');
    await page.locator('.list tbody tr', { hasText: 'E-1' }).waitFor();
    assert.equal(await page.getByRole('button', { name: '편집', exact: true }).count(), 0);
    await logout(page);

    await openCity(page, cityId, '배준호', '0000');
    const alley = page.locator('section.list');
    await alley.getByRole('button', { name: '편집', exact: true }).click();
    await alley.getByRole('button', { name: '이 표 전체 삭제' }).waitFor();

    // 이름 수정: 규칙 오류는 대화상자(40차 — 칸 밑 줄 없음) → Esc 취소 → 다시 열어 60초 새로고침을 거쳐도 쓰던 값 그대로 → Enter 저장
    await alley.getByRole('button', { name: 'E-1 이름 수정' }).click();
    const input = alley.getByLabel('E-1 새 이름');
    // 계산 중(queued·running, 3시간 안)이면 막는다 — 앞 시나리오가 남긴 run도 있을 수 있어 하나 심고 확인한 뒤 전부 닫는다
    await apiCall(page.request, '__test_add_run', { day: '2026-11-05', status: 'queued', age_min: 1 });
    await input.fill('E-11');
    await input.press('Enter');
    assert.equal(await closeNotice(page, '이름을 바꾸지 못했습니다'), '계산 중입니다 — 잠시 뒤 다시 해 주세요');
    await apiCall(page.request, '__test_close_runs', {});
    await input.fill('M-5');
    await input.press('Enter');
    assert.equal(await closeNotice(page, '이름을 바꾸지 못했습니다'), '골목길 이름은 M-로 시작할 수 없습니다');
    await input.fill('E-2');
    await input.press('Enter');
    assert.equal(await closeNotice(page, '이름을 바꾸지 못했습니다'), '이미 있는 이름입니다');
    assert.equal(await alley.locator('.cell-error').count(), 0);
    await input.press('Escape');
    await input.waitFor({ state: 'detached' });
    await alley.getByRole('button', { name: 'E-1 이름 수정' }).click();
    await input.fill('E-10');
    const again = page.waitForResponse((r) => r.url().endsWith('/api') && r.request().postDataJSON()?.action === 'dashboard');
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
    await again;
    await page.waitForTimeout(200);
    assert.equal(await alley.getByLabel('E-1 새 이름').inputValue(), 'E-10');
    // 40차: 입력 밑 안내 두 줄 → 입력 툴팁(접근 가능한 설명)
    assert.equal(await alley.getByLabel('E-1 새 이름').getAttribute('title'), '시트의 바운더리 이름은 직접 바꿔 주세요 · 옛 SHP로 [다시 가져오기]하면 지운 바운더리·옛 이름이 다시 생깁니다');
    assert.equal(await alley.locator('.field-note').count(), 0);
    await alley.getByLabel('E-1 새 이름').press('Enter');
    const renamed = alley.locator('tbody tr', { hasText: 'E-10' });
    await renamed.waitFor();
    assert.equal(await renamed.locator('select[id^="assignee-"]').inputValue(), '김봉근');
    assert.equal(await renamed.locator('select.row-status').inputValue(), '진행중');
    await alley.locator('.edit-notice', { hasText: 'E-1 → E-10 바꿈 · 시트의 바운더리 이름은 직접 바꿔 주세요' }).waitFor();
    assert.equal(await alley.locator('tbody tr').filter({ has: page.locator('td.bid', { hasText: /^E-1$/ }) }).count(), 0);

    // 개별 삭제: 40차 — 같은 줄 확인 대신 화면 안 대화상자
    await alley.getByRole('button', { name: 'E-2 삭제' }).click();
    const ask2 = page.locator('dialog.ask-delete[aria-label="E-2 삭제할까요?"]');
    await ask2.getByRole('button', { name: '취소' }).click();
    await ask2.waitFor({ state: 'detached' });
    assert.equal(await alley.locator('tbody tr', { hasText: 'E-2' }).count(), 1);
    await alley.getByRole('button', { name: 'E-2 삭제' }).click();
    await ask2.getByRole('button', { name: '삭제', exact: true }).click();
    await alley.locator('tbody tr', { hasText: 'E-2' }).waitFor({ state: 'detached' });
    await shots(page, 'b16-boundary-edit');
    await alley.getByRole('button', { name: '편집 끝' }).click();
    assert.equal(await alley.getByRole('button', { name: '이 표 전체 삭제' }).count(), 0);

    // 메인도로 표 전체 삭제: 도시 이름을 쳐야 켜진다
    const mainSec = page.locator('section.list-main');
    await mainSec.getByRole('button', { name: '편집', exact: true }).click();
    await mainSec.getByRole('button', { name: '이 표 전체 삭제' }).click();
    const dlg = page.locator('dialog.dlg');
    await dlg.getByText(`${city}의 메인도로 바운더리 1개가 지워집니다 — 완료 0개, 조사 연장(일일 계산) 기록이 있는 것 0개.`).waitFor();
    await dlg.getByText('옛 SHP로 [다시 가져오기]하면 지운 바운더리·옛 이름이 다시 생깁니다').waitFor();
    assert.equal(await dlg.getByText('도시 총 연장(설정값)은 그대로입니다').count(), 0); // 총 연장 미설정 도시
    const go = dlg.getByRole('button', { name: '전체 삭제' });
    assert.equal(await go.isDisabled(), true);
    await dlg.getByLabel('확인하려면 도시 이름을 그대로 입력').fill(city.slice(0, -1));
    assert.equal(await go.isDisabled(), true);
    await dlg.getByLabel('확인하려면 도시 이름을 그대로 입력').fill(city);
    await go.click();
    await dlg.waitFor({ state: 'detached' });
    await page.locator('.list-main-empty').getByText('메인도로 바운더리가 없습니다').waitFor();
    const dash = await apiCall(page.request, 'dashboard', { city_id: cityId, polygons: false }, token);
    assert.deepEqual(dash.boundaries.map((b) => b.bid).sort(), ['E-10', 'E-3']);
  } finally {
    await apiCall(page.request, 'city_delete', { city_id: cityId, confirm_name: city, trash_drive: false }, token);
  }
});

// 28차(사용자 2026-11-06 "편집 누르면 바운더리 삭제할 수 있게 해줘"): [편집]은 제목 옆, 편집 칸은 표 왼쪽 — 390px·1280px에서
// 가로 스크롤 없이 [삭제]가 보인다. 체크박스 2개 → [선택 삭제] → 같은 줄 확인 → 둘 다 사라지고 KPI 총 연장이 준다. 한 줄 [삭제]도 그대로.
scenario('b28_edit_select_delete', async (page) => {
  const token = await adminLogin(page.request);
  const city = `선택삭제${Date.now() % 100000}`;
  const cityId = await newCity(page.request, token, city);
  try {
    await apiCall(page.request, 'boundaries_upsert', {
      city_id: cityId,
      rows: [...['S-1', 'S-2', 'S-3', 'S-4'].map((bid) => ({ bid, polygon: ASSIGN_POLY, link_count: 0, length_m: 1000 })),
        { bid: 'M-9978-7170-14', polygon: ASSIGN_POLY, link_count: 0, length_m: 1000, kind: 'main' }], // 긴 메인 ID(리뷰 M1)
    }, token);

    await openCity(page, cityId, '김봉근', '1111');
    await page.locator('.list tbody tr', { hasText: 'S-1' }).waitFor();
    assert.equal(await page.getByRole('button', { name: '편집', exact: true }).count(), 0); // 조사자에겐 없음
    await logout(page);

    await openCity(page, cityId, '배준호', '0000');
    const alley = page.locator('section.list');
    const total = kpiCard(page, '총 연장').locator('.val');
    await total.filter({ hasText: /^5\.00km$/ }).waitFor();
    const mainSec = page.locator('section.list-main');
    await mainSec.locator('.card-head').getByRole('button', { name: '편집', exact: true }).click();
    const toggle = alley.locator('.card-head').getByRole('button', { name: '편집', exact: true }); // 제목 줄에
    await toggle.click();
    const bar = alley.locator('.edit-bar');
    await bar.getByText('선택 0개').waitFor();
    assert.equal(await bar.getByRole('button', { name: '선택 삭제' }).isDisabled(), true);

    for (const width of [390, 1280]) { // 가로 스크롤 없이 화면 안에 [삭제]·체크박스
      await page.setViewportSize({ width, height: 800 });
      for (const name of ['S-1 삭제', 'S-1 선택', 'S-1 이름 수정']) {
        const box = await alley.getByRole(name.endsWith('선택') ? 'checkbox' : 'button', { name, exact: true }).boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= width, `${width}px ${name} 화면 밖: ${JSON.stringify(box)}`);
      }
      assert.equal(await alley.locator('.scroll').evaluate((e) => e.scrollLeft), 0);
      for (const name of ['M-9978-7170-14 삭제', 'M-9978-7170-14 선택', 'M-9978-7170-14 이름 수정']) { // 메인도로 표도(리뷰 M1)
        const box = await mainSec.getByRole(name.endsWith('선택') ? 'checkbox' : 'button', { name, exact: true }).boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= width, `${width}px 메인 ${name} 화면 밖: ${JSON.stringify(box)}`);
      }
      assert.equal(await mainSec.locator('.scroll').evaluate((e) => e.scrollLeft), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, `${width}px 가로 스크롤`);
    }
    await mainSec.getByRole('button', { name: '편집 끝' }).click();

    await alley.getByRole('checkbox', { name: 'S-1 선택' }).check();
    await alley.getByRole('checkbox', { name: 'S-2 선택' }).check();
    await bar.getByText('선택 2개').waitFor();
    // 60초 새로고침을 거쳐도 고른 것 그대로
    const again = page.waitForResponse((r) => r.url().endsWith('/api') && r.request().postDataJSON()?.action === 'dashboard');
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
    await again;
    await bar.getByText('선택 2개').waitFor();
    assert.equal(await alley.getByRole('checkbox', { name: 'S-2 선택' }).isChecked(), true);
    // 필터로 S-2를 숨겨도 남는다 — 확인 줄이 알려 준다
    await alley.locator('#list-search').fill('S-1');
    await bar.getByRole('button', { name: '선택 삭제' }).click();
    await bar.getByText('2개 삭제할까요? (S-1, S-2 · 검색·필터로 숨겨진 1개 포함) 되돌릴 수 없습니다').waitFor();
    await bar.getByRole('button', { name: '취소' }).click();
    await alley.locator('#list-search').fill('');
    await bar.getByRole('button', { name: '선택 삭제' }).click();
    await shots(page, 'b28-edit-select-delete');
    // 지우는 동안(응답을 붙잡아 둠) 체크박스·[편집 끝]은 꺼져 확인 상태가 안 풀린다(리뷰 I1)
    let release;
    const held = new Promise((r) => (release = r));
    const hold = async (route) => {
      if (route.request().postDataJSON()?.action === 'boundary_delete') await held;
      await route.fallback();
    };
    await page.route('**/api', hold);
    const deleted = page.waitForResponse((r) => r.url().endsWith('/api') && r.request().postDataJSON()?.action === 'boundary_delete');
    await bar.getByRole('button', { name: '삭제', exact: true }).click();
    await bar.getByRole('button', { name: '삭제 중' }).waitFor();
    for (const name of ['S-1 선택', 'S-4 선택', '보이는 행 전체 선택']) assert.equal(await alley.getByRole('checkbox', { name }).isDisabled(), true, name);
    assert.equal(await alley.getByRole('button', { name: '편집 끝' }).isDisabled(), true);
    release();
    await deleted;
    await page.unroute('**/api', hold);
    await alley.locator('.edit-notice', { hasText: '2개 삭제함' }).waitFor();
    await alley.locator('tbody tr', { hasText: 'S-1' }).waitFor({ state: 'detached' });
    assert.equal(await alley.locator('tbody tr', { hasText: 'S-2' }).count(), 0);
    await bar.getByText('선택 0개').waitFor();
    await total.filter({ hasText: /^3\.00km$/ }).waitFor();

    // 머리 체크박스 = 보이는 행 전체 → [선택 해제]
    await alley.getByRole('checkbox', { name: '보이는 행 전체 선택' }).check();
    await bar.getByText('선택 2개').waitFor();
    await bar.getByRole('button', { name: '선택 해제' }).click();
    await bar.getByText('선택 0개').waitFor();

    // 한 줄 [삭제]도 그대로
    await alley.getByRole('button', { name: 'S-3 삭제' }).click();
    await page.locator('dialog.ask-delete[aria-label="S-3 삭제할까요?"]').getByRole('button', { name: '삭제', exact: true }).click();
    await alley.locator('tbody tr', { hasText: 'S-3' }).waitFor({ state: 'detached' });
    await total.filter({ hasText: /^2\.00km$/ }).waitFor();

    // 편집을 끝내면 고른 것은 비워진다
    await alley.getByRole('checkbox', { name: 'S-4 선택' }).check();
    await alley.getByRole('button', { name: '편집 끝' }).click();
    await toggle.click();
    await bar.getByText('선택 0개').waitFor();
    const dash = await apiCall(page.request, 'dashboard', { city_id: cityId, polygons: false }, token);
    assert.deepEqual(dash.boundaries.map((b) => b.bid).sort(), ['M-9978-7170-14', 'S-4']);
  } finally {
    await apiCall(page.request, 'city_delete', { city_id: cityId, confirm_name: city, trash_drive: false }, token);
  }
});

// 26차(사용자 2026-11-06 "저장 폴더 선택 버튼을 구역자동배분 옆으로 / admin에서도 버튼 다 보이게"): 표 위 한 줄에 [구역 자동 배분]
// 바로 옆 [저장 폴더 선택]. admin(조사자 아님)은 오늘 제출 칸에 조사자 고르기 — 안 고르면 [오늘 조사 없음] 꺼짐 + "조사자를 고르세요",
// 고르면 그 조사자 대신(skip_today_for) → 그 사람 배지가 완료. 조사자는 저장 폴더만 + 본인 버튼(고르기 없음).
scenario('b26_admin_bar_and_proxy_skip', async (page) => {
  const token = await adminLogin(page.request);
  const before = (await apiCall(page.request, 'dashboard', {}, token)).submissions.find((x) => x.name === '배준호');
  await resetSubmission(page.request, '배준호');
  try {
    await loginAdmin(page);
    const bar = page.locator('.assign-bar');
    await bar.getByRole('button', { name: '구역 자동 배분' }).waitFor();
    await bar.getByRole('button', { name: '저장 폴더 선택' }).waitFor();
    assert.equal(await bar.count(), 1);
    assert.equal(await page.locator('.assign-bar + .card.list-main').count(), 1); // 여전히 메인도로 현황 카드 위(41차: 지도는 위 칸 패널)
    // 바로 옆: 같은 줄의 첫째·둘째 버튼
    // 48차(리뷰 M7): 배분이 있으면 [구역 자동 배분] 바로 옆에 [계획 보기], 그다음 [저장 폴더 선택] — 순서 전체를 본다
    const hasPlan = (await bar.getByRole('button', { name: '계획 보기' }).count()) > 0;
    assert.deepEqual(await bar.locator('button').evaluateAll((bs, n) => bs.slice(0, n).map((b) => b.textContent), hasPlan ? 3 : 2),
      hasPlan ? ['구역 자동 배분', '계획 보기', '저장 폴더 선택'] : ['구역 자동 배분', '저장 폴더 선택']);

    const today = page.locator('.today');
    const pick = today.getByLabel('대신 처리할 조사자');
    assert.equal(await pick.inputValue(), '');
    await today.getByText('조사자를 고르세요').waitFor();
    assert.equal(await today.getByRole('button', { name: '오늘 조사 없음' }).isDisabled(), true);
    await today.getByRole('link', { name: '조사DB 올리기' }).waitFor(); // exe는 자기 로그인을 따로 받는다
    await today.getByText('업로더에서 그 조사자 이름으로 로그인하세요').waitFor();
    assert.equal(await page.getByLabel('날짜 골라 내려받기').count(), 0); // 사용자: [열기](업로더로 날짜 내려받기) 뺌 — [조사DB 내려받기](69차)가 대신
    await shots(page, 'b26-admin-bar');

    await pick.selectOption('배준호');
    assert.equal(await today.getByText('조사자를 고르세요').count(), 0);
    await today.getByRole('button', { name: '오늘 조사 없음' }).click();
    await today.getByText('배준호 — 오늘 조사 없음으로 표시할까요?').waitFor();
    await today.getByRole('button', { name: '확인' }).click();
    await today.locator('.pill.ok', { hasText: '배준호' }).waitFor();
    assert.equal(await pick.inputValue(), '배준호'); // 다시 불러와도 고른 사람이 남는다
    await today.getByText('오늘 조사 없음', { exact: true }).waitFor();
    await today.getByRole('link', { name: '조사DB 수정' }).waitFor();
    // 서버 기록도 배준호(관리자 이름 아님)
    const dash = await apiCall(page.request, 'dashboard', {}, token);
    assert.equal(dash.submissions.find((x) => x.name === '배준호')?.state, '없음');
    assert.equal(dash.submissions.some((x) => x.name === 'admin'), false);

    // 조사자: 저장 폴더만(같은 줄), 본인 버튼, 고르기 없음
    await logout(page);
    await login(page, '김봉근', '1111');
    await page.locator('.assign-bar').getByRole('button', { name: '저장 폴더 선택' }).waitFor();
    assert.equal(await page.getByRole('button', { name: '구역 자동 배분' }).count(), 0);
    await page.locator('.today').getByRole('link', { name: /조사DB (올리기|수정)/ }).waitFor();
    assert.equal(await page.getByLabel('대신 처리할 조사자').count(), 0);
    assert.equal(await page.getByText('업로더에서 그 조사자 이름으로 로그인하세요').count(), 0);
  } finally {
    if (!before) await resetSubmission(page.request, '배준호');
  }
});

// ---- 29차: 경량 파일 저장·사용이 보이게 + 탭 오가도 다시 안 받음 + [전체] '전체 도시' ----
// /api 요청을 액션 이름으로(조각 업로드 asset_chunk는 본문이 바이너리라 X-Action 헤더로). asset_get은 'asset_get:{도시}:{이름}'.
// 로그인은 openCity로 그 도시를 바로 연다(전체 실행에선 앞 시나리오가 만든 도시로 열릴 수 있다).
const apiActions = (page) => {
  const acts = [];
  page.on('request', (r) => {
    if (!r.url().endsWith('/api')) return;
    const b = jsonBody(r);
    acts.push(b.action ? (b.action === 'asset_get' ? `asset_get:${b.city_id}:${b.name}` : b.action) : r.headers()['x-action'] ?? '?');
  });
  return acts;
};
const hint = (page, text) => page.locator('.map-link-hint', { hasText: text });
// 링크 n개를 기다린다(원본 읽기+만들기라 넉넉히) — 못 보면 지금 개수·안내·탭을 오류에 싣는다.
async function waitN(p, n) {
  try {
    await p.waitForFunction(([f, k]) => eval(f)('all') === k, [LINK_SUM, n], { timeout: 15_000 });
  } catch (e) {
    const tab = await p.locator('nav.tabs .tab.on').first().textContent().catch(() => '?');
    const view = await p.evaluate(() => {
      const m = document.querySelector('.map-canvas').__lmap;
      const b = m.getBounds();
      return `${m.getZoom()} [${[b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map((x) => x.toFixed(3))}]`;
    });
    const rk = (await p.locator('.map-link-classes input:checked').evaluateAll((l) => l.map((x) => x.value))).join(',');
    await p.screenshot({ path: join(tmpdir(), `b29-fail-${Date.now()}.png`) });
    throw new Error(`링크 ${n}개 안 보임 · 지금 ${await linkCount(p, 'all')} · 안내 "${await p.locator('.map-link-hint-row .map-link-hint').textContent()}" · 탭 ${tab} · 화면 ${view} · RK ${rk} · ${await p.locator('.map-canvas canvas.map-links').first().getAttribute('data-links')}`);
  }
}

// 관리자 열기(경량 없음) → 원본으로 그리고 만들어 올린다("… 경량 파일 저장함"이 보임) → [전체]로 갔다 와도 링크를 다시 안 받는다
// (SHP·DBF·.ksl·업로드 0, link_files만 — 메모리) → 새 브라우저(관리자)는 .ksl만 받는다(원본·업로드 없음). 올리기가 실패하면
// 이유(코드)가 안내 줄에 보인다(예전엔 조용히 넘어가 매번 다시 만들었다).
scenario('b29_links_saved_visible_tab_switch_no_reload', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  try {
    await linkCompact(page.request, { drop: true, tail: false });
    // 올리기 실패(옛 Edge 함수처럼 400) → 이유가 보인다
    const ctx0 = await page.context().browser().newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const p0 = await ctx0.newPage();
      await p0.route('**/api', (route) => (jsonBody(route.request()).action === 'asset_sessions' ? route.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"bad_request"}' }) : route.fallback()));
      await openCity(p0, cityId, '배준호', '0000');
      await waitN(p0, 10);
      await hint(p0, '링크 10개 · 원본 · 경량 파일을 저장하지 못했습니다: 서버가 받지 않았습니다').waitFor({ state: 'attached' });
      await hint(p0, '(bad_request)').waitFor({ state: 'attached' });
    } finally {
      await ctx0.close();
    }
    assert.equal((await apiCall(page.request, 'link_files', { city_id: cityId }, token)).compact, null);

    const acts = apiActions(page);
    await openCity(page, cityId, '배준호', '0000');
    await waitN(page, 10);
    await hint(page, '링크 10개 · 원본 · 경량 파일 저장함').waitFor({ state: 'attached', timeout: 15_000 });
    const compact = await waitCompact(page.request, token, cityId);
    const mine = (l) => l.filter((a) => a.startsWith(`asset_get:${cityId}:`));
    assert.deepEqual(mine(acts).sort(), [`asset_get:${cityId}:link.dbf`, `asset_get:${cityId}:link.shp`]);
    assert.ok(acts.includes('asset_sessions') && acts.includes('asset_chunk'), acts.join());

    // [전체]로 갔다가 돌아오기 — 다시 받지도 올리지도 않는다(link_files만)
    await page.locator('nav.tabs .tab-all').click();
    await page.locator('.ov-total').waitFor();
    acts.length = 0;
    await page.locator('nav.tabs .tab', { hasText: '테스트시' }).click();
    await waitN(page, 10);
    await hint(page, '링크 10개 · 경량 파일').waitFor({ state: 'attached' });
    await page.waitForTimeout(300);
    assert.ok(acts.includes('link_files'), acts.join());
    for (const a of acts) assert.ok(!/^asset_(get|sessions|chunk)/.test(a), `다시 받거나 올림: ${acts.join()}`);
    assert.equal(await hint(page, '저장하지 못했').count(), 0);

    // 새 브라우저(관리자) — Drive의 경량 파일만 받는다(원본 SHP·DBF·업로드 없음)
    const ctx = await page.context().browser().newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const p2 = await ctx.newPage();
      const a2 = apiActions(p2);
      await openCity(p2, cityId, '배준호', '0000');
      await waitN(p2, 10);
      await hint(p2, '링크 10개 · 경량 파일').waitFor({ state: 'attached' });
      assert.deepEqual(mine(a2), [`asset_get:${cityId}:${compact.name}`]);
      assert.ok(!a2.includes('asset_sessions'));
      // 다른 탭을 오가도 그대로(메모리)
      await p2.locator('nav.tabs .tab-all').click();
      await p2.locator('.ov-total').waitFor();
      await p2.locator('nav.tabs .tab', { hasText: '테스트시' }).click();
      await waitN(p2, 10);
      assert.deepEqual(mine(a2), [`asset_get:${cityId}:${compact.name}`]);
    } finally {
      await ctx.close();
    }
  } finally {
    await linkCompact(page.request, { drop: true, tail: false });
  }
});

// [전체] [링크 보기] 기본 '전체 도시': [링크]만 켜도 모든 도시의 경량 파일(.ksl)만 받아 함께 그린다(원본 SHP·DBF 0). 두 번째 도시의
// 경량 파일은 [도시 설정] [지금 만들기]로(상태 줄: 없음 → 있음). 도시마다 그 도시 완료 색. 경량 없는 도시는 한 줄로 알린다.
// [전체]를 떠나면 놓는다.
scenario('b29_overview_all_cities_compact_only', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await setManualDone(page.request, token, cityId, 'ZD_001', true);
  const name = `둘째링크시${Date.now() % 100000}`;
  const other = await newCity(page.request, token, name);
  const ring = [[39.3, 21.6], [39.32, 21.6], [39.32, 21.62], [39.3, 21.6]];
  await apiCall(page.request, 'boundaries_upsert', { city_id: other, rows: [{ bid: 'TW_1', polygon: [ring], link_count: 0, length_m: 900, kind: 'alley' }] }, token);
  const bare = `경량없는시${Date.now() % 100000}`;
  const bareId = await newCity(page.request, token, bare);
  await apiCall(page.request, 'boundaries_upsert', { city_id: bareId, rows: [{ bid: 'BR_1', polygon: [ring], link_count: 0, length_m: 900, kind: 'alley' }] }, token);
  try {
    await linkCompact(page.request, { drop: true, tail: false, copy_to: name });
    await linkCompact(page.request, { copy_to: bare });
    // 둘째 도시: [도시 설정] → 링크 경량 파일 없음 → [지금 만들기] → 있음. 설정을 열며 도시 탭이 열리면 관리자라 저절로 만들어 올린다 —
    // 그 첫 올리기만 막아(400) "없음"을 고정하고, 안내 줄에 이유 + 다음 할 일(리뷰 M4)이 보이는지도 본다.
    let blocked = 0;
    await page.route('**/api', (route) => (jsonBody(route.request()).action === 'asset_sessions' && !blocked++ ? route.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"bad_request"}' }) : route.fallback()));
    const dlg = await openCitySettings(page, other);
    await hint(page, '(bad_request) — [도시 설정] [지금 만들기]로 다시').waitFor({ state: 'attached', timeout: 15_000 });
    const state = dlg.locator('#city-link-compact-state');
    await page.waitForFunction(() => !/확인 중/.test(document.querySelector('#city-link-compact-state')?.textContent ?? '확인 중'), null, { timeout: 20_000 });
    assert.equal(await state.textContent(), '링크 경량 파일: 없음 — 도시 탭을 열거나 [지금 만들기]', `도시 이름 칸: ${await dlg.locator('input').first().inputValue()}`);
    await dlg.getByRole('button', { name: '지금 만들기' }).click();
    await state.getByText(/^링크 경량 파일: 있음 \(\d+(\.\d)? [KM]B · \d{4}-\d\d-\d\d \d\d:\d\d UTC\)$/).waitFor({ timeout: 15_000 });
    await dlg.locator('#city-link-compact-state').scrollIntoViewIfNeeded();
    await shots(page, '36-city-link-compact');
    await page.setViewportSize({ width: 1280, height: 800 });
    assert.equal(await dlg.getByRole('button', { name: '지금 만들기' }).isVisible(), false);
    await waitCompact(page.request, token, other);
    // 테스트시: 관리자가 도시 탭을 열어 만든다
    await page.keyboard.press('Escape');
    await page.locator('nav.tabs .tab', { hasText: '테스트시' }).click();
    await waitN(page, 10);
    const c1 = await waitCompact(page.request, token, cityId);

    // 조사자, 새 브라우저: [전체] → [링크] → 전체 도시
    const ctx = await page.context().browser().newContext({ viewport: { width: 1280, height: 800 } });
    try {
      const sv = await ctx.newPage();
      const errors = [];
      sv.on('pageerror', (e) => errors.push(e.message));
      const acts = apiActions(sv);
      await openCity(sv, cityId, '김봉근', '1111'); // 도시 탭 테스트시 = .ksl 받음(메모리에 남는다)
      await openMap(sv); // 36차: 조사자는 지도가 접혀 시작 — 펼쳐야 지도를 만든다
      await waitN(sv, 10);
      await sv.locator('nav.tabs .tab-all').click();
      await sv.locator('.ov-total').waitFor();
      assert.equal(await ovLinks(sv).getByLabel('링크를 볼 도시').inputValue(), 'all');
      assert.deepEqual((await ovLinks(sv).getByLabel('링크를 볼 도시').locator('option').allTextContents()).slice(0, 2), ['전체 도시', '지도 가운데 도시']);
      await (await mapTools(sv)).getByRole('button', { name: '링크', exact: true }).click();
      await sv.waitForFunction(([f]) => eval(f)('all') >= 16, [LINK_SUM]);
      await hint(sv, '경량 파일 없음: ').waitFor({ state: 'attached' });
      assert.equal(await hint(sv, bare).count(), 1);
      await hint(sv, /전체 도시 \d+곳 링크/).waitFor({ state: 'attached' });
      assert.equal(await linkCount(sv, 'done'), 6); // 테스트시 ZD_001 완료 안만(둘째 도시는 같은 자리 링크여도 그 도시 완료 바운더리가 없다)
      const gets = acts.filter((a) => a.startsWith(`asset_get:${cityId}:`) || a.startsWith(`asset_get:${other}:`));
      // .ksl만, 도시마다 한 번(테스트시는 도시 탭에서 받은 것을 메모리로 — 다시 안 받음). 원본 SHP·DBF·올리기 0
      assert.deepEqual(gets, [`asset_get:${cityId}:${c1.name}`, `asset_get:${other}:${c1.name}`]); // 두 도시 링크 파일이 같아 이름도 같다
      assert.ok(acts.filter((a) => a.startsWith('asset_get:')).every((a) => a.endsWith('.ksl')), acts.join());
      assert.ok(!acts.includes('asset_sessions'));
      await sv.locator('.map-card').scrollIntoViewIfNeeded();
      await shots(sv, '37-overview-all-links');
      await sv.setViewportSize({ width: 1280, height: 800 });
      // 도시 탭으로 갔다 오면 [전체] 링크는 놓았다
      await sv.locator('nav.tabs .tab', { hasText: '테스트시' }).click();
      await waitN(sv, 10);
      await sv.locator('nav.tabs .tab-all').click();
      await sv.locator('.ov-total').waitFor();
      await sv.waitForTimeout(300);
      assert.equal(await linkCount(sv, 'all'), 0);
      assert.deepEqual(errors, []);
    } finally {
      await ctx.close();
    }
  } finally {
    await setManualDone(page.request, token, cityId, 'ZD_001', false);
    await linkCompact(page.request, { drop: true });
    await apiCall(page.request, 'city_delete', { city_id: other, confirm_name: name, trash_drive: false }, token);
    await apiCall(page.request, 'city_delete', { city_id: bareId, confirm_name: bare, trash_drive: false }, token);
  }
});

// 리뷰 I1: [전체] '전체 도시'(4곳 이상 = 메모리 LRU 3도시보다 많음)를 다녀와도 쓰던 도시 탭은 메모리 그대로 —
// 돌아오면 "링크 불러오는 중" 없이 바로 "· 메모리", 그 도시 asset_get 0. ('전체 도시'는 LRU에 넣지도 순서를 바꾸지도 않는다)
scenario('b29_overview_all_keeps_city_tab_memory', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  const extra = [];
  try {
    await linkCompact(page.request, { drop: true, tail: false });
    for (let i = 0; i < 3; i++) {
      const name = `메모리시${i}_${Date.now() % 100000}`;
      const id = await newCity(page.request, token, name);
      const x = 39.3 + i * 0.05;
      await apiCall(page.request, 'boundaries_upsert', { city_id: id, rows: [{ bid: `MM_${i}`, polygon: [[[x, 21.6], [x + 0.02, 21.6], [x + 0.02, 21.62], [x, 21.6]]], link_count: 0, length_m: 900, kind: 'alley' }] }, token);
      await linkCompact(page.request, { copy_to: name });
      extra.push({ id, name });
    }
    const acts = apiActions(page);
    await openCity(page, cityId, '배준호', '0000'); // 테스트시: 원본 → 경량 만들어 올림, 메모리에
    await waitN(page, 10);
    await waitCompact(page.request, token, cityId);
    // 다른 세 도시의 경량 파일은 같은 화면 모듈로 바로 만든다([지금 만들기]와 같은 함수)
    const made = await page.evaluate(async (ids) => {
      const m = await import('/js/ui/linkcompact.js');
      for (const id of ids) await m.buildCompact(id);
      return ids.length;
    }, extra.map((c) => c.id));
    assert.equal(made, 3);
    await page.locator('nav.tabs .tab-all').click();
    await page.locator('.ov-total').waitFor();
    await (await mapTools(page)).getByRole('button', { name: '링크', exact: true }).click();
    await page.waitForFunction(([f]) => eval(f)('all') >= 32, [LINK_SUM], { timeout: 20_000 });
    await hint(page, /전체 도시 \d+곳 링크/).waitFor({ state: 'attached' });
    await page.waitForFunction(() => !/받는 중/.test(document.querySelector('.map-link-hint-row .map-link-hint')?.textContent ?? ''));
    // 돌아오기 — 안내 줄이 거친 문구를 모두 적어 둔다
    acts.length = 0;
    await page.evaluate(() => {
      window.__hints = [];
      const h = document.querySelector('.map-link-hint-row .map-link-hint');
      new MutationObserver(() => window.__hints.push(h.textContent)).observe(h, { childList: true, characterData: true, subtree: true });
    });
    await page.locator('nav.tabs .tab', { hasText: '테스트시' }).click();
    await waitN(page, 10);
    await hint(page, '링크 10개 · 경량 파일').waitFor({ state: 'attached' });
    const seen = await page.evaluate(() => window.__hints);
    assert.ok(seen.some((t) => t.includes('링크 10개 · 메모리')), seen.join(' | '));
    assert.ok(!seen.some((t) => t.includes('불러오는 중')), seen.join(' | '));
    assert.deepEqual(acts.filter((a) => a.startsWith(`asset_get:${cityId}:`)), []);
    assert.ok(!acts.some((a) => /^asset_(sessions|chunk)/.test(a)), acts.join());
  } finally {
    await linkCompact(page.request, { drop: true });
    for (const c of extra) await apiCall(page.request, 'city_delete', { city_id: c.id, confirm_name: c.name, trash_drive: false }, token);
  }
});

// ---- 36차: 현황·업로드 먼저, 지도는 아래 접는 칸(접혀 있으면 지도·Leaflet·타일·링크를 안 받는다) ----
const mapNet = (page) => {
  const seen = [];
  page.on('request', (r) => {
    const u = r.url();
    if (/vendor\/leaflet\/|openstreetmap|fake_gmaps|googleapis/.test(u)) seen.push(u);
    else if (u.endsWith('/api')) {
      const body = jsonBody(r);
      if (/^(map_settings|link_files)$/.test(body.action) || (body.action === 'asset_get' && body.kind !== 'txt')) seen.push(body.action);
    }
  });
  return seen;
};
// 41차: 최소화 = 머리줄 알약 [지도 펼치기], 보통 = 지도 위 [지도 최소화]
const pillBtn = (page) => page.locator('.map-dock').getByRole('button', { name: '지도 펼치기' });
const minBtn = (page) => page.locator('.map-panel').getByRole('button', { name: '지도 최소화' }); // 리뷰 I1: 패널 도구줄(main.js)
const bndPaths = (page) =>
  page.waitForFunction(() => document.querySelectorAll('.map-canvas .leaflet-overlay-pane path.bnd-alley').length > 0, null, { timeout: MAP_WAIT });

scenario('b36_surveyor_map_collapsed_lazy_then_open_persists', async (page) => {
  // 60차(지도 중심)로 다시 씀: 조사자도 지도가 기본으로 보인다. 순서·게으른 지도(최소화면 아무것도 안 받음)·사람마다 기억은 그대로 본다.
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await page.setViewportSize({ width: 390, height: 844 });
  const net = mapNet(page);
  await login(page, '김봉근', '1111');
  await page.locator('.list tbody tr').nth(1).waitFor();
  // 순서(72차 폰): 무대 = [오늘 제출 줄(지도 바로 밑)] → [왼쪽 패널: 머리줄 → KPI] → [오른쪽 카드: 조사자별 진행 현황] · 서랍 = 현황 표 → 영상 조사 → 일일 조사거리
  const order = await page.evaluate(() => {
    const els = ['.stage > .today', '.stage > .top .page-head', '.stage > .top .kpi', '.stage > .done-today', '.drawer .list-area', '.drawer .video-area', '.drawer .daily'].map((q) => document.querySelector(q));
    return els.every((e, i) => e && (i === 0 || (els[i - 1].compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING))) && !!document.querySelector('.stage > .map-panel');
  });
  assert.equal(order, true, '무대(오늘 제출 → 머리줄 → KPI → 조사자별) → 서랍(현황 → 영상 조사 → 일일 조사거리), 지도 패널은 무대');
  // 390: 지도(위) 바로 밑 왼쪽 패널 — 업로드는 첫 화면 안(36차 목표를 60차에서 되찾음)
  const box = await page.getByRole('link', { name: /조사DB (올리기|수정)/ }).boundingBox();
  assert.ok(box && box.y >= 0 && box.y + box.height <= 844, `업로드 버튼이 첫 화면 밖(${box?.y})`);
  // 기본 = 보통(지도가 보인다), 지도는 한 번만 받는다
  await bndPaths(page);
  await minBtn(page).waitFor();
  assert.ok(net.includes('map_settings') && net.some((u) => /leaflet/.test(u)), net.join());
  assert.equal(net.filter((a) => a === 'map_settings').length, 1, net.join());
  // 최소화하면 숨기고(알약에 포커스), 새로고침해도 최소화 — 그땐 지도 모듈·요청 0(게으른 지도)
  await minBtn(page).click();
  await page.locator('#map-panel').waitFor({ state: 'hidden' }); // 72차: 흐려지며 사라진 뒤
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '지도 펼치기');
  net.length = 0;
  await page.reload();
  await page.locator('.list tbody tr').nth(1).waitFor();
  await pillBtn(page).waitFor();
  await page.waitForTimeout(1500);
  assert.equal(await pillBtn(page).getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('.map-card').count(), 0);
  assert.deepEqual(net, [], '최소화된 지도는 아무것도 안 받는다');
  assert.equal(await page.evaluate(() => typeof L), 'undefined');
  assert.equal(await page.evaluate(() => performance.getEntriesByType('resource').filter((e) => /\/(map|map_leaflet|map_google|map_settings|linkdraw|linkmem)\.js$/.test(e.name)).length), 0, '지도 모듈'); // 147차: mapstyle.js(색 표 9KB)는 108차부터 배분 막대가 같이 써서 첫 화면에 온다
  // 펼치면 그때 만든다, 새로고침해도 보통
  await pillBtn(page).click();
  await bndPaths(page);
  assert.equal(await pillBtn(page).isHidden(), true);
  await page.reload();
  await bndPaths(page);
  await minBtn(page).waitFor();
});

scenario('b36_admin_map_open_default_focus_and_notes_fixed', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await login(page, '배준호', '0000'); // 관리자 = 기본 보통
  await bndPaths(page);
  await minBtn(page).waitFor();
  // 지도 → 표 강조(이름·폴리곤 클릭)는 map_done_color_interior_click_label이 본다 — 이름은 겹치면 건너뛰어(35차) 여기선 안 누른다
  // 표 → 지도: 행을 누르면 그 바운더리로 확대(boundary:focus)
  const z0 = await page.evaluate(() => document.querySelector('.map-canvas').__lmap.getZoom());
  await page.locator('.list tbody tr', { hasText: 'ZD_001' }).locator('td').nth(3).click();
  await page.waitForFunction((z) => document.querySelector('.map-canvas').__lmap.getZoom() !== z, z0);
  // 46차: 지도가 표 옆이면 표는 칸 최소 폭 합을 지키고 종이 안에서만 가로 스크롤(페이지는 아님) → 60차: 표는 서랍 전체 폭(칸 최소 폭 합 이상)
  {
    await page.setViewportSize({ width: 1440, height: 900 });
    const m = await page.evaluate(() => {
      const t = document.querySelector('.list table');
      return { tw: t.getBoundingClientRect().width, over: t.closest('.scroll').scrollWidth - t.closest('.scroll').clientWidth,
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    });
    assert.ok(m.tw >= 916 - 1 && m.over <= 1 && m.page === 0, `서랍 안 표 ${JSON.stringify(m)}`); // 60차: 지도가 표 옆이 아니라 위(무대) — 표는 서랍 전체 폭, 안 가로 스크롤 없음
  }
  // 칸 폭 고정 — 38차: 표가 카드를 채우고(칸 = 비율, 합 100%) 비고는 제 비율만큼만(53차 txt 칸 없음: 184/916 ≈ 20%), 1280/1440에서 표 안 가로 스크롤 없음
  // (46차: 표가 전체 폭일 때 = 지도 최소화)
  await minBtn(page).click();
  await pillBtn(page).waitFor();
  for (const width of [1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const m = await page.evaluate(() => {
      const t = document.querySelector('.list table');
      const note = [...t.querySelectorAll('thead th')].find((th) => (th.querySelector('select')?.options[0].text ?? th.textContent) === '비고').getBoundingClientRect().width;
      const sum = [...t.querySelectorAll('col')].reduce((a, c) => a + parseFloat(c.style.width), 0);
      const sc = t.closest('.scroll');
      return { note, sum, tw: t.getBoundingClientRect().width, cw: sc.clientWidth, left: t.getBoundingClientRect().left - sc.getBoundingClientRect().left, over: sc.scrollWidth - sc.clientWidth };
    });
    assert.ok(m.note >= 184 && m.note / m.tw <= 0.21, `${width} 비고 ${m.note} / ${m.tw}`);
    assert.ok(Math.abs(m.sum - 100) <= 0.1 && Math.abs(m.tw - m.cw) <= 1, `${width} 표 폭 ${m.tw} ≠ 칸 ${m.cw} (${m.sum}%)`);
    assert.ok(Math.abs(m.left) <= 1 && m.over <= 1, `${width} ${JSON.stringify(m)}`);
  }
});

// 리뷰 I1: 펼치자마자 접으면(지도를 받는 중) 엔진이 크기 0 칸에 만들어진다 — 다시 펼치면 도시에 맞춰져야 한다(확대 19에 갇히지 않게).
scenario('b36_fold_while_loading_refits_on_reopen', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  // map_settings를 1초 늦춰 '받는 중'을 넉넉히 — 그사이 접는다
  await page.route('**/api', async (route) => {
    if (jsonBody(route.request()).action === 'map_settings') await new Promise((r) => setTimeout(r, 1000));
    return route.fallback();
  });
  await login(page, '김봉근', '1111');
  await page.locator('.list tbody tr').nth(1).waitFor();
  await openMap(page);
  await minBtn(page).click(); // 곧바로 최소화
  await pillBtn(page).waitFor();
  await page.waitForFunction(() => document.querySelector('.map-canvas')?.__lmap, null, { timeout: MAP_WAIT }); // 최소화된 채 엔진이 만들어졌다
  await page.waitForTimeout(500);
  await pillBtn(page).click(); // 다시 펼치기
  await bndPaths(page);
  await page.waitForFunction(() => document.querySelector('.map-canvas').__lmap.getZoom() < 19, null, { timeout: 5000 });
  // 바운더리가 지도 칸 안에 보인다
  const inside = await page.waitForFunction(() => { // 60차: 다시 맞추기(애니메이션)가 끝나기를 기다린다 — 무대가 커서 한 번 더 움직인다
    const c = document.querySelector('.map-canvas').getBoundingClientRect();
    return [...document.querySelectorAll('.map-canvas .leaflet-overlay-pane path.bnd-alley')].some((p) => {
      const r = p.getBoundingClientRect();
      return r.width > 0 && r.right > c.left && r.left < c.right && r.bottom > c.top && r.top < c.bottom;
    });
  }, null, { timeout: 5000 }).then(() => true, () => false);
  assert.equal(inside, true, '바운더리가 지도 칸 밖');
});

// 6가지 화면(폰 360·390·430, 세로 태블릿 768, 폰 가로 844×390, 데스크톱 1440) + 1280 — 도시 탭·[전체] 모두 페이지 가로 스크롤 없음
scenario('b36_viewports_no_horizontal_scroll', async (page) => {
  for (const [who, pin] of [['김봉근', '1111'], ['배준호', '0000']]) {
    await login(page, who, pin);
    await page.locator('.list tbody tr').first().waitFor();
    for (const tab of ['city', 'all']) {
      if (tab === 'all') {
        await page.locator('nav.tabs .tab-all').click();
        await page.locator('.ov-total').waitFor();
      }
      for (const [w, h] of [[360, 780], [390, 844], [430, 932], [768, 1024], [844, 390], [1280, 800], [1440, 900]]) {
        await page.setViewportSize({ width: w, height: h });
        const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        assert.equal(over, 0, `${who} ${tab} ${w}×${h} 가로 스크롤`);
      }
      await page.setViewportSize({ width: 1280, height: 800 });
    }
    await logout(page);
  }
});

// 42차 [지도 보기] 접는 칸·모션 시나리오는 41차 지도 패널(b41_map_panel_minimize_maximize_focus)로 바뀌어 뺐다.
// ---- 37차 RK4·현장 조사자·영상 조사 ----
async function ensureFieldUser(request, token) {
  // 말릭1 = 현장 조사자(PIN 4321 — 테스트 값). 없으면 만들고, 이미 있으면(앞 시나리오 [여러 명 추가]) 현장 조사자로 맞춘다.
  await apiCall(request, 'user_save', { name: '말릭1', admin: false, is_surveyor: true, field: true, active: true, pin: '4321', create: true }, token).catch(() => {});
  await apiCall(request, 'user_save', { name: '말릭1', admin: false, is_surveyor: true, field: true, active: true }, token);
}

async function resetField(request, token, cityId) {
  await apiCall(request, 'set_video_done', { city_id: cityId, bid: 'ZD_002', done: false }, token).catch(() => {});
  await apiCall(request, 'set_field_done', { city_id: cityId, bid: 'ZD_002', done: false }, token).catch(() => {});
  await resetBoundaries(request, token, cityId); // ZD_002 담당 = 배준호, 완료 해제
}

scenario('b37_daily_split_three_columns', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  const day = shiftDay(today, -3);
  await apiCall(page.request, '__test_add_daily_done', { city_id: cityId, day, name: '김봉근', done_m: 3500, done_boundaries: 1,
    main_m: 1000, rk4_m: 2000, alley_m: 500 });
  await login(page, '김봉근', '1111');
  const sec = page.locator('.done-today');
  await openDoneDetail(page); // 61차
  await sec.getByLabel('날짜 고르기').fill(day);
  await sec.locator('.done-line', { hasText: '김봉근 · 완료 바운더리 1개 · 메인도로 1.00 km · RK4 2.00 km · 골목길 0.50 km' }).waitFor();
  await sec.locator('.done-line.total', { hasText: '메인도로 1.00 km · RK4 2.00 km · 골목길 0.50 km' }).waitFor();
  await shots(page, 'b37-daily-split'); // 390px 가로 스크롤 없음
  // 37차 전 날(시드: 어제) = 합계만 + (구분 없음)
  await sec.getByLabel('날짜 고르기').fill(shiftDay(today, -1));
  await sec.locator('.done-line', { hasText: '조사 1.23 km (구분 없음)' }).waitFor();
});

scenario('b37_role_select_field_surveyor', async (page) => {
  const token = await adminLogin(page.request);
  await ensureFieldUser(page.request, token);
  let saved;
  await page.route('**/api', async (route) => {
    const body = jsonBody(route.request());
    if (body.action === 'user_save' && body.name === '말릭1') saved = body;
    await route.continue();
  });
  await login(page, '배준호', '0000');
  await sideClick(page, '사용자 관리');
  const dlg = page.locator('dialog.dlg');
  const role = dlg.getByLabel('말릭1 역할');
  await role.waitFor();
  assert.equal(await role.inputValue(), 'field');
  assert.deepEqual(await role.locator('option').allTextContents(), ['조사 안 함', '조사자', '현장 조사자']);
  await role.selectOption('surveyor');
  await page.waitForFunction(() => !document.querySelector('dialog.dlg select[aria-label="말릭1 역할"]')?.disabled);
  assert.equal(saved.field, false);
  assert.equal(saved.is_surveyor, true);
  assert.equal('is_admin' in saved, false); // WAF 규칙 그대로
  await role.selectOption('field');
  await page.waitForFunction(() => !document.querySelector('dialog.dlg select[aria-label="말릭1 역할"]')?.disabled);
  assert.equal(saved.field, true);
  // [사람 추가]에서 역할 고르기
  assert.deepEqual(await dlg.getByLabel('역할', { exact: true }).locator('option').allTextContents(), ['조사자', '현장 조사자']);
  await shots(page, 'b37-users-role');
});

scenario('b37_field_done_checkbox_and_video_section', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await ensureFieldUser(page.request, token);
  await resetField(page.request, token, cityId);
  await setAssignee(page.request, token, cityId, 'ZD_002', '말릭1');
  try {
    await login(page, '배준호', '0000');
    const list = page.locator('.list');
    const row2 = list.locator('tbody tr', { hasText: 'ZD_002' });
    await row2.locator('#field-done-ZD_002').waitFor();
    assert.equal(await list.locator('tbody tr', { hasText: 'ZD_001' }).locator('.field-done').count(), 0); // 현장 조사자 담당만
    const video = page.locator('.video-survey');
    await video.getByText('현장 완료된 바운더리가 없습니다').waitFor();
    await row2.locator('#field-done-ZD_002').check();
    await video.locator('tr', { hasText: 'ZD_002' }).waitFor(); // 영상 조사 현황으로 넘어감(현황 표에도 그대로)
    await row2.waitFor();
    assert.equal(await page.locator('#field-done-ZD_002').isChecked(), true);
    // 영상 조사자(39차 — 관리자만) — "이름 · 날짜"
    const vrow = video.locator('tr', { hasText: 'ZD_002' });
    await vrow.getByLabel('ZD_002 영상 조사자', { exact: true }).fill('이광수');
    await vrow.getByRole('button', { name: 'ZD_002 영상 조사자 저장' }).click();
    // 40차: 누가·언제는 칸 밑 줄이 아니라 입력 툴팁
    await page.waitForFunction(() => /^배준호 · \d+\/\d+ 입력$/.test(document.querySelector('#video-note-ZD_002')?.title ?? ''));
    // 39차 A2-3·A3: 짧은 한 줄 입력(30자), 칸 순서 바운더리 → 영상 조사자 → 현장 조사자 → 현장 완료일 → 상태 → 영상 조사
    const inp = page.locator('#video-note-ZD_002');
    assert.deepEqual([await inp.evaluate((e) => e.tagName), await inp.getAttribute('type'), await inp.getAttribute('maxlength'), await inp.inputValue()],
      ['INPUT', 'text', '30', '이광수']);
    assert.deepEqual(await video.locator('thead th').allTextContents(), ['바운더리', '영상 조사자', '현장 조사자', '현장 완료일', '상태', '영상 조사 완료일']);
    await shots(page, 'b37-video');
    // 관리자가 아니면 글로만(입력·[저장] 없음 — Edge도 403)
    await logout(page);
    await login(page, '김봉근', '1111');
    const ro = page.locator('.video-survey tr', { hasText: 'ZD_002' });
    await ro.locator('.video-note-text', { hasText: '이광수' }).waitFor();
    assert.equal(await ro.locator('#video-note-ZD_002').count(), 0);
    assert.equal(await ro.getByRole('button', { name: /영상 조사자 저장/ }).count(), 0);
  } finally {
    await resetField(page.request, token, cityId);
  }
});

async function boundaryRow(request, token, cityId, bid) {
  const dash = await apiCall(request, 'dashboard', { city_id: cityId }, token);
  return dash.boundaries.find((b) => b.bid === bid);
}

scenario('b37_video_complete_asks_boundary', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await ensureFieldUser(page.request, token);
  try {
    await login(page, '배준호', '0000');
    await page.locator('.list tbody tr').first().waitFor();
    // 114차(사용자 「영상 조사 완료하면 바운더리 따로 완료처리 추가로 하지 말고 그냥 완료 표시만」): 묻지 않고 영상 조사만 완료
    await resetField(page.request, token, cityId);
    await setAssignee(page.request, token, cityId, 'ZD_002', '말릭1');
    await apiCall(page.request, 'set_field_done', { city_id: cityId, bid: 'ZD_002', done: true }, token);
    const before = await boundaryRow(page.request, token, cityId, 'ZD_002');
    await page.reload();
    const vrow = page.locator('.video-survey tr', { hasText: 'ZD_002' });
    // 102차: 영상 조사 완료일은 빈 칸 — 날짜를 골라야 눌린다
    assert.equal(await vrow.getByRole('button', { name: '영상 조사 완료' }).isDisabled(), true);
    await vrow.locator('input[type=date]').fill(today);
    await vrow.getByRole('button', { name: '영상 조사 완료' }).click();
    await page.locator('.video-survey tr', { hasText: 'ZD_002' }).getByText(/^완료 · /).waitFor();
    // 157차: 제목 옆 완료율 막대 — 영상 조사 완료가 하나 생기면 0보다 크다
    const bar = page.locator('.video-survey [role=progressbar]');
    await page.locator('.video-survey .video-pct').getByText(/^완료 [1-9]\d*\//).waitFor();
    assert.ok(Number(await bar.getAttribute('aria-valuenow')) > 0);
    assert.equal(await page.locator('dialog.ask-both').count(), 0, '바운더리도 완료할지 묻지 않는다');
    const b = await boundaryRow(page.request, token, cityId, 'ZD_002');
    assert.deepEqual([b.video_done, b.status], [true, before.status], '영상 조사만 완료 — 바운더리 상태는 그대로');
  } finally {
    await resetField(page.request, token, cityId);
  }
});

scenario('b37_boundary_complete_asks_video', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await ensureFieldUser(page.request, token);
  try {
    await login(page, '배준호', '0000');
    await page.locator('.list tbody tr').first().waitFor();
    for (const answer of ['닫기', '바운더리만 완료', '둘 다 완료']) {
      await resetField(page.request, token, cityId);
      await setAssignee(page.request, token, cityId, 'ZD_002', '말릭1');
      await apiCall(page.request, 'set_field_done', { city_id: cityId, bid: 'ZD_002', done: true }, token);
      await page.reload();
      const sel = page.locator('.list tbody tr', { hasText: 'ZD_002' }).locator('select.row-status');
      await sel.waitFor();
      await sel.selectOption('완료');
      const ask = page.locator('dialog.ask-both');
      await ask.getByText('영상 조사도 완료 처리할까요?').waitFor();
      await ask.getByRole('button', { name: answer }).click();
      await ask.waitFor({ state: 'detached' });
      if (answer === '닫기') {
        await page.waitForFunction(() => document.querySelector('#status-ZD_002')?.value !== '완료'); // 고른 값 되돌림
      } else await page.locator('.list tbody tr', { hasText: 'ZD_002' }).locator('.status-pill', { hasText: '완료' }).waitFor();
      const b = await boundaryRow(page.request, token, cityId, 'ZD_002');
      assert.deepEqual([b.status === '완료', b.video_done], {
        닫기: [false, false], '바운더리만 완료': [true, false], '둘 다 완료': [true, true] }[answer], answer);
    }
  } finally {
    await resetField(page.request, token, cityId);
  }
});

// ---- 38차 영상 조사: 담당이 바뀌면 빠지기 · [삭제] · 표 배치 ----
async function fieldDoneZd002(request, token, cityId) {
  await ensureFieldUser(request, token);
  await resetField(request, token, cityId);
  await setAssignee(request, token, cityId, 'ZD_002', '말릭1');
  await apiCall(request, 'set_field_done', { city_id: cityId, bid: 'ZD_002', done: true }, token);
  await apiCall(request, 'set_video_note', { city_id: cityId, bid: 'ZD_002', note: '영상 확인' }, token);
}

scenario('b38_unassign_removes_from_video', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await fieldDoneZd002(page.request, token, cityId);
  try {
    await login(page, '배준호', '0000');
    const video = page.locator('.video-survey');
    await video.locator('tr', { hasText: 'ZD_002' }).waitFor();
    assert.equal(await video.locator('tr', { hasText: 'ZD_002' }).locator('td').nth(2).textContent(), '말릭1'); // 지금 담당자(39차: 영상 조사자 다음 칸)
    await page.locator('#assignee-ZD_002').selectOption('');
    await video.getByText('현장 완료된 바운더리가 없습니다').waitFor(); // 새로고침 없이 바로 빠짐
    const b = await boundaryRow(page.request, token, cityId, 'ZD_002');
    assert.deepEqual([b.assignee, b.field_done, b.video_note], [null, false, '영상 확인']); // 메모는 남는다
    // 다시 현장 조사자로 배정해도 저절로 돌아오지 않는다(현장 완료는 새로)
    await page.locator('#assignee-ZD_002').selectOption('말릭1');
    await page.locator('#field-done-ZD_002').waitFor();
    assert.equal(await page.locator('#field-done-ZD_002').isChecked(), false);
    assert.equal(await video.locator('tr', { hasText: 'ZD_002' }).count(), 0);
  } finally {
    await resetField(page.request, token, cityId);
  }
});

scenario('b38_video_remove_cancel_then_remove', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await fieldDoneZd002(page.request, token, cityId);
  try {
    await login(page, '배준호', '0000');
    const vrow = page.locator('.video-survey tr', { hasText: 'ZD_002' });
    await vrow.getByRole('button', { name: 'ZD_002 영상 조사 현황에서 빼기' }).click();
    const ask = page.locator('dialog.ask-remove');
    await ask.getByText('영상 조사 현황에서 뺄까요?').waitFor();
    await ask.getByText('영상 조사자와 영상 조사 완료 기록도 지워집니다.').waitFor();
    await ask.getByRole('button', { name: '취소' }).click();
    await ask.waitFor({ state: 'detached' });
    await page.waitForTimeout(300);
    assert.equal(await vrow.count(), 1);
    const kept = await boundaryRow(page.request, token, cityId, 'ZD_002');
    assert.deepEqual([kept.field_done, kept.video_note], [true, '영상 확인']);
    await vrow.getByRole('button', { name: 'ZD_002 영상 조사 현황에서 빼기' }).click();
    await ask.getByRole('button', { name: '빼기' }).click();
    await ask.waitFor({ state: 'detached' });
    await page.locator('.video-survey').getByText('현장 완료된 바운더리가 없습니다').waitFor();
    await page.waitForFunction(() => document.querySelector('#field-done-ZD_002')?.checked === false); // 비고 체크도 풀림
    const b = await boundaryRow(page.request, token, cityId, 'ZD_002');
    assert.deepEqual([b.field_done, b.video_note, b.video_done], [false, null, false]);
    // 비고에서 사람이 다시 체크하면 돌아온다
    await page.locator('#field-done-ZD_002').check();
    await page.locator('.video-survey tr', { hasText: 'ZD_002' }).waitFor();
  } finally {
    await resetField(page.request, token, cityId);
  }
});

// 42차 A4(사용자 "영상 조사 현황도 높이 고정해놓고 스크롤 되게 해줘"): 현황 표와 같은 .scroll 상자 — 같은 최대 높이, 카드 안에서 몸만
// 스크롤, 머리줄은 붙어 있음. 짧으면 내용만큼(빈 띠 없음). 행이 많은 도시는 dashboard 응답에 현장 완료 행을 덧붙여 흉내 낸다(서버 값은 안 바꿈).
scenario('b42_video_table_fixed_height_scroll', async (page) => {
  const N = 14;
  await page.route('**/api', async (route) => {
    if (jsonBody(route.request()).action !== 'dashboard') return route.fallback();
    const res = await route.fetch();
    const d = await res.json();
    if (d.city_id != null) {
      const base = d.boundaries.find((b) => b.bid === 'ZD_001') ?? d.boundaries[0];
      for (let i = 0; i < N; i++) {
        d.boundaries.push({ ...base, bid: `VZ_${String(i).padStart(2, '0')}`, polygon: null, field_done: true, field_done_at: '2026-11-07T08:00:00Z',
          assignee_field: '김봉근', video_done: false, video_note: null });
      }
    }
    return route.fulfill({ response: res, json: d });
  });
  await login(page, '배준호', '0000');
  const video = page.locator('.video-survey');
  await video.locator('tbody tr', { hasText: 'VZ_13' }).waitFor({ state: 'attached' });
  const m = await page.evaluate(() => {
    const v = document.querySelector('.video-survey .scroll');
    const l = document.querySelector('.list-kind .scroll');
    const rows = [...v.querySelectorAll('tbody tr')].map((r) => Math.round(r.getBoundingClientRect().height));
    const card = document.querySelector('.video-survey').getBoundingClientRect().height;
    v.scrollTop = 200;
    const th = v.querySelector('thead th').getBoundingClientRect().top - v.getBoundingClientRect().top;
    return { vMax: getComputedStyle(v).maxHeight, lMax: getComputedStyle(l).maxHeight, h: v.clientHeight, sh: v.scrollHeight, top: v.scrollTop,
             th: Math.round(th), rows, card };
  });
  assert.equal(m.vMax, m.lMax, '현황 표와 같은 최대 높이');
  assert.ok(m.sh > m.h && m.h <= parseFloat(m.vMax) && m.top === 200, `몸이 칸 안에서 스크롤 ${JSON.stringify(m)}`);
  assert.equal(m.th, 0, '머리줄은 붙어 있다');
  assert.equal(new Set(m.rows).size, 1, `40차 한 줄 높이 ${m.rows}`);
  assert.ok(m.card < parseFloat(m.vMax) + 120, `카드 높이 고정 ${m.card}`);
  // 짧은 목록: 빈 띠 없이 내용만큼
  await page.unroute('**/api');
  await page.reload();
  await page.locator('.list tbody tr').first().waitFor();
  const short = await page.evaluate(() => {
    const v = document.querySelector('.video-survey .scroll');
    return v ? { h: v.clientHeight, sh: v.scrollHeight, table: v.querySelector('table').offsetHeight } : null;
  });
  if (short) assert.ok(short.sh === short.h && Math.abs(short.h - short.table) <= 1, `짧으면 내용만큼 ${JSON.stringify(short)}`);
});

// 표가 카드를 채운다(빈 띠 없음) · 비고는 비율만큼만 · 영상 조사 날짜·완료·삭제 한 줄, [저장]은 영상 조사자 입력 옆(39차) · 행 첫 줄이 같은 높이.
// B38_SHOTS=디렉터리면 그 폭들의 스크린샷도(.superpowers/sdd/b38-*.png).
async function b38Layout(page) {
  return page.evaluate(() => {
    const out = {};
    for (const sc of document.querySelectorAll('.list-kind .scroll, .video-survey .scroll')) {
      const t = sc.querySelector('table');
      const key = sc.closest('.video-survey') ? 'video' : sc.closest('.list-kind').dataset.kind;
      const ths = [...t.querySelectorAll('thead th')];
      out[key] = { scroll: sc.clientWidth, table: t.offsetWidth, cols: ths.map((th) => th.offsetWidth) };
    }
    const vr = document.querySelector('.video-survey tbody tr');
    if (vr) {
      const acts = [...vr.querySelectorAll('.video-acts > *')].map((e) => Math.round(e.getBoundingClientRect().top + e.getBoundingClientRect().height / 2));
      const ta = vr.querySelector('.video-note-edit input')?.getBoundingClientRect(); // 39차: 영상 조사자 한 줄 입력(관리자만)
      const save = [...vr.querySelectorAll('button')].find((x) => x.textContent === '저장')?.getBoundingClientRect();
      const mid = (r) => (r ? r.top + r.height / 2 : undefined);
      out.vrow = { acts, taRight: ta?.right, saveLeft: save?.left, taMid: mid(ta), saveMid: mid(save) };
    }
    return out;
  });
}

scenario('b38_tables_fill_card_and_rows_aligned', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await fieldDoneZd002(page.request, token, cityId);
  const shotDir = process.env.B38_SHOTS;
  try {
    for (const [who, pin, tag] of [['배준호', '0000', 'admin'], ['말릭1', '4321', 'field']]) {
      await login(page, who, pin);
      await page.locator('.video-survey tr', { hasText: 'ZD_002' }).waitFor();
      for (const w of [1280, 1440, 1920]) {
        await page.setViewportSize({ width: w, height: 900 });
        await page.waitForTimeout(150);
        const L = await b38Layout(page);
        // 46차: 지도가 표 옆(1360 이상·보통)이고 종이가 칸 최소 폭 합보다 좁으면 표는 최소 폭 그대로 종이 안 가로 스크롤(페이지는 아님)
        const beside = await page.evaluate(() => !!document.querySelector('.bnd-split:not(.map-min) > .map-panel:not([hidden])') && innerWidth >= 1440);
        for (const k of ['alley', 'video']) {
          assert.ok(L[k].table >= L[k].scroll - 1, `${tag} ${w} ${k} 표 ${L[k].table} < 칸 ${L[k].scroll}`); // 빈 띠 없음
          if (k === 'alley' && beside && L[k].table > L[k].scroll + 1) {
            assert.ok(Math.abs(L[k].table - L[k].cols.reduce((a, b) => a + b, 0)) <= 2, `${tag} ${w} 지도 옆 표 = 칸 최소 폭 합`);
            continue;
          }
          assert.ok(L[k].table <= L[k].scroll + 1, `${tag} ${w} ${k} 가로 스크롤 ${L[k].table} > ${L[k].scroll}`);
        }
        const c = L.alley.cols;
        const note = c[c.length - 2];
        assert.ok(note / L.alley.table < 0.22, `${tag} ${w} 비고 ${note}/${L.alley.table}`); // 비고가 남는 폭을 다 먹지 않음
        const vc = L.video.cols;
        const who = vc[1] / L.video.table; // 39차: 영상 조사자는 둘째 칸, 짧은 입력 + [저장]
        assert.ok(who >= 0.2 && who <= 0.25, `${tag} ${w} 영상 조사자 ${who}`);
        assert.ok(Math.max(...L.vrow.acts) - Math.min(...L.vrow.acts) <= 2, `${tag} ${w} 영상 조사 한 줄 ${L.vrow.acts}`);
        if (tag === 'admin') {
          assert.ok(L.vrow.saveLeft >= L.vrow.taRight && Math.abs(L.vrow.saveMid - L.vrow.taMid) <= 2, `${tag} ${w} [저장]은 입력 옆 한 줄`);
        } else assert.equal(L.vrow.taRight, undefined, `${tag} ${w} 조사자는 입력 없음`); // 39차 A3-1
        if (shotDir) await page.screenshot({ path: join(shotDir, `b38-after-${tag}-${w}.png`), fullPage: true });
      }
      await page.setViewportSize({ width: 390, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, `${tag} 390 가로 스크롤`);
      if (shotDir) await page.screenshot({ path: join(shotDir, `b38-after-${tag}-390.png`), fullPage: true });
      await page.setViewportSize({ width: 1280, height: 900 });
      await logout(page);
    }
    // 편집 모드(관리자) — 카드를 채운다
    await login(page, '배준호', '0000');
    await page.locator('.list .card-head').getByRole('button', { name: '편집' }).click();
    await page.locator('.list td.edit-cell').first().waitFor();
    for (const w of [1280, 1920]) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.waitForTimeout(150);
      const L = await b38Layout(page);
      assert.ok(L.alley.table >= L.alley.scroll - 1, `편집 ${w} 표 ${L.alley.table} / ${L.alley.scroll}`);
      if (shotDir) await page.screenshot({ path: join(shotDir, `b38-after-edit-${w}.png`), fullPage: true });
    }
  } finally {
    await resetField(page.request, token, cityId);
  }
});

// 38차 A2: 수동 상태·손으로 고친 날짜 행도 덧줄 없이 다른 행과 같은 높이(첫 줄 ID·조사자·고르기·날짜 가운데 맞춤), '상태' 머리 =
// 고르기 왼쪽 끝. 수동/자동은 툴팁·테두리로 구분, ↺(자동 날짜로 되돌리기)가 예전 [되돌리기]와 같은 일을 하고 칸 폭은 그대로.
scenario('b38_status_rows_first_line_aligned', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await setDates(page.request, token, cityId, 'ZD_002', 'start', shiftDay(today, -1)); // 날짜를 넣으면 상태가 날짜 규칙으로 — 상태는 뒤에
  await apiCall(page.request, 'set_status', { city_id: cityId, bid: 'ZD_002', status: '진행중' }, token);
  try {
    await login(page, '배준호', '0000');
    const row = page.locator('.list tbody tr', { hasText: 'ZD_002' });
    await row.locator('select.row-status.by-hand[title="사람이 고른 상태"]').waitFor();
    assert.equal(await page.locator('.list tbody tr', { hasText: 'ZD_001' }).locator('select.row-status.by-hand').count(), 0);
    assert.equal(await row.locator('.kind-manual, .kind-est').count(), 0); // 덧줄 없음
    const h = await rowHeights(page, '.list tbody tr');
    assert.ok(oneHeight(h), `행 높이 ${h}`); // 40차: 반 픽셀(행 위치 소수점)은 같은 높이
    const m = await page.evaluate(() => {
      const mid = (e) => { const r = e.getBoundingClientRect(); return r.top + r.height / 2; };
      const textMid = (e) => { const g = document.createRange(); g.selectNodeContents(e); const r = g.getBoundingClientRect(); return r.top + r.height / 2; };
      const tr = [...document.querySelectorAll('.list tbody tr')].find((t) => t.dataset.bid === 'ZD_002');
      const top = tr.getBoundingClientRect().top;
      const sel = tr.querySelector('select.row-status');
      const th = [...document.querySelectorAll('.list thead th')].find((h) => (h.querySelector('select')?.options[0].text ?? h.textContent) === '상태');
      const g = document.createRange();
      g.selectNodeContents(th);
      return { id: textMid(tr.querySelector('td.bid')) - top, assignee: mid(tr.querySelector('#assignee-ZD_002')) - top,
               status: mid(sel) - top, start: mid(tr.querySelector('#date-ZD_002-start')) - top,
               selLeft: sel.getBoundingClientRect().left, thLeft: g.getBoundingClientRect().left };
    });
    for (const k of ['id', 'status', 'start']) assert.ok(Math.abs(m[k] - m.assignee) <= 2, `${k} ${m[k]} vs 조사자 ${m.assignee}`);
    assert.ok(Math.abs(m.selLeft - m.thLeft) <= 3, `상태 머리 ${m.thLeft} vs 고르기 ${m.selLeft}`);
    if (process.env.B38_SHOTS) {
      for (const w of [1280, 1920]) {
        await page.setViewportSize({ width: w, height: 900 });
        await page.locator('.list').screenshot({ path: join(process.env.B38_SHOTS, `b38-after-rows-${w}.png`) });
      }
      await page.setViewportSize({ width: 1280, height: 800 });
    }
    // ↺: 손으로 고친 시작일만, 누르면 자동 날짜로(예전 [되돌리기]) — 아이콘이 사라져도 칸 폭·입력 폭 그대로
    const start = page.locator('#date-ZD_002-start');
    assert.equal(await start.getAttribute('title'), '손으로 고친 날짜');
    const w0 = await start.evaluate((e) => e.getBoundingClientRect().width);
    const revert = row.getByRole('button', { name: 'ZD_002 시작일 자동 날짜로 되돌리기' });
    assert.equal(await revert.getAttribute('title'), '자동 날짜로 되돌리기');
    assert.equal(await row.getByRole('button', { name: 'ZD_002 완료일 자동 날짜로 되돌리기' }).count(), 0);
    await revert.focus();
    await page.keyboard.press('Enter'); // 키보드로도
    await page.waitForFunction(() => document.querySelector('#date-ZD_002-start')?.getAttribute('title') !== '손으로 고친 날짜');
    assert.equal(await row.getByRole('button', { name: /자동 날짜로 되돌리기/ }).count(), 0);
    const w1 = await page.locator('#date-ZD_002-start').evaluate((e) => e.getBoundingClientRect().width);
    assert.ok(Math.abs(w1 - w0) <= 0.5, `입력 폭 ${w0} → ${w1}`);
  } finally {
    await resetBoundaries(page.request, token, cityId);
  }
});

// ---- 40차: 표 안 값 밑 작은 글씨 없음 — 현황 표·영상 조사 표의 본문 행은 모두 같은 높이(1440px) ----
// 영상 조사자 메모(이름 · 날짜)·수동 상태·손으로 고친 날짜·현장 완료 체크가 있는 행(ZD_002)도 다른 행과 같은 높이.
// B40_SHOTS=디렉터리면 표가 있는 화면들의 1440·390 스크린샷(b40-<B40_TAG>-*.png, 기본 tag 'after').
const rowHeights = (page, sel) => page.evaluate((s) => [...document.querySelectorAll(s)].map((t) => t.getBoundingClientRect().height), sel);
const oneHeight = (h) => h.length > 0 && Math.max(...h) - Math.min(...h) <= 1; // 행 위치의 소수점 반 픽셀은 같은 높이로

scenario('b40_table_rows_one_height', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await fieldDoneZd002(page.request, token, cityId); // 영상 조사자 '영상 확인'(누가·언제 기록) + 비고 [현장 완료] 체크
  await setDates(page.request, token, cityId, 'ZD_002', 'start', shiftDay(today, -1)); // 수정됨 날짜(↺)
  await apiCall(page.request, 'set_status', { city_id: cityId, bid: 'ZD_002', status: '진행중' }, token); // 사람이 고른 상태
  const dir = process.env.B40_SHOTS;
  const tag = process.env.B40_TAG ?? 'after';
  const shot = async (name, loc = page) => {
    if (!dir) return;
    for (const w of [1440, 390]) {
      await page.setViewportSize({ width: w, height: 900 });
      await page.waitForTimeout(150);
      await loc.screenshot({ path: join(dir, `b40-${tag}-${name}-${w}.png`), ...(loc === page ? { fullPage: true } : {}) });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  try {
    for (const [who, pin, role] of [['배준호', '0000', 'admin'], ['말릭1', '4321', 'field']]) {
      await login(page, who, pin);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.locator('.video-survey tr', { hasText: 'ZD_002' }).waitFor();
      await page.waitForTimeout(150);
      await shot(`city-${role}`);
      for (const sel of ['.list tbody tr', '.video-survey tbody tr']) {
        const h = await rowHeights(page, sel);
        assert.ok(oneHeight(h), `${role} ${sel} 행 높이 ${h}`);
      }
      // 사라진 덧줄의 정보는 툴팁(title)으로 남는다
      const vnote = page.locator('.video-survey tr', { hasText: 'ZD_002' }).locator('td.video-note');
      assert.equal(await vnote.locator('.kind-manual').count(), 0);
      assert.match(await vnote.locator(role === 'admin' ? 'input' : '.video-note-text').getAttribute('title'), /^.+ · \d+\/\d+ 입력$/);
      if (role === 'admin') {
        await page.locator('.list .card-head').getByRole('button', { name: '편집' }).click();
        await page.locator('.list tbody tr', { hasText: 'ZD_001' }).getByRole('button', { name: 'ZD_001 이름 수정' }).click();
        await page.locator('#rename-ZD_001').waitFor();
        await shot('edit', page.locator('.list'));
        const eh = await rowHeights(page, '.list tbody tr');
        assert.ok(oneHeight(eh), `편집(이름 수정 열림) 행 높이 ${eh}`);
        await page.locator('#rename-ZD_001').press('Escape');
        await page.locator('.list .card-head').getByRole('button', { name: '편집' }).click();
        await sideClick(page, '사용자 관리');
        const users = page.locator('dialog.dlg');
        await users.locator('tbody tr', { hasText: '김봉근' }).getByRole('button', { name: 'PIN 바꾸기' }).click();
        await shot('users');
        await users.getByRole('button', { name: '닫기' }).first().click();
        await page.locator('nav.tabs .tab-all').click();
        await page.locator('.ov-table tbody tr').first().waitFor();
        await shot('overview');
      }
      await logout(page);
    }
  } finally {
    await resetField(page.request, token, cityId);
    await resetBoundaries(page.request, token, cityId);
  }
});

// ---- 41차 다시 디자인: 사이드바·서랍·지도 패널(최소화·최대화) ----
scenario('b41_sidebar_switch_and_phone_drawer', async (page) => {
  await login(page, '배준호', '0000');
  await page.locator('.list tbody tr').first().waitFor();
  // 넓은 화면: 사이드바(nav.tabs)로 도시 바꾸기, 지금 도시 = aria-current
  await page.locator('nav.tabs').getByRole('button', { name: '전체', exact: true }).click();
  await page.locator('.ov-table tbody tr').first().waitFor();
  assert.equal(await page.locator('nav.tabs .tab-all').getAttribute('aria-current'), 'page');
  await page.locator('nav.tabs').getByRole('button', { name: '테스트시', exact: true }).click();
  await page.locator('.list tbody tr').first().waitFor();
  await page.locator('.page-head h1', { hasText: '테스트시' }).waitFor();
  assert.match(await page.locator('.page-time').innerText(), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} 기준$/);
  assert.equal(await page.locator('.mbar').isVisible(), false, '윗줄은 넓은 화면에서 숨김');
  // 휴대폰: 윗줄 [메뉴] → 서랍(뒤 본문 inert) → Esc로 닫힘, 포커스는 [메뉴]로
  await page.setViewportSize({ width: 390, height: 844 });
  const menu = page.getByRole('button', { name: '메뉴' });
  await page.locator('#app-side').waitFor({ state: 'hidden' }); // 서랍 닫힘(넓은 화면에서 줄어들 땐 visibility가 한 번 늦게 바뀐다)
  await menu.click();
  await page.locator('#app-side nav.tabs').getByRole('button', { name: '테스트시', exact: true }).waitFor();
  assert.equal(await menu.getAttribute('aria-expanded'), 'true');
  assert.equal(await page.evaluate(() => document.querySelector('.wrap').inert), true);
  assert.equal(await page.evaluate(() => document.activeElement?.closest('#app-side') != null), true, '포커스가 서랍 안');
  await page.keyboard.press('Escape');
  await page.locator('#app-side').waitFor({ state: 'hidden' });
  assert.equal(await menu.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.evaluate(() => document.querySelector('.wrap').inert), false);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '메뉴');
  // 바깥(막)을 누르면 닫힘
  await menu.click();
  await page.locator('#app-side').waitFor();
  await page.mouse.click(380, 400);
  await page.locator('#app-side').waitFor({ state: 'hidden' });
  // 도시 바꾸기는 윗줄 고르기로 한 번에
  await page.getByLabel('도시 고르기').selectOption({ label: '전체' });
  await page.locator('.ov-table tbody tr').first().waitFor();
  await page.getByLabel('도시 고르기').selectOption({ label: '테스트시' });
  await page.locator('.list tbody tr').first().waitFor();
  // 서랍 안 [로그아웃]
  await menu.click();
  await page.locator('#app-side').getByRole('button', { name: '로그아웃' }).click();
  await page.getByLabel('PIN').waitFor();
  assert.equal(await page.evaluate(() => document.querySelector('.wrap').inert), false);
});

scenario('b41_map_panel_minimize_maximize_focus', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, '배준호', '0000');
  await bndPaths(page);
  // 보통: 60차 — 지도 = 위 막대 밑 무대 전체, 현황 표는 그 아래 서랍(지도 아래 끝에 걸친 자리부터)
  const side = await page.evaluate(() => [document.querySelector('.list-area .card'), document.querySelector('.map-panel')].map((e) => e.getBoundingClientRect()).map((r) => [Math.round(r.top), Math.round(r.left), Math.round(r.bottom), Math.round(r.width)]));
  assert.ok(side[1][0] === 56 && side[1][1] === 0 && side[1][3] === 1440 && side[0][0] >= side[1][2] - 112, JSON.stringify(side));
  // 표 → 지도(보통)
  const zoom = () => page.evaluate(() => document.querySelector('.map-canvas').__lmap.getZoom());
  let z0 = await zoom();
  await page.locator('.list tbody tr', { hasText: 'ZD_001' }).locator('td').nth(3).click();
  await page.waitForFunction((z) => document.querySelector('.map-canvas').__lmap.getZoom() !== z, z0);
  // 최소화 → 현황 표가 묶음 전체 폭, 알약에 작은 범례
  await minBtn(page).click();
  await pillBtn(page).waitFor();
  assert.equal(await page.locator('.stage.map-min').count(), 1); // 60차: 무대가 지도 없는 보통 구역
  assert.equal(await page.locator('.map-dock .map-pill-legend i').count(), 3);
  const kpiW = await page.locator('.list-area .card').first().evaluate((e) => e.getBoundingClientRect().width);
  const topW = await page.locator('.drawer').evaluate((e) => e.getBoundingClientRect().width); // 표 = 서랍 전체 폭
  assert.ok(Math.abs(kpiW - topW) <= 1, `${kpiW} ${topW}`);
  // 다시 보통 → 같은 지도(새로 안 만듦)
  await pillBtn(page).click();
  await minBtn(page).waitFor();
  assert.equal(await page.locator('.leaflet-container').count(), 1);
  // 최대화: 화면 전체, 포커스 = [원래 크기], 주소 &view=map
  await fullBtn(page).click();
  await assertFull(page);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '원래 크기');
  assert.equal(await minBtn(page).isVisible(), false);
  // 최대화 중 행 클릭(가려진 행에 click) → 지도가 그 바운더리로
  await page.locator('.map-canvas').evaluate((c) => c.__lmap.setZoom(12, { animate: false }));
  z0 = await zoom();
  await page.locator('.list tbody tr', { hasText: 'ZD_002' }).locator('td').nth(3).evaluate((td) => td.click());
  await page.waitForFunction((z) => document.querySelector('.map-canvas').__lmap.getZoom() !== z, z0);
  // Esc → 원래 크기, 포커스 = [지도 최대화], 주소에서 &view=map 빠짐
  await page.keyboard.press('Escape');
  await page.locator('.map-card:not(.map-full)').waitFor();
  assert.equal(await page.evaluate(() => location.hash), `#city=${cityId}`);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '지도 최대화');
  // 최소화로 기억된 사람도 &view=map 주소면 최대화로 연다
  await minBtn(page).click();
  await page.goto(`${BASE}#city=${cityId}&view=map`);
  await page.reload();
  await assertFull(page);
  await backBtn(page).click();
  await minBtn(page).waitFor();
  // 휴대폰: 60차 — 지도(맨 위, 화면 폭) → 오늘 제출(왼쪽 패널) → 현황 표(서랍 구역)
  await page.setViewportSize({ width: 390, height: 844 });
  const box = await page.evaluate(() => [document.querySelector('.map-panel'), document.querySelector('.today'), document.querySelector('.list-area .card')].map((e) => e.getBoundingClientRect()).map((r) => [Math.round(r.top), Math.round(r.width), Math.round(r.bottom)]));
  assert.ok(box[1][0] > box[0][0] && box[2][0] > box[1][2] && box[0][1] === 390, JSON.stringify(box));
});

// ---- 43차 휴무일 ----
// 관리자 [설정] 휴무일: 요일 체크(기본 일·월) + 오늘을 지정 휴무일(메모)로 [추가] → [휴무일 저장] → 오늘 제출 카드에 휴무 안내(마감 대신),
// 일일 조사 완료 현황 제목에 '휴무', 관리자 'n명 남음' 숨김. 조사자는 못 쓴다(403). 끝나면 dev_server 기본(휴무 없음)으로 되돌린다.
scenario('b43_holidays_settings_today_off', async (page) => {
  const token = await adminLogin(page.request);
  const DEFAULT = { weekly: [], dates: [] }; // dev_server 시드
  try {
    await login(page, '배준호', '0000');
    await sideClick(page, '설정');
    const dlg = page.getByRole('dialog', { name: '설정' });
    const box = dlg.locator('.holidays');
    for (const d of [0, 1, 2, 3, 4, 5, 6]) assert.equal(await box.locator(`#holiday-wd-${d}`).isChecked(), false);
    await box.locator('#holiday-wd-0').check(); // 일요일 휴무(저장되는지 아래 API로 본다)
    await box.getByLabel('휴무일 날짜').fill(riyadhDay());
    await box.getByLabel('휴무일 메모').fill('국경일');
    await box.getByRole('button', { name: '추가' }).click();
    await box.getByText(`${riyadhDay()} · 국경일`).waitFor();
    await box.getByRole('button', { name: '휴무일 저장' }).click();
    await box.getByText('저장했습니다').waitFor();
    await dlg.getByRole('button', { name: '닫기' }).first().click();
    const today = page.locator('.today');
    await today.getByText('오늘은 휴무일입니다 · 국경일').waitFor();
    assert.equal(await today.locator('.deadline', { hasText: '마감' }).count(), 0);
    assert.equal(await today.getByText(/\d+명 남음/).count(), 0); // 휴무일엔 남은 사람 수 없이
    assert.deepEqual((await apiCall(page.request, 'dashboard', {}, token)).holidays, { weekly: [0], dates: [{ day: riyadhDay(), note: '국경일' }] });
    await page.locator('.done-today .done-day-title', { hasText: '휴무)' }).waitFor(); // 61차: 날짜는 일일 조사 연장 줄
    // 조사자는 휴무일을 못 바꾼다
    const { token: sv } = await apiCall(page.request, 'login', { name: '김봉근', pin: '1111' });
    const res = await page.request.post(`${BASE}api`, { headers: { Authorization: `Bearer ${sv}` }, data: { action: 'settings_set', key: 'holidays', value: DEFAULT } });
    assert.equal(res.status(), 403);
  } finally {
    await apiCall(page.request, 'settings_set', { key: 'holidays', value: DEFAULT }, token);
  }
});

// 12-13 도시 휴무(12-18부터 [도시 설정]): [모든 도시 기본을 따르기] 끄고 금요일 → 저장 → 그 도시 대시보드만 금요일 휴무,
// 다른 도시는 기본 그대로. 다시 따르기로 저장하면 기본. 끝나면 API로 되돌린다.
scenario('b1213_city_holidays', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  const other = await newCity(page.request, token, `휴무다른시${Date.now() % 100000}`);
  try {
    // 12-18: 도시 휴무는 [도시 설정]에서(관리자 [설정]엔 모든 도시 기본만)
    const dlg = await openCitySettings(page, cityId);
    const box = dlg.locator('#city-holidays');
    const follow = box.locator('#holiday-follow');
    assert.equal(await follow.isChecked(), true);
    assert.equal(await box.locator('#holiday-wd-5').isDisabled(), true); // 따르는 동안 칸 잠금
    await follow.uncheck();
    await box.locator('#holiday-wd-5').check();
    await box.getByRole('button', { name: /휴무일 저장$/ }).click();
    await box.getByText('저장했습니다').waitFor();
    const h = async (city_id) => (await apiCall(page.request, 'dashboard', { city_id }, token));
    assert.deepEqual((await h(cityId)).holidays, { weekly: [5], dates: [] });
    assert.deepEqual((await h(cityId)).holidays_city, { weekly: [5], dates: [] });
    assert.deepEqual((await h(other)).holidays, { weekly: [], dates: [] }); // dev_server 기본(휴무 없음) 그대로
  } finally {
    await apiCall(page.request, 'city_holidays_set', { city_id: cityId, value: null }, token);
  }
  assert.equal((await apiCall(page.request, 'dashboard', { city_id: cityId }, token)).holidays_city, null);
});

// 리뷰 I1: 지도를 못 그리는 도시(시트로 만든 도시, 폴리곤 없음)도 패널을 최소화할 수 있다. 작은 안내 카드 + [지도 최소화].
scenario('b41_map_panel_minimize_when_no_map', async (page) => {
  const token = await adminLogin(page.request);
  const name = `시트지도없음${Date.now() % 100000}`;
  const cityId = await newCity(page.request, token, name);
  try {
    await apiCall(page.request, 'sheet_city_boundaries', { city_id: cityId, rows: [{ bid: 'SN_1', length_m: 100 }] }, token);
    await apiCall(page.request, 'city_set_sheet_tab', { city_id: cityId, tab: `${name} 현황` }, token);
    await login(page, '배준호', '0000');
    await page.goto(`${BASE}#city=${cityId}`);
    await page.reload();
    await page.locator('.map-panel').getByText('지도 없음(시트에서 가져온 도시)').waitFor();
    const h = await page.locator('.map-panel .map-card').evaluate((e) => Math.round(e.getBoundingClientRect().height)); // 60차: 패널 = 무대 바탕, 안내 카드만 작게
    assert.ok(h <= 200, `지도 없음 카드 높이 ${h}`);
    await minBtn(page).click();
    await pillBtn(page).waitFor();
    await page.locator('#map-panel').waitFor({ state: 'hidden' }); // 72차: 흐려지며 사라진 뒤
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '지도 펼치기');
  } finally {
    await apiCall(page.request, 'city_delete', { city_id: cityId, confirm_name: name, trash_drive: false }, token).catch(() => {});
  }
});

// 리뷰 I1·I2: 지도 모듈을 받는 중(처음 펼칠 때)에도 [지도 최소화]가 있고 포커스가 거기로 간다. 모듈을 못 받아도 최소화된다.
scenario('b41_map_panel_focus_while_loading_and_on_failure', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  let release;
  const gate = new Promise((r) => (release = r));
  await page.route('**/js/ui/map.js', async (route) => { await gate; return route.fallback(); }); // 받는 중을 붙잡아 둔다
  await login(page, '김봉근', '1111'); // 60차: 조사자도 보통으로 시작 — 모듈을 받는 중에도 [지도 최소화]가 있다
  await page.locator('.list tbody tr').first().waitFor();
  await minBtn(page).waitFor();
  assert.equal(await page.locator('.map-card').count(), 0); // 아직 받는 중
  await minBtn(page).click();
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '지도 펼치기', '최소화 뒤 포커스');
  await pillBtn(page).click();
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '지도 최소화', '펼친 뒤 포커스');
  assert.equal(await page.locator('.map-card').count(), 0); // 아직 받는 중
  await minBtn(page).click();
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '지도 펼치기', '최소화 뒤 포커스');
  await pillBtn(page).click();
  release();
  await bndPaths(page);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), '지도 최소화');
  // 모듈을 못 받으면 안내 + [지도 최소화]
  await page.unroute('**/js/ui/map.js');
  await page.route('**/js/ui/map.js', (route) => route.abort());
  await page.reload();
  await page.locator('.map-panel').getByText('지도를 불러오지 못했습니다').waitFor();
  await minBtn(page).click();
  await pillBtn(page).waitFor();
});

// 리뷰 R1-I1: 390px에서 [레이어·설정]을 열면 레이어 토글을 진짜로 누를 수 있다(링크 안내 줄이 위를 덮지 않는다) — 보통·오류 둘 다.
scenario('b41_map_tools_popover_toggles_clickable_390', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await login(page, '배준호', '0000'); // 1280에서 들어와 패널 = 보통
  await waitLinks(page, 'all', 10);
  await page.setViewportSize({ width: 390, height: 844 });
  const toggles = async (what) => {
    const bar = await mapTools(page);
    await bar.locator('.map-link-hint-row').getByText(/링크|회선/).waitFor(); // 안내 줄은 팝오버 안 흐름
    for (const name of ['메인도로', '골목길']) {
      const b = bar.getByRole('button', { name, exact: true });
      await b.scrollIntoViewIfNeeded();
      const before = await b.getAttribute('aria-pressed');
      await b.click(); // force 없이 — 덮여 있으면 Playwright가 가로챔으로 실패
      assert.notEqual(await b.getAttribute('aria-pressed'), before, `${what} ${name}`);
      await b.click();
      assert.equal(await b.getAttribute('aria-pressed'), before, `${what} ${name} 되돌림`);
    }
    await page.locator('.map-card').getByRole('button', { name: '레이어·설정' }).click(); // 닫기
  };
  await toggles('보통');
  // 오류 상태: 받기를 끊고 다시 읽음 → 안내 줄이 지도 위(팝오버 닫힘)에 보이고, 팝오버를 열어도 토글은 눌린다
  await page.evaluate(() => caches.delete('ksa-links-v1'));
  const cut = (route) => (jsonBody(route.request()).action === 'asset_get' ? route.abort() : route.fallback());
  await page.route('**/api', cut);
  await page.reload();
  await openMap(page); // 60차: 휴대폰 폭도 기본 보통(최소화돼 있을 때만 알약)
  await page.locator('.map-link-hint-row').getByText('회선이 느려 링크를 다 받지 못했습니다').waitFor();
  assert.equal(await page.locator('.map-layers').isVisible(), false); // 팝오버를 안 열어도 보인다
  await toggles('오류');
  await page.unroute('**/api', cut);
});

// ---- 45차: 배치 정렬 · 바운더리 없는 도시 가운데 · 지도 [일일 현황] ----
// 46차(지도 = 현황 표 옆): 지도 패널 위 끝 = 첫 표 위 끝 ±1, 표 종이 왼쪽 = 묶음 왼쪽, Leaflet 크기 = 카드 크기, 가로 스크롤 없음.
async function b45Edges(page) {
  return page.evaluate(() => {
    const r = (s) => document.querySelector(s).getBoundingClientRect();
    const split = r('.bnd-split'), panel = r('.map-panel'), card = r('.map-panel .map-card');
    const list = [...document.querySelectorAll('.list-area .card')].map((e) => e.getBoundingClientRect());
    const m = document.querySelector('.map-canvas').__lmap;
    return {
      top: panel.top - list[0].top, left: panel.left - list[0].right, height: panel.height, card: card.height, leaflet: m?.getSize().y,
      tables: list.map((c) => c.left - split.left),
      hscroll: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}
function b45AssertAligned(e, label) {
  assert.ok(Math.abs(e.top) <= 1 && e.left > 0, `${label} 지도 위 끝·옆 ${JSON.stringify(e)}`);
  assert.ok(e.tables.length && e.tables.every((l) => Math.abs(l) <= 1), `${label} 표 종이 ${JSON.stringify(e.tables)}`);
  assert.ok(Math.abs(e.leaflet - e.card) <= 2, `${label} Leaflet ${JSON.stringify(e)}`);
  assert.equal(e.hscroll, 0, `${label} 가로 스크롤`);
}

scenario('b45_top_grid_map_height_follows_left_column', async (page) => {
  // 60차(지도 중심)로 다시 씀: 넓으면 지도 = 위 막대 밑 화면 높이(최소 560), Leaflet 크기 = 카드 크기, 패널은 그 위에 뜬다. 좁으면(<1024) 지도 높이 300 고정, 표 위.
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  const edges = () => page.evaluate(() => {
    const c = document.querySelector('.map-panel .map-card').getBoundingClientRect();
    const t = document.querySelector('.stage > .top').getBoundingClientRect();
    const d = document.querySelector('.drawer').getBoundingClientRect();
    return { top: c.top, h: c.height, w: c.width, leaflet: document.querySelector('.map-canvas').__lmap?.getSize().y, panelTop: t.top, panelBottom: t.bottom, drawerTop: d.top,
      hscroll: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  });
  for (const [width, height] of [[1440, 900], [1440, 800], [1600, 600]]) {
    await page.setViewportSize({ width, height });
    await login(page, '배준호', '0000');
    await bndPaths(page);
    await page.waitForFunction(() => {
      const c = document.querySelector('.map-panel .map-card');
      return Math.abs(document.querySelector('.map-canvas').__lmap.getSize().y - c.clientHeight) <= 2;
    }, null, { timeout: 3000 });
    const e = await edges();
    assert.ok(e.top === 56 && e.w === width && Math.abs(e.h - Math.max(560, height - 56)) <= 1, `${width}x${height} 지도 ${JSON.stringify(e)}`);
    assert.ok(Math.abs(e.leaflet - e.h) <= 2 && e.hscroll === 0, `${width}x${height} ${JSON.stringify(e)}`);
    assert.ok(e.panelTop === 128 && e.panelBottom <= e.drawerTop - 16 + 1, `${width}x${height} 패널이 서랍 위에서 끝남 ${JSON.stringify(e)}`);
    await logout(page);
  }
  // 조사자도 같은 무대
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, '김봉근', '1111');
  await openMap(page);
  await bndPaths(page);
  const f = await edges();
  assert.ok(f.top === 56 && Math.abs(f.h - 844) <= 1, `조사자 ${JSON.stringify(f)}`);
  // 좁은 폭(390·768·1023): 지도 높이 300 고정, 화면 폭, 표(서랍)는 지도 아래
  for (const [w, h] of [[390, 844], [390, 500], [768, 1024], [1023, 800]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(150);
    const ch = await page.locator('.map-panel .map-card').evaluate((c) => [c.getBoundingClientRect().height, c.getBoundingClientRect().width, c.getBoundingClientRect().bottom]);
    const lt = await page.locator('.list-area .card').first().evaluate((c) => c.getBoundingClientRect().top);
    // 75차 폰(<768): 화면 높이 62% · 147차: 낮은 폰은 (높이 − 320)까지 줄이고 최소 240 — 업로드 버튼 첫 화면. 태블릿은 300 고정
    const want = w < 768 ? Math.max(240, Math.min(h * 0.62, h - 320)) : 300;
    assert.ok(Math.abs(ch[0] - want) <= 1 && ch[1] === w && lt > ch[2], `${w}x${h} 지도 ${ch} 표 ${lt} (기대 ${want})`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
  }
});

// 46차(지도 = 표 옆) → 60차(지도 중심)로 다시 씀: 1440이면 지도가 무대(위)·표는 그 아래 서랍 전체 폭(날짜 입력까지 잘림 없음), 390이면 지도 → 표.
// 행에 올리면 지도에서 그 바운더리만 굵게(확대·이동 없음). [전체]도 같은 무대(도시별 표는 서랍).
scenario('b46_map_beside_tables_1440_stacked_390', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  const geo = (tableSel) => page.evaluate((q) => {
    const t = document.querySelector(q).getBoundingClientRect();
    const m = document.querySelector('.map-panel').getBoundingClientRect();
    return { tl: t.left, tr: t.right, tt: t.top, tw: t.width, ml: m.left, mt: m.top, mb: m.bottom, mw: m.width };
  }, tableSel);
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, '배준호', '0000');
  await bndPaths(page);
  let g = await geo('.list-area .card');
  assert.ok(g.mt === 56 && g.mw === 1440 && g.tt >= g.mb - 112 && g.tw === 1408, `1440 지도 위 · 표 서랍 ${JSON.stringify(g)}`);
  // 표 안: 날짜 입력이 잘리지 않고(완료일까지 보임), 가로로 넘치지 않는다(서랍 전체 폭)
  const sc = page.locator('.list .scroll');
  const e = await sc.evaluate((s) => {
    const r = s.getBoundingClientRect();
    const dates = [...s.querySelectorAll('tbody tr:first-child input.row-date')].map((i) => i.getBoundingClientRect());
    return { visRight: r.left + s.clientWidth, dateRight: Math.max(...dates.map((d) => d.right)), over: s.scrollWidth - s.clientWidth };
  });
  assert.ok(e.over <= 1 && e.dateRight <= e.visRight + 1, `표 ${JSON.stringify(e)}`);
  // fix I2: 행에 올리면 지도에서 그 바운더리 테두리만 굵게(확대·이동 없음), 벗어나면 되돌림
  const widths = () => page.locator('.map-canvas path.leaflet-interactive').evaluateAll((ps) => ps.map((p) => Number(p.getAttribute('stroke-width'))));
  const view = () => page.evaluate(() => { const m = document.querySelector('.map-canvas').__lmap; return [m.getZoom(), m.getCenter().lat, m.getCenter().lng].join(); });
  const w0 = await widths();
  const v0 = await view();
  await page.locator('.list tbody tr', { hasText: 'ZD_001' }).locator('td').nth(2).hover();
  await page.waitForFunction((n) => [...document.querySelectorAll('.map-canvas path.leaflet-interactive')].filter((p) => Number(p.getAttribute('stroke-width')) >= 4).length > n,
    w0.filter((w) => w >= 4).length);
  assert.equal(await view(), v0, '올리기만으론 지도가 안 움직인다');
  await page.locator('.drawer-tabs').hover();
  await page.waitForFunction((ws) => [...document.querySelectorAll('.map-canvas path.leaflet-interactive')].map((p) => Number(p.getAttribute('stroke-width'))).join() === ws.join(), w0);
  await page.evaluate(() => scrollTo(0, 0));
  await page.locator('#app-side').getByRole('button', { name: '전체', exact: true }).click();
  await page.locator('.ov-table tbody tr').first().waitFor();
  await page.locator('.map-panel .map-card').waitFor();
  // [전체]: 지도 = 무대(위), 도시별 표 = 그 아래 서랍
  const below = () => page.evaluate(() => {
    const m = document.querySelector('.map-panel').getBoundingClientRect();
    const t = document.querySelector('.ov-table').getBoundingClientRect();
    return { tt: t.top, tw: t.width, mt: m.top, mb: m.bottom, mw: m.width, inDrawer: !!document.querySelector('.drawer > .ov-table') };
  });
  let b = await below();
  assert.ok(b.mt === 56 && b.mw === 1440 && b.tt >= b.mb - 112 && b.inDrawer, `[전체] 1440 ${JSON.stringify(b)}`);
  // 최소화 → 알약은 무대 맨 위 오른쪽(지도가 나타날 자리), 다시 펼치면 같은 자리
  await page.locator('.map-panel').getByRole('button', { name: '지도 최소화' }).click();
  const pb = await pillBtn(page).evaluate((p) => {
    const r = p.getBoundingClientRect();
    const t = document.querySelector('.ov-table').getBoundingClientRect();
    return { inDock: !!p.closest('.stage > .map-dock'), top: r.top, right: r.right, tt: t.top, tr: t.right };
  });
  assert.ok(pb.inDock && pb.top < pb.tt && Math.abs(pb.right - pb.tr) <= 1, `[전체] 알약 ${JSON.stringify(pb)}`);
  // 73차: [전체] 지도 끄면 진행률 패널 = 아래 서랍과 같은 폭(왼쪽·오른쪽 끝 같게)
  await page.waitForFunction(() => !document.querySelector('.map-leaving') && !document.querySelector('.stage.morphing'));
  const ovw = await page.evaluate(() => [document.querySelector('.stage > .top'), document.querySelector('.drawer')].map((e) => { const r = e.getBoundingClientRect(); return [r.left, r.right]; }));
  assert.ok(Math.abs(ovw[0][0] - ovw[1][0]) <= 1 && Math.abs(ovw[0][1] - ovw[1][1]) <= 1, `[전체] 패널 폭 ${JSON.stringify(ovw)}`);
  await openMap(page);
  await page.locator('.map-panel .map-card').waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  b = await below();
  assert.ok(b.mb <= b.tt && b.mw === 390 && b.inDrawer, `[전체] 390 ${JSON.stringify(b)}`);
  await page.getByLabel('도시 고르기').selectOption({ label: '테스트시' });
  await page.locator('.list tbody tr').first().waitFor();
  g = await geo('.list-area .card');
  assert.ok(g.mb <= g.tt && g.mw === 390, `390 위 ${JSON.stringify(g)}`);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
});

// 폭 × 지도 상태(보통·최소화·최대화)에서 가로 스크롤 없음 + 최소화면 KPI가 위 칸 폭 전체, 알약 높이 = 머리줄 버튼 높이
scenario('b45_layout_matrix_no_hscroll', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await login(page, '배준호', '0000');
  await bndPaths(page);
  for (const [w, h] of [[1440, 900], [1280, 800], [1024, 768], [768, 1024], [390, 844], [844, 390]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(100);
    const over = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.equal(await over(), 0, `${w} 보통`);
    await page.locator('.map-panel').getByRole('button', { name: '지도 최소화' }).click();
    await page.locator('.stage.map-min').waitFor(); // 60차: 무대가 지도 없는 보통 구역
    assert.equal(await over(), 0, `${w} 최소화`);
    const m = await page.evaluate(() => {
      const r = (s) => document.querySelector(s).getBoundingClientRect();
      const btn = document.querySelector('.page-actions .btn');
      return { kpi: r('.list-area .card').width, top: r('.drawer').width, pill: r('.map-pill').height, btn: btn?.getBoundingClientRect().height };
    });
    assert.ok(Math.abs(m.kpi - m.top) <= 1, `${w} 최소화 표 폭 ${JSON.stringify(m)}`);
    assert.ok(Math.abs(m.pill - m.btn) <= 1, `${w} 알약 높이 ${JSON.stringify(m)}`);
    await openMap(page);
    await page.locator('.map-panel').getByRole('button', { name: '지도 최대화' }).click();
    await assertFull(page);
    assert.equal(await over(), 0, `${w} 최대화`);
    await page.keyboard.press('Escape');
    await page.locator('.map-card:not(.map-full)').waitFor();
  }
  assert.equal(await page.evaluate(() => location.hash), `#city=${cityId}`);
});

// 바운더리 없는 도시: 이름 표(리야드) → 관리자가 저장한 위치 → 표에 없는 이름은 사우디 전체
scenario('b45_no_boundary_city_centers', async (page) => {
  const token = await adminLogin(page.request);
  const riyadh = await newCity(page.request, token, '리야드 45차');
  const plain = await newCity(page.request, token, '빈도시45');
  await page.setViewportSize({ width: 1440, height: 900 });
  await openCity(page, riyadh, '배준호', '0000');
  const view = () => page.evaluate(() => {
    const c = document.querySelector('.map-canvas');
    const m = c.__lmap;
    return m && { lat: m.getCenter().lat, lon: m.getCenter().lng, zoom: m.getZoom(), place: c.dataset.place };
  });
  const near = (v, lat, lon, zoom) => v && Math.abs(v.lat - lat) < 0.01 && Math.abs(v.lon - lon) < 0.01 && v.zoom === zoom;
  await page.waitForFunction(() => document.querySelector('.map-canvas')?.dataset.place, null, { timeout: MAP_WAIT });
  let v = await view();
  assert.ok(near(v, 24.7136, 46.6753, 12) && v.place === 'table', JSON.stringify(v));
  // 관리자: 지금 화면을 이 도시 기본 위치로 → 다시 열면 그 자리(표보다 먼저)
  await page.waitForFunction(() => !document.querySelector('.map-canvas').__lmap._animatingZoom);
  await page.locator('.map-canvas').evaluate((c) => { // 사람이 움직인 것처럼(휠) — 그 뒤엔 자동 맞추기가 되돌리지 않는다
    c.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 0, ctrlKey: true })); // 60차 Amendment 1: 지도를 움직이는 휠 = Ctrl + 휠
    c.__lmap.setView([21.5, 39.2], 11, { animate: false });
  });
  await page.waitForTimeout(300);
  assert.ok(near(await view(), 21.5, 39.2, 11), JSON.stringify(await view()));
  const tools = await mapTools(page);
  await tools.getByRole('button', { name: '지금 화면을 이 도시 기본 위치로' }).click();
  await tools.getByText('이 도시 기본 위치로 저장했습니다').waitFor();
  assert.deepEqual((await apiCall(page.request, 'map_settings', {}, token)).map_centers[riyadh], { lat: 21.5, lon: 39.2, zoom: 11 });
  await page.reload();
  await page.waitForFunction(() => document.querySelector('.map-canvas')?.dataset.place === 'saved', null, { timeout: MAP_WAIT });
  assert.ok(near(await view(), 21.5, 39.2, 11), JSON.stringify(await view()));
  // 표에 없는 이름 → 사우디 전체(도시 바꾸기로)
  await sideClick(page, '빈도시45');
  await page.waitForFunction(() => document.querySelector('.map-canvas')?.dataset.place === 'ksa', null, { timeout: MAP_WAIT });
  assert.ok(near(await view(), 23.9, 45.1, 5), JSON.stringify(await view()));
  // 바운더리가 있는 도시는 예전처럼 바운더리에 맞춘다
  await page.locator('#app-side').getByRole('button', { name: '테스트시', exact: true }).click();
  await bndPaths(page);
  await page.waitForFunction(() => document.querySelector('.map-canvas')?.dataset.place === 'fit', null, { timeout: MAP_WAIT });
  // 조사자는 저장 버튼이 없다
  await apiCall(page.request, 'map_center_set', { city_id: riyadh, center: null }, token);
  await logout(page);
  await login(page, '김봉근', '1111');
  await page.locator('.page-head').waitFor();
  await page.evaluate((h) => history.replaceState(null, '', h), `#city=${riyadh}`);
  await page.reload();
  await page.locator('.page-head h1', { hasText: '리야드 45차' }).waitFor();
  await openMap(page);
  await page.waitForFunction(() => document.querySelector('.map-canvas')?.dataset.place === 'table', null, { timeout: MAP_WAIT });
  const ft = await mapTools(page);
  assert.equal(await ft.getByRole('button', { name: '지금 화면을 이 도시 기본 위치로' }).isVisible(), false);
  void plain;
});

// [일일 현황]: 켜기 전엔 요청 없음 → 켜면 오늘, ◀로 지난 날 → 그날 기준 색·범례·그날 링크 강조, 끄면 지금 지도, 켬은 사람마다 기억
scenario('b45_map_daily_past_day_colours_links_legend', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  const d1 = addDays(today, -1), d2 = addDays(today, -2), d3 = addDays(today, -3);
  // ZD_001: d3 시작 · d1 완료(완료 처리) / ZD_002: d1 시작(진행중) / 메인 칸 둘: 진행예정
  await setDates(page.request, token, cityId, 'ZD_001', 'start', d3);
  await setDates(page.request, token, cityId, 'ZD_001', 'end', d1);
  await setManualDone(page.request, token, cityId, 'ZD_001', true);
  await setDates(page.request, token, cityId, 'ZD_002', 'start', d1);
  // 센 링크: 기본 체크 등급(RK)인 링크 셋 — 둘은 d2, 하나는 d1
  const buf = (n) => { const b = readFileSync(join(FIX, n)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); };
  const pk = packLinks(buf('link.shp'), buf('link.dbf'));
  const dash = await apiCall(page.request, 'dashboard', { city_id: cityId, polygons: false }, token);
  const classes = defaultLinkClasses(new Set(pk.roadK), dash.main_road_k?.length ? dash.main_road_k : [1, 2, 3]);
  // 리뷰 I4: 계산 엔진처럼 LINK 레코드 번호로 심는다 — 지도 번호 둘 + 레코드 7 이상 링크 하나, 그리고 지도에 없는 레코드(범위 밖 999) 하나
  // (칠하면 안 됨). 51차부터 시드 링크는 LINK_K 4·5도 지도에 있어 레코드 = 지도 번호(번호가 당겨지는 경우는 mapdaily 단위 테스트가 본다).
  const inClass = [...Array(pk.n).keys()].filter((k) => classes.has(pk.roadK[k]));
  const after = inClass.find((k) => pk.rec[k] > 6);
  const pickIdx = [...inClass.filter((k) => pk.rec[k] < 5).slice(0, 2), after]; // 지도 번호
  assert.equal(pickIdx.length, 3);
  assert.ok(pk.rec[after] > 6, '레코드 7 이상 링크');
  const recOf = (k) => pk.rec[k];
  await apiCall(page.request, '__test_counted', { city_id: cityId, rows: [
    { kind: 'alley', link_idx: recOf(pickIdx[0]), first_day: d2 }, { kind: 'main', link_idx: recOf(pickIdx[1]), first_day: d2 },
    { kind: 'alley', link_idx: recOf(pickIdx[2]), first_day: d1 }, { kind: 'alley', link_idx: 999, first_day: d1 }, // 999 = 지도에 없는 레코드
  ] });
  // 범례 기대값 = 지금 바운더리(다른 시나리오가 바꾼 메인 칸 상태까지)로 같은 규칙(lib/mapdaily.js)
  const nowB = (await apiCall(page.request, 'dashboard', { city_id: cityId, polygons: false }, token)).boundaries;
  // 58차: 범례 = 그날 끝난 링크 N개 · 길이(지도 번호 = 레코드 — 시드 링크) + 바운더리 개수
  const want = (day, on) => dailyLegend(day, dailyCounts(nowB, day, today), on.length, linksLength(pk, on));
  try {
    const dailyReqs = [];
    page.on('request', (r) => r.url().endsWith('/api') && jsonBody(r).action === 'map_daily_links' && dailyReqs.push(jsonBody(r).day));
    const onlyOn = [];
    page.on('request', (r) => r.url().endsWith('/api') && jsonBody(r).action === 'map_daily_links' && onlyOn.push(jsonBody(r).only_on));
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, '배준호', '0000');
    await bndPaths(page);
    await page.waitForFunction(() => JSON.parse(document.querySelector('canvas.map-links')?.dataset.links || '{"n":0}').n > 0, null, { timeout: MAP_WAIT });
    // 고른 링크가 화면 안에 다 들게
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const i of pickIdx) {
      x0 = Math.min(x0, pk.bbox[i * 4]); y0 = Math.min(y0, pk.bbox[i * 4 + 1]); x1 = Math.max(x1, pk.bbox[i * 4 + 2]); y1 = Math.max(y1, pk.bbox[i * 4 + 3]);
    }
    await page.locator('.map-canvas').evaluate((c, b) => c.__lmap.fitBounds([[b[1], b[0]], [b[3], b[2]]], { animate: false, padding: [40, 40] }), [x0, y0, x1, y1]);
    await page.waitForTimeout(300);
    assert.deepEqual(dailyReqs, [], '켜기 전엔 받지 않는다');
    const btn = page.locator('.map-card').getByRole('button', { name: '일일 현황' });
    const legend = page.locator('.map-legend-daily');
    const stats = () => page.evaluate(() => JSON.parse(document.querySelector('canvas.map-links').dataset.links));
    const doneN = (s) => Object.entries(s).filter(([k]) => k.endsWith('|1')).reduce((a, [, v]) => a + v.n, 0);
    const paths = (st) => page.locator(`.map-canvas .leaflet-overlay-pane path.bnd-alley.bnd-${st}`).count();
    const net = (s) => Object.entries(s).filter(([k]) => k.includes('|')).reduce((a, [, v]) => a + v.n, 0); // 도로망·완료 링크 묶음
    const before = await stats();
    assert.ok(net(before) > 0 && !before.day);
    await btn.click();
    assert.equal(await btn.getAttribute('aria-pressed'), 'true');
    await page.locator('.map-daily input[type=date]').waitFor();
    assert.equal(await page.locator('.map-daily input[type=date]').inputValue(), today);
    assert.equal(await page.locator('.map-daily').getByRole('button', { name: '다음 날' }).isDisabled(), true);
    await legend.getByText(want(today, [])).waitFor();
    // 58차: 그날 끝난 링크만 — 오늘은 없음 → 도로망·완료 링크 묶음도 안 그린다(빈 지도)
    await page.waitForFunction(() => JSON.parse(document.querySelector('canvas.map-links').dataset.links).n === 0);
    // ◀ → 어제(d1): ZD_001 완료, ZD_002 진행중, 그날 끝난 링크 하나만(완료 링크 = d1까지 셋은 안 그림)
    await page.locator('.map-daily').getByRole('button', { name: '이전 날' }).click();
    await legend.getByText(want(d1, [pickIdx[2]])).waitFor();
    let s = await stats();
    assert.equal(s.day?.n, 1, JSON.stringify(s));
    assert.equal(s.n, 1, JSON.stringify(s));
    assert.equal(net(s), 0, JSON.stringify(s));
    assert.equal(doneN(s), 0, JSON.stringify(s));
    assert.ok((await paths('done')) >= 1 && (await paths('doing')) >= 1);
    const shot = (n) => process.env.B45_SHOT && page.screenshot({ path: fileURLToPath(new URL(`../../.superpowers/sdd/b45-after-${n}.png`, import.meta.url)) });
    await shot('daily-on-1440');
    // ◀ → d2: ZD_001 진행중(d3 시작), ZD_002 진행예정, 그날 링크 둘만
    await page.locator('.map-daily').getByRole('button', { name: '이전 날' }).click();
    await legend.getByText(want(d2, pickIdx.slice(0, 2))).waitFor();
    s = await stats();
    assert.equal(s.day?.n, 2, JSON.stringify(s));
    assert.equal(net(s), 0, JSON.stringify(s));
    assert.equal(await paths('done'), 0);
    // 날짜 칸으로 미래를 넣어도 오늘까지
    await page.locator('.map-daily input[type=date]').fill(addDays(today, 3));
    await page.locator('.map-daily input[type=date]').dispatchEvent('change');
    await legend.getByText(`${mmdd(today)} 그날 끝난 링크`, { exact: false }).waitFor();
    assert.deepEqual(dailyReqs.sort(), [d1, d2, today].sort(), '날짜마다 한 번');
    assert.ok(onlyOn.every((x) => x === true), '58차: 그날 링크만 받는다');
    // 끄기 → 지금 지도(완료 바운더리 안 링크 = 완료 색, 강조 없음), 범례 줄 없음
    await btn.click();
    assert.equal(await btn.getAttribute('aria-pressed'), 'false');
    assert.equal(await legend.textContent(), '');
    await page.waitForFunction(() => !JSON.parse(document.querySelector('canvas.map-links').dataset.links).day);
    assert.ok((await paths('done')) >= 1);
    assert.deepEqual(await stats(), before, '58차: 끄면 도로망·완료 링크 그대로 돌아온다');
    // 켬은 사람마다 기억(날짜는 늘 오늘부터)
    await btn.click();
    await page.locator('.map-daily').getByRole('button', { name: '이전 날' }).click();
    await legend.getByText(`${mmdd(d1)} 그날 끝난 링크`, { exact: false }).waitFor();
    await page.reload();
    await bndPaths(page);
    await page.locator('.map-card').getByRole('button', { name: '일일 현황', pressed: true }).waitFor();
    assert.equal(await page.locator('.map-daily input[type=date]').inputValue(), today);
    // 최대화에서도
    await page.locator('.map-card').getByRole('button', { name: '지도 최대화' }).click();
    await assertFull(page);
    assert.equal(await page.locator('.map-daily').isVisible(), true);
    await legend.getByText(`${mmdd(today)} 그날 끝난 링크`, { exact: false }).waitFor();
    await page.locator('.map-daily').getByRole('button', { name: '이전 날' }).click();
    await legend.getByText(`${mmdd(d1)} 그날 끝난 링크`, { exact: false }).waitFor();
    await page.waitForFunction(() => JSON.parse(document.querySelector('canvas.map-links').dataset.links).n === 1); // 최대화에서도 그날 링크만
    if (process.env.B45_SHOT) await page.screenshot({ path: fileURLToPath(new URL('../../.superpowers/sdd/b45-after-daily-max-1440.png', import.meta.url)) });
    await page.keyboard.press('Escape');
  } finally {
    await apiCall(page.request, '__test_counted', { city_id: cityId, rows: [] });
    await resetBoundaries(page.request, token, cityId);
    await setDates(page.request, token, cityId, 'ZD_001', 'start', null);
    await setDates(page.request, token, cityId, 'ZD_002', 'start', null);
  }
});

// 재리뷰 N1: 받는 중에 [일일 현황]을 껐다 켜면 새로 받아 그린다 · 받기가 실패하면 범례 '링크를 못 받았습니다 — [다시 시도]'로 다시 받는다
scenario('b45_map_daily_inflight_toggle_and_retry', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  const buf = (n) => { const b = readFileSync(join(FIX, n)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); };
  const pk = packLinks(buf('link.shp'), buf('link.dbf'));
  await apiCall(page.request, '__test_counted', { city_id: cityId, rows: [{ kind: 'alley', link_idx: pk.rec[0], first_day: today }] });
  try {
    let mode = 'hold'; // hold = 첫 요청을 붙잡아 둠 · fail = 500 · pass = 그대로
    let sent = 0;
    const held = [];
    await page.route(`${BASE}api`, async (route) => {
      if (jsonBody(route.request()).action !== 'map_daily_links') return route.continue();
      sent++;
      if (mode === 'hold') return void held.push(route); // 응답 안 함(끊기면 브라우저가 버린다)
      if (mode === 'fail') return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"internal"}' });
      return route.continue();
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, '배준호', '0000');
    await bndPaths(page);
    await page.waitForFunction(() => JSON.parse(document.querySelector('canvas.map-links')?.dataset.links || '{"n":0}').n > 0, null, { timeout: MAP_WAIT });
    const btn = page.locator('.map-card').getByRole('button', { name: '일일 현황' });
    const legend = page.locator('.map-legend-daily');
    await btn.click(); // 첫 요청 — 붙잡힘
    await page.waitForFunction(() => document.querySelector('.map-legend-daily')?.textContent.includes('그날 끝난 링크 …개')); // 58차: 받는 중
    assert.equal(sent, 1);
    await btn.click(); // 끔(요청 끊김)
    mode = 'pass';
    await btn.click(); // 다시 켬 → 새로 받는다
    await legend.getByText('그날 끝난 링크 1개', { exact: false }).waitFor();
    assert.equal(sent, 2);
    await page.waitForFunction(() => JSON.parse(document.querySelector('canvas.map-links').dataset.links).day?.n === 1);
    // 실패 → 안내 줄 + [다시 시도] → 받아서 그린다
    mode = 'fail';
    await page.locator('.map-daily').getByRole('button', { name: '이전 날' }).click();
    const fail = page.locator('.map-daily-fail');
    await fail.getByText('링크를 못 받았습니다', { exact: false }).waitFor();
    assert.equal(sent, 3);
    mode = 'pass';
    await fail.getByRole('button', { name: '다시 시도' }).click();
    await fail.waitFor({ state: 'hidden' });
    await legend.getByText('그날 끝난 링크 0개', { exact: false }).waitFor();
    assert.equal(sent, 4);
    for (const r of held) await r.abort().catch(() => {});
  } finally {
    await apiCall(page.request, '__test_counted', { city_id: cityId, rows: [] });
  }
});

// 49차 B: 기본 = 바운더리가 링크 위(링크 pane 350 < 폴리곤 overlayPane 400) → 관리자 [링크] → 450, 새로고침·최대화에도.
// 조사자는 관리자 값을 보고, 자기가 바꾼 건 이 브라우저에만(새로고침해도 남고, 서버 값은 그대로).
async function b49Order(page) {
  return page.waitForFunction(() => {
    const z = (s) => document.querySelector(s) && getComputedStyle(document.querySelector(s)).zIndex;
    return z('.leaflet-ksaLinks-pane') && { links: z('.leaflet-ksaLinks-pane'), bnd: z('.leaflet-overlay-pane'), label: z('.leaflet-marker-pane') };
  }, null, { timeout: MAP_WAIT }).then((h) => h.jsonValue());
}
scenario('b49_map_order_boundary_above_links_setting', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  const pressed = async (name) => (await mapTools(page)).locator('.map-order').getByRole('button', { name: `${name} 위에`, exact: true }).getAttribute('aria-pressed');
  try {
    await login(page, '배준호', '0000');
    await bndPaths(page);
    assert.deepEqual(await b49Order(page), { links: '350', bnd: '400', label: '600' }); // 기본: 바운더리 위, 이름은 둘 위
    assert.equal(await pressed('바운더리'), 'true');
    const tools = await mapTools(page);
    await tools.locator('.map-order-row').getByText('이 도시 모두에게 저장').waitFor();
    // 바운더리 채움이 링크를 덮어도 바운더리 클릭은 그대로(링크 캔버스는 마우스를 안 받는다)
    assert.equal(await page.locator('.leaflet-ksaLinks-pane').evaluate((p) => getComputedStyle(p).pointerEvents), 'none');
    await tools.getByRole('button', { name: '링크 위에', exact: true }).click();
    await tools.locator('.map-order-msg').getByText('저장했습니다').waitFor();
    assert.equal((await b49Order(page)).links, '450');
    assert.deepEqual((await apiCall(page.request, 'map_settings', {}, token)).map_order, { [cityId]: 'link' });
    await page.reload();
    await bndPaths(page);
    assert.equal((await b49Order(page)).links, '450'); // 저장됨
    assert.equal(await pressed('링크'), 'true');
    await page.locator('.map-card').getByRole('button', { name: '지도 최대화' }).click();
    assert.equal((await b49Order(page)).links, '450'); // 최대화해도 같은 엔진·같은 순서
    await logout(page).catch(() => {});

    await page.goto(BASE);
    await page.evaluate(() => localStorage.clear());
    await login(page, '김봉근', '1111');
    await openMap(page);
    await bndPaths(page);
    assert.equal((await b49Order(page)).links, '450'); // 관리자가 저장한 값
    const t2 = await mapTools(page);
    await t2.locator('.map-order-row').getByText('이 브라우저에서만').waitFor();
    await t2.getByRole('button', { name: '바운더리 위에', exact: true }).click();
    assert.equal((await b49Order(page)).links, '350');
    await page.reload(); // 36차: 펼친 지도는 새로고침해도 펼친 채
    await bndPaths(page);
    assert.equal((await b49Order(page)).links, '350'); // 이 브라우저에 남음
    assert.deepEqual((await apiCall(page.request, 'map_settings', {}, token)).map_order, { [cityId]: 'link' }); // 서버는 그대로
  } finally {
    await apiCall(page.request, 'map_order_set', { city_id: cityId, top: 'boundary' }, token);
  }
});

// 58차: [링크]가 꺼진 채 [일일 현황]을 켜면 그날 링크만 보이게 [링크]를 켜고, 끄면 켜기 전(꺼짐)으로 되돌린다.
scenario('b58_map_daily_restores_link_layer', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  const buf = (n) => { const b = readFileSync(join(FIX, n)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); };
  const pk = packLinks(buf('link.shp'), buf('link.dbf'));
  await apiCall(page.request, '__test_counted', { city_id: cityId, rows: [{ kind: 'alley', link_idx: pk.rec[0], first_day: today }] });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, '배준호', '0000');
    await bndPaths(page);
    const stats = () => page.evaluate(() => JSON.parse(document.querySelector('canvas.map-links')?.dataset.links || '{"n":0}'));
    await page.waitForFunction(() => JSON.parse(document.querySelector('canvas.map-links')?.dataset.links || '{"n":0}').n > 0, null, { timeout: MAP_WAIT });
    const layer = (await mapTools(page)).getByRole('button', { name: '링크', exact: true });
    await layer.click(); // 링크 끔
    assert.equal(await layer.getAttribute('aria-pressed'), 'false');
    await page.waitForFunction(() => JSON.parse(document.querySelector('canvas.map-links').dataset.links).n === 0);
    const btn = page.locator('.map-card').getByRole('button', { name: '일일 현황' });
    await btn.click();
    await page.waitForFunction(() => { const s = JSON.parse(document.querySelector('canvas.map-links').dataset.links); return s.day?.n === 1 && s.n === 1; });
    assert.equal(await layer.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('.map-legend-link-done').isVisible(), false); // 완료 링크 범례는 숨김
    await btn.click();
    assert.equal(await layer.getAttribute('aria-pressed'), 'false'); // 켜기 전 그대로
    await page.waitForFunction(() => JSON.parse(document.querySelector('canvas.map-links').dataset.links).n === 0);
    assert.equal((await stats()).day, undefined);
  } finally {
    await apiCall(page.request, '__test_counted', { city_id: cityId, rows: [] });
  }
});

// 58차 바운더리 선 색: 기본 '상태 색'(58차 전 그대로) · 흰 테두리 없음 → 관리자 빨강(모든 상태 한 색) → [기본으로] = 상태 색 →
// 상태 색 + 굵기 4 → 직접 고른 색 → 저장(새로고침에도, [일일 현황]에도 같은 선) → 조사자는 관리자 값, 직접 고른 색은 이 브라우저만,
// [기본으로] → 관리자 값 → 관리자 값이 지워지면 상태 색.
const bndStrokes = (page) => page.locator('.map-canvas .leaflet-overlay-pane path.leaflet-interactive')
  .evaluateAll((ps) => ps.map((p) => [p.getAttribute('stroke'), Number(p.getAttribute('stroke-width'))]));
const waitBndStroke = (page, color) => page.waitForFunction((c) => {
  const ps = [...document.querySelectorAll('.map-canvas .leaflet-overlay-pane path.leaflet-interactive')];
  return ps.length > 0 && ps.every((p) => p.getAttribute('stroke').toLowerCase() === c);
}, color.toLowerCase(), { timeout: MAP_WAIT });
// 상태 색 = 링마다 선 = 채움(상태 색), 굵기 w(없으면 안 봄)
const waitStatusStroke = (page, w = null) => page.waitForFunction((w) => {
  const ps = [...document.querySelectorAll('.map-canvas .leaflet-overlay-pane path.leaflet-interactive')];
  return ps.length > 0 && ps.every((p) => p.getAttribute('stroke') === p.getAttribute('fill') && (w == null || p.getAttribute('stroke-width') === String(w)));
}, w, { timeout: MAP_WAIT });
scenario('b58_map_boundary_stroke_admin_surveyor', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, '배준호', '0000');
    await bndPaths(page);
    await waitStatusStroke(page); // 기본 = 상태 색(58차 전과 같은 색 — 지도 설정 기본값)
    assert.deepEqual(await strokeOf(page, 'bnd-alley.bnd-planned'), [DEFAULT_MAP_STYLE.alley.planned.color.toLowerCase(), DEFAULT_MAP_STYLE.alley.planned.width]);
    assert.deepEqual(await strokeOf(page, 'bnd-main.bnd-planned'), [DEFAULT_MAP_STYLE.main.planned.color.toLowerCase(), DEFAULT_MAP_STYLE.main.planned.width]);
    const rings = (await apiCall(page.request, 'dashboard', { city_id: cityId }, token)).boundaries.reduce((a, b) => a + (b.polygon?.filter((r) => r?.length).length ?? 0), 0);
    const all = await bndStrokes(page);
    assert.equal(all.length, rings, '바운더리 링마다 path 하나(흰 테두리 짝 없음)');
    assert.equal(all.filter(([c]) => c.toLowerCase() === '#ffffff').length, 0);
    const widths0 = all.map(([, w]) => w);
    const row = await strokeRow(page); // 60차 Amendment 3: [지도 설정] 안
    await row.getByText('이 도시 모두에게 저장').waitFor();
    const swPressed = (name) => row.getByRole('button', { name: `선 색 ${name}`, exact: true }).getAttribute('aria-pressed');
    assert.equal(await swPressed('상태 색'), 'true');
    assert.equal(await swPressed('남색'), 'false');
    const saved = () => page.waitForFunction(() => document.querySelector('.map-stroke-msg')?.textContent === '저장했습니다');
    await row.getByRole('button', { name: '선 색 빨강', exact: true }).click(); // 고르면 모든 상태 한 색
    await waitBndStroke(page, '#E03131');
    await saved();
    assert.deepEqual((await bndStrokes(page)).map(([, w]) => w), widths0); // 굵기 기본 = 지도 설정 그대로
    assert.notEqual(await mapPaths(page).first().getAttribute('fill'), '#E03131'); // 채움은 상태 색 그대로
    await row.getByRole('button', { name: '바운더리 선 기본으로' }).click(); // [기본으로] = 상태 색
    await waitStatusStroke(page);
    await saved();
    assert.equal(await swPressed('상태 색'), 'true');
    assert.deepEqual((await apiCall(page.request, 'map_settings', {}, token)).map_stroke, {});
    await row.getByLabel('바운더리 선 굵기').selectOption('4'); // 굵기는 상태 색에도
    await waitStatusStroke(page, 4);
    await saved();
    assert.deepEqual((await apiCall(page.request, 'map_settings', {}, token)).map_stroke, { [cityId]: { done: 'status', doing: 'status', planned: 'status', main: 'status', width: 4 } }); // 59차 새 모양
    // 직접 고르기(색 칸)
    await row.getByLabel('선 색 직접 고르기', { exact: true }).fill('#123456');
    await waitBndStroke(page, '#123456');
    await page.waitForFunction(() => document.querySelector('.map-stroke-msg')?.textContent === '저장했습니다');
    await page.reload();
    await bndPaths(page);
    await waitBndStroke(page, '#123456'); // 저장 = 새로고침에도
    // 고르면 굵게(4 + 1.5) — 흰 테두리 없이 같은 선 색
    await page.locator('.list tbody tr', { hasText: 'ZD_001' }).first().click();
    await page.waitForFunction(() => [...document.querySelectorAll('.map-canvas .leaflet-overlay-pane path.leaflet-interactive')].some((p) => p.getAttribute('stroke-width') === '5.5'));
    await waitBndStroke(page, '#123456');
    // [일일 현황]도 같은 선
    await page.locator('.map-card').getByRole('button', { name: '일일 현황' }).click();
    await page.locator('.map-daily input[type=date]').waitFor();
    await waitBndStroke(page, '#123456');
    await page.locator('.map-card').getByRole('button', { name: '일일 현황' }).click();
    if (process.env.B58_SHOT) await page.screenshot({ path: fileURLToPath(new URL('../../.superpowers/sdd/b58-stroke-admin-1440.png', import.meta.url)) });
    await logout(page).catch(() => {});

    await page.goto(BASE);
    await page.evaluate(() => localStorage.clear());
    await login(page, '김봉근', '1111');
    await openMap(page);
    await bndPaths(page);
    await waitBndStroke(page, '#123456'); // 관리자가 저장한 값
    const r2 = await strokeRow(page); // 60차 Amendment 3: 조사자 = [바운더리 선 설정]
    await r2.getByText('이 브라우저에서만').waitFor();
    await r2.getByRole('button', { name: '선 색 노랑', exact: true }).click();
    await waitBndStroke(page, '#FFD43B');
    await page.reload();
    await bndPaths(page);
    await waitBndStroke(page, '#FFD43B'); // 이 브라우저에 남음
    assert.deepEqual((await apiCall(page.request, 'map_settings', {}, token)).map_stroke[cityId].doing, '#123456'); // 서버는 그대로
    await (await strokeRow(page)).getByRole('button', { name: '바운더리 선 기본으로' }).click();
    await waitBndStroke(page, '#123456'); // 관리자 값으로
    await apiCall(page.request, 'map_stroke_set', { city_id: cityId, stroke: null }, token); // 관리자가 지움
    await page.reload();
    await bndPaths(page);
    await waitStatusStroke(page); // 상태 색(58차 전)
    assert.deepEqual(await strokeOf(page, 'bnd-alley.bnd-planned'), [DEFAULT_MAP_STYLE.alley.planned.color.toLowerCase(), DEFAULT_MAP_STYLE.alley.planned.width]);
  } finally {
    await apiCall(page.request, 'map_stroke_set', { city_id: cityId, stroke: null }, token);
  }
  assert.deepEqual((await apiCall(page.request, 'map_settings', {}, token)).map_stroke, {});
});

// 59차 바운더리 선 색 상태마다: 진행중 = 빨강 · 완료 = 상태 색 → 진행중 바운더리 선만 빨강(완료는 그 상태 색 = 채움, 메인 칸도 그대로)
// → 저장(관리자 = 이 도시, 새로고침에도) → [모두 같은 색] 검정 → [기본으로] = 상태 색(서버 값 지움).
scenario('b59_map_boundary_stroke_per_status', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId); // ZD_001 = 진행중, ZD_002 = 진행예정
  await setDates(page.request, token, cityId, 'ZD_002', 'end', today);
  await setManualDone(page.request, token, cityId, 'ZD_002', true); // ZD_002 = 완료
  const fillOf = (cls) => page.locator(`.map-canvas path.${cls}`).first().getAttribute('fill');
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await login(page, '배준호', '0000');
    await bndPaths(page);
    await page.locator('.map-canvas path.bnd-alley.bnd-done').first().waitFor();
    await page.locator('.map-canvas path.bnd-alley.bnd-doing').first().waitFor();
    const row = await strokeRow(page); // 60차 Amendment 3: [지도 설정] 안
    await row.getByText('이 도시 모두에게 저장').waitFor();
    const btn = (name) => row.getByRole('button', { name, exact: true });
    const saved = async () => {
      await page.waitForFunction(() => document.querySelector('.map-stroke-msg')?.textContent === '저장했습니다');
      await page.evaluate(() => { document.querySelector('.map-stroke-msg').textContent = ''; });
    };
    await btn('진행중 선 색 빨강').click();
    await waitStroke(page, 'bnd-alley.bnd-doing', '#e03131');
    await saved();
    await btn('완료 선 색 상태 색').click(); // 이미 상태 색 — 다시 눌러도 그대로
    await saved();
    const doneC = DEFAULT_MAP_STYLE.alley.done.color.toLowerCase();
    assert.deepEqual(await strokeOf(page, 'bnd-alley.bnd-doing'), ['#e03131', DEFAULT_MAP_STYLE.alley.doing.width]);
    assert.deepEqual(await strokeOf(page, 'bnd-alley.bnd-done'), [doneC, DEFAULT_MAP_STYLE.alley.done.width]);
    assert.equal((await fillOf('bnd-alley.bnd-doing')).toLowerCase(), DEFAULT_MAP_STYLE.alley.doing.color.toLowerCase()); // 채움은 상태 색 그대로
    assert.equal((await fillOf('bnd-alley.bnd-done')).toLowerCase(), doneC);
    for (const st of ['planned', 'doing', 'done']) { // 메인 칸 = 자기 줄(상태 색) — 진행중 빨강과 무관
      const n = await page.locator(`.map-canvas path.bnd-main.bnd-${st}`).count();
      if (n) assert.equal((await strokeOf(page, `bnd-main.bnd-${st}`))[0], DEFAULT_MAP_STYLE.main[st].color.toLowerCase(), st);
    }
    assert.equal(await btn('진행중 선 색 빨강').getAttribute('aria-pressed'), 'true');
    assert.equal(await btn('완료 선 색 상태 색').getAttribute('aria-pressed'), 'true');
    assert.equal(await btn('선 색 상태 색').getAttribute('aria-pressed'), 'false'); // 모두: 칸이 서로 다르면 아무것도
    assert.equal(await btn('선 색 빨강').getAttribute('aria-pressed'), 'false');
    const want = { done: 'status', doing: '#E03131', planned: 'status', main: 'status', width: null };
    assert.deepEqual((await apiCall(page.request, 'map_settings', {}, token)).map_stroke, { [cityId]: want });
    // 저장 = 새로고침에도
    await page.reload();
    await bndPaths(page);
    await waitStroke(page, 'bnd-alley.bnd-doing', '#e03131');
    assert.equal((await strokeOf(page, 'bnd-alley.bnd-done'))[0], doneC);
    // 고르면 굵게 — 선 색은 그 칸 그대로
    await page.locator('.list tbody tr', { hasText: 'ZD_001' }).first().click();
    await page.waitForFunction(() => Number(document.querySelector('.map-canvas path.bnd-alley.bnd-doing')?.getAttribute('stroke-width')) >= 4);
    assert.equal((await strokeOf(page, 'bnd-alley.bnd-doing'))[0], '#e03131');
    // [모두 같은 색] 검정 → 모든 칸
    const r2 = await strokeRow(page);
    await r2.getByRole('button', { name: '선 색 검정', exact: true }).click();
    await waitBndStroke(page, '#000000');
    await page.waitForFunction(() => document.querySelector('.map-stroke-msg')?.textContent === '저장했습니다');
    assert.deepEqual((await apiCall(page.request, 'map_settings', {}, token)).map_stroke[cityId], { done: '#000000', doing: '#000000', planned: '#000000', main: '#000000', width: null });
    // [기본으로] = 상태 색, 서버 값 지움
    await r2.getByRole('button', { name: '바운더리 선 기본으로' }).click();
    await waitStatusStroke(page);
    await page.waitForFunction(() => document.querySelector('.map-stroke-msg')?.textContent === '저장했습니다');
    assert.deepEqual((await apiCall(page.request, 'map_settings', {}, token)).map_stroke, {});
    if (process.env.B59_SHOT) await page.screenshot({ path: fileURLToPath(new URL('../../.superpowers/sdd/b59-stroke-1440.png', import.meta.url)) });
  } finally {
    await apiCall(page.request, 'map_stroke_set', { city_id: cityId, stroke: null }, token);
    await resetBoundaries(page.request, token, cityId);
  }
});

// 49차 D: KPI 카드 아래 메인도로 / RK4 / 골목길 — 계산 전(rk4_total_m null)이면 RK4 '계산 전' + 안내, [전체]도.
scenario('b49_kpi_split_cards', async (page) => {
  const token = await adminLogin(page.request);
  const dash = await apiCall(page.request, 'dashboard', { polygons: false }, token);
  await login(page, '배준호', '0000');
  { // 61차: 총·완료 카드 둘 → 고리 블록 줄 하나(완료 / 총)
    const split = kpiSplitBox(page);
    await split.waitFor();
    const parts = await split.locator('.kpi-part:not(.kpi-basis) .k').allInnerTexts();
    assert.deepEqual(parts, ['메인도로', 'RK4', '골목길(RK4 포함)']); // dev 시드 도시는 도로망(network_md5) 없음 → RK4 '—', 골목길에 포함
    assert.equal(await split.locator('.kpi-part:not(.kpi-basis)').nth(1).locator('b').innerText(), '—');
    assert.equal(await split.locator('.kpi-part:not(.kpi-basis)').nth(1).getAttribute('title'), '도로망이 없어 RK4를 나눌 수 없습니다');
    if (dash.total_m != null || dash.total_src === '시트') { // 조정자 재판정: 도시 총 연장이어도 바운더리 합으로 나누고 그렇다고 적는다
      const basis = split.locator('.kpi-basis');
      assert.equal(await basis.innerText(), '바운더리 합 기준');
      assert.equal(await basis.getAttribute('title'), '큰 숫자는 도시 총 연장(시트) 기준이라 세 값의 합과 다를 수 있습니다');
    }
  }
  assert.equal(dash.rk4_ready, false);
  await sideClick(page, '전체');
  await kpiSplitBox(page, '.ov-kpi').waitFor();
});

// 51차(보정 4 최종 규칙): [골목길 연장 다시 계산] — txt 바운더리는 txt 그대로(ZD_001.txt 0·1·0·3: 중복 0은 한 번, RK3·RK2도 → 193 m),
// txt 없는 바운더리는 ROAD_K 4~9·길이 2/3·바운더리끼리 중복 없이(LINK_K 안 봄): 심은 ZB_LK(폴리곤 A, 예전 값 480 m) → 링크 1·4·5·6 = 481 m
// (5·6 = LINK_K 4·5인 RK4 → RK4 124 m), ZD_002(Drive에 txt 없음 — 시드 txt 값 9,501 m) → 링크 7 = 1,500 m로 준다.
// 시드만 있으면 골목길 합계 10.17 km → 2.17 km. 모달은 전·후·RK4·[진단], 저장 뒤 KPI 총 연장은 '골목길'('(RK4 포함)' 없음).
scenario('b51_recalc_fills_rk4_split', async (page) => {
  const token = await adminLogin(page.request);
  const city = (await apiCall(page.request, 'dashboard', {}, token)).cities.find((c) => c.name === '테스트시');
  const snap = (await apiCall(page.request, 'dashboard', { city_id: city.id }, token)).boundaries;
  await restoreAlley(page.request, city.id, token, snap); // RK4 null에서 시작
  const ringA = [[39.0, 21.0], [39.0, 21.1], [39.1, 21.1], [39.1, 21.0], [39.0, 21.0]];
  await apiCall(page.request, 'boundaries_upsert', { city_id: city.id, rows: [{ bid: 'ZB_LK', polygon: [ringA], link_count: 3, length_m: 480 }] }, token);
  const dash = async () => (await apiCall(page.request, 'dashboard', { city_id: city.id, polygons: false }, token)).boundaries;
  const before = await dash();
  const sumKm = (rows) => Number(km(rows.filter((b) => b.kind !== 'main').reduce((t, b) => t + b.length_m, 0)).replace(/,/g, ''));
  // 앞 시나리오가 남긴 골목 바운더리가 있으면(전체 실행) 그쪽이 bid 순으로 링크를 먼저 가져갈 수 있다 — 숫자 확인은 시드 도시만일 때
  const alone = before.filter((b) => b.kind !== 'main').every((b) => ['ZD_001', 'ZD_002', 'ZB_LK'].includes(b.bid));
  try {
    const dlg = await openCitySettings(page, city.id);
    await dlg.getByRole('button', { name: '골목길 연장 다시 계산' }).click();
    const m = page.getByRole('dialog', { name: '골목길 연장 다시 계산' });
    const summary = m.locator('#alley-recalc-summary');
    await summary.waitFor({ timeout: 20_000 });
    const [from, to] = [...(await summary.innerText()).matchAll(/([0-9.,]+) km/g)].map((x) => Number(x[1].replace(/,/g, '')));
    assert.equal(from, sumKm(before));
    if (alone) assert.ok(to < from, `${from} → ${to}`); // 9,501 m 시드 값이 줄어든다
    console.log(`  b51 골목길 합계 ${from} km → ${to} km`);
    await m.locator('#alley-recalc-split', { hasText: /^골목길\(RK4 제외\) .+ km → .+ km · RK4 .+ km → .+ km/ }).waitFor();
    // 진단은 접혀 있다가 열면 보인다(읽기만)
    assert.equal(await m.locator('#alley-recalc-diag-a').isVisible(), false);
    await m.locator('#alley-recalc-diag summary').click();
    await m.locator('#alley-recalc-diag-a', { hasText: /^txt 두 곳 이상에 든 링크 0개 · 0\.00 km — 합계에 더 들어간 길이 0\.00 km\(그대로 둠\)$/ }).waitFor();
    // 시드 도시만이면 Drive txt = ZD_001 하나(0 RK3 123 · 1 RK7 57 · 3 RK2 13), 아니면(전체 실행에서 다른 시나리오가 txt를 올림) 모양만
    const diagB = alone ? /^txt 안 RK1~3 링크 2개 · 0\.14 km — 등급별: RK2 1개 0\.01 · RK3 1개 0\.12 · RK7 1개 0\.06$/ : /^txt 안 RK1~3 링크 [0-9]+개 · [0-9.,]+ km — 등급별: /;
    const diagC = alone ? /^txt 바운더리 txt 합 0\.19 km · 같은 바운더리를 도형\(RK4~9, 중복 없이\)으로 재면 [0-9.,]+ km$/ : /^txt 바운더리 txt 합 [0-9.,]+ km · 같은 바운더리를 도형\(RK4~9, 중복 없이\)으로 재면 [0-9.,]+ km$/;
    await m.locator('#alley-recalc-diag-b', { hasText: diagB }).waitFor();
    await m.locator('#alley-recalc-diag-c', { hasText: diagC }).waitFor();
    await m.locator('#alley-recalc-diag-d', { hasText: /^등급별 골목길\(다시 계산 뒤\): .*RK4 [0-9.,]+.* · 링크별 자료 없음 [0-9.,]+ km$/ }).waitFor();
    await m.locator('#alley-recalc-diag-e', { hasText: /^출처별 바운더리: SHP 속성 [0-9]+개 [0-9.,]+ km · txt [1-9][0-9]*개 [0-9.,]+ km · 링크 매칭 [1-9][0-9]*개 .+ · SUM_LEN [0-9]+개 .+ · 연장 없음 [0-9]+개/ }).waitFor();
    await m.getByRole('button', { name: /^저장 [(][1-9][0-9]*개[)]$/ }).click();
    const done = page.getByRole('dialog', { name: '저장했습니다' });
    await done.getByText(/^골목길\(RK4 제외\) .+ km · RK4 .+ km$/).waitFor({ timeout: 20_000 });
    await done.getByRole('button', { name: '확인' }).click();
    const after = await dash();
    const by = (bid) => after.find((b) => b.bid === bid);
    const pick = (b) => [b.length_m, b.link_count, b.rk4_length_m];
    if (alone) assert.deepEqual(pick(by('ZB_LK')), [481, 4, 45 + 79]); // LINK_K 4·5 링크도 셈, 그 RK4가 RK4 몫
    assert.deepEqual(pick(by('ZD_001')), [193, 3, 0]); // txt 그대로, 중복 오프셋 0은 한 번
    if (alone) assert.deepEqual(pick(by('ZD_002')), [1500, 1, 0]); // txt 없음 → 도형 4~9(RK3 8001 m 빠짐)
    const missing = after.filter((b) => b.kind !== 'main' && b.rk4_length_m == null && b.rk4_total_m == null).length;
    await page.keyboard.press('Escape'); // [도시 설정] 닫기
    await page.reload();
    const split = kpiSplitBox(page);
    await split.waitFor();
    const parts = split.locator('.kpi-part:not(.kpi-basis)');
    const names = (await parts.allInnerTexts()).map((t) => t.split(/\s/)[0]);
    if (missing === 0) { // 이 시나리오만 돌리면(시드 도시 골목 = ZD_001·ZD_002·ZB_LK) 여기
      assert.deepEqual(names, ['메인도로', 'RK4', '골목길']);
      if (alone) assert.equal(await parts.nth(1).locator('b.kt').innerText(), '0.12'); // 61차: 줄에 완료(kd)·총(kt) 둘
      assert.equal(await parts.nth(1).getAttribute('title'), null);
    } else { // 앞 시나리오가 SUM_LEN 바운더리를 남겼으면 부분 합 + 안내
      assert.deepEqual(names, ['메인도로', 'RK4', '골목길(RK4']);
      assert.equal(await parts.nth(1).getAttribute('title'), `${missing}개 바운더리는 RK4를 아직 못 나눴습니다 — [골목길 연장 다시 계산](SUM_LEN 출처는 체크해야 함) 또는 다음 계산 뒤`);
    }
  } finally {
    await apiCall(page.request, 'boundary_delete', { city_id: city.id, bids: ['ZB_LK'] }, token);
    await restoreAlley(page.request, city.id, token, snap);
  }
});

// ---- 실행 ----
// ---- 53차: 새 업로더 안내 ----
// 관리자가 v22 exe(+ version=22 .sha256)를 올림 → 조사자가 들어오면 떠 있는 exe(가짜 ping, v21)가 낮아 안내 대화상자 →
// [내려받기] = 설치 안내와 같은 길(installer_get, 같은 바이트). 같은 날·같은 판은 다시 안 뜨고, 업로더 창의 [내려받기]가 연 주소
// (?uploader=update)면 다시 뜨고 주소에서 빠진다. exe가 같은 판이거나 꺼져 있으면 안 뜬다. 끝나면 판 없는 exe로 되돌린다(뒤 시나리오).
scenario('b53_uploader_update_popup_download', async (page) => {
  let ping = { app: 'ksa-uploader', version: 21 };
  await page.context().route('http://127.0.0.1:47615/**', (route) => {
    const req = route.request();
    if (ping && req.url().endsWith('/api/ping')) {
      return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': req.headers().origin ?? '*' }, body: JSON.stringify(ping) });
    }
    return route.abort('connectionrefused');
  });
  // 로컬 네트워크 접근 = 허용(아직 안 물은 브라우저에선 들어올 때 ping하지 않는다)
  await page.addInitScript(() => {
    const q = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = (d) => (d?.name === 'local-network-access' ? Promise.resolve({ state: 'granted' }) : q(d));
  });
  const infoAsked = () => page.waitForRequest((r) => r.url().endsWith('/api') && jsonBody(r).action === 'installer_info');
  const TITLE = '새 업로더(v22)가 있습니다 — 내려받아 설치해 주세요';
  const dlg = page.getByRole('dialog', { name: TITLE });
  const dir = mkdtempSync(join(tmpdir(), 'ksa-exe53-'));
  const exeBytes = randomBytes(300_000);
  const exePath = join(dir, 'KSA_Uploader_v22.exe'); // 55차: 이름에 판 번호
  const shaPath = join(dir, 'KSA_Uploader_v22.exe.sha256');
  const legacyPath = join(dir, 'KSA_Uploader.exe'); // 끝에 되돌릴 판 없는 옛 이름
  writeFileSync(exePath, exeBytes);
  writeFileSync(legacyPath, exeBytes);
  writeFileSync(shaPath, `${createHash('sha256').update(exeBytes).digest('hex')}\r\npython=3 pyinstaller=6\r\nversion=22\r\n`);
  const adminUpload = async (files) => {
    if (!page.url().startsWith(BASE)) await page.goto(BASE);
    await page.evaluate(() => localStorage.clear());
    await loginAdmin(page);
    await sideClick(page, '설정');
    const box = page.locator('dialog.dlg').first();
    await box.getByText(/^업로더: /).waitFor();
    await box.locator('#settings-installer').setInputFiles(files);
    await box.getByText(files.length > 1 ? / · v22$/ : /sha256 [0-9a-f]{8}$/).waitFor({ timeout: 20_000 });
    await box.getByRole('button', { name: '닫기' }).first().click();
  };
  try {
    await adminUpload([exePath, shaPath]);
    await page.evaluate(() => localStorage.clear());
    await login(page, '김봉근', '1111');
    await dlg.getByText('v20 이후 업로더는 다시 시작하면 스스로 새 판으로 바뀝니다.').waitFor();
    await dlg.getByText('내려받은 KSA_Uploader_v22.exe로 지금 업로더를 바꿔 주세요.').waitFor(); // 55차: 받을 이름
    assert.deepEqual(await dlg.locator('.dlg-actions button').allTextContents(), ['내려받기', '나중에']);
    const [dl] = await Promise.all([page.waitForEvent('download'), dlg.getByRole('button', { name: '내려받기' }).click()]);
    assert.equal(dl.suggestedFilename(), 'KSA_Uploader_v22.exe');
    assert.ok(readFileSync(await dl.path()).equals(exeBytes));
    await dlg.waitFor({ state: 'detached' });
    // 같은 날·같은 판: 다시 열어도 안 뜬다
    let asked = infoAsked();
    await page.reload();
    await asked;
    await page.waitForTimeout(300);
    assert.equal(await dlg.count(), 0);
    // 업로더 창의 [내려받기]가 연 주소면 다시 뜨고, 주소에서 표시가 빠진다. [나중에] = 닫기
    await page.goto(`${BASE}?uploader=update`);
    await dlg.waitFor();
    assert.equal(new URL(page.url()).search, '');
    await dlg.getByRole('button', { name: '나중에' }).click();
    await dlg.waitFor({ state: 'detached' });
    // 판을 안 알려 주는 exe(v22 이전)도 낮은 것 — 기록을 지우면 다시 뜬다
    ping = { app: 'ksa-uploader' };
    await page.evaluate(() => localStorage.removeItem('ksa_update_offer'));
    await page.reload();
    await dlg.waitFor();
    await dlg.getByRole('button', { name: '나중에' }).click();
    // 같은 판 exe → 안 뜬다
    ping = { app: 'ksa-uploader', version: 22 };
    await page.evaluate(() => localStorage.removeItem('ksa_update_offer'));
    asked = infoAsked();
    await page.reload();
    await asked;
    await page.waitForTimeout(300);
    assert.equal(await dlg.count(), 0);
    // exe가 꺼져 있으면 묻지도 않는다(installer_info 안 부름)
    ping = null;
    let calls = 0;
    page.on('request', (r) => r.url().endsWith('/api') && jsonBody(r).action === 'installer_info' && calls++);
    await page.evaluate(() => localStorage.removeItem('ksa_update_offer'));
    await page.reload();
    await page.locator('.today').waitFor();
    await page.waitForTimeout(500);
    assert.equal(calls, 0);
    assert.equal(await dlg.count(), 0);
  } finally {
    await adminUpload([legacyPath]).catch(() => {}); // 판 없는 옛 이름 + .sha256으로 되돌림(55차: v22 한 벌은 휴지통)
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 61차: 진행률 고리 · 지도 링크 기본 끔 · 조사자별 진행 현황 · 재분배 · 일일 조사거리 CSV ----
scenario('b61_kpi_ring_pct_and_totals', async (page) => {
  const token = await adminLogin(page.request);
  const dash = await apiCall(page.request, 'dashboard', { polygons: false }, token);
  const main = dash.boundaries.filter((b) => b.kind === 'main');
  const alley = dash.boundaries.filter((b) => b.kind !== 'main');
  const k = combinedKpi(alley, main, dash.total_m, dash.total_src);
  await login(page, '배준호', '0000');
  const block = page.locator('.top .kpi');
  await block.locator('.ring-center .big', { hasText: pct(k.done_m, k.total_m) }).waitFor();
  assert.deepEqual(await block.locator('.ring-center > :not(.vh)').allInnerTexts(), [pct(k.done_m, k.total_m)]); // 60차 Amendment 2: 고리 안에 보이는 건 %만(글 '진행률'·km 없음, 화면 읽기용 이름은 .vh)
  assert.equal(await kpiCard(page, '완료').locator('.val').innerText(), `${km(k.done_m)}km`);
  assert.equal(await kpiCard(page, '총 연장').locator('.val').innerText(), `${km(k.total_m)}km`);
  assert.equal(await page.locator('.kpi-card, .kpi-status, .hero').count(), 0); // 옛 카드(조사 완료·총 연장·바운더리 수)는 없다
  // 60차 Amendment 2: 고리 = 상태 조각(완료·진행중·진행예정 연장 비율) — 조각 합 = 둘레(100 %), 완료 조각 = 완료 바운더리 연장 / 총 연장에 든 바운더리 연장
  const rows = dash.total_src === '시트' ? alley : dash.boundaries;
  const lens = { 완료: 0, 진행중: 0, 진행예정: 0 };
  for (const b of rows) lens[b.status in lens ? b.status : '진행예정'] += b.length_m;
  const all = lens.완료 + lens.진행중 + lens.진행예정;
  const segs = await block.locator('circle.ring-seg').evaluateAll((cs) => cs.map((c) => [c.dataset.status, Number(c.dataset.len), 2 * Math.PI * Number(c.getAttribute('r'))]));
  const circ = segs[0][2];
  assert.ok(Math.abs(segs.reduce((a, [, l]) => a + l, 0) - circ) < 0.01, `조각 합 ${JSON.stringify(segs)}`);
  for (const [st, l] of segs) assert.ok(Math.abs(l / circ - lens[st] / all) < 1e-3, `${st} 조각 ${l / circ} ≠ ${lens[st] / all}`);
  assert.equal(await block.locator('.status-bar').count(), 0, '상태 비율 막대 없음(고리 색으로)');
  assert.equal(await block.locator('.kpi-part:not(.kpi-basis)').count(), 3); // 메인도로 · RK4 · 골목길
  await block.locator('.status-share .status-legend').waitFor(); // 고리 색 범례(개수·km)
  await shots(page, 'b61-kpi-ring');
  // [전체]도 같은 고리
  await sideClick(page, '전체');
  const ov = await apiCall(page.request, 'overview', {}, token);
  const t = overviewTotals(ov.rows);
  await page.locator('.ov-kpi .ring-center .big', { hasText: pct(t.done_m, t.total_m) }).waitFor();
  assert.equal(await page.locator('.ov-kpi .kpi-fig').nth(1).locator('.val').innerText(), `${km(t.total_m)}km`);
});

// 링크는 기본 끔 — v52 전에 켜 둔 사람(ksa_map_links '1', 표시 없음)도 한 번 끔. 끈 동안은 link_files를 안 부르고, 켜면 그때 받는다.
// 고른 값은 기억(새로고침 뒤 켬 → 받아서 켬). [일일 현황]은 [링크]가 꺼져 있어도 그날 링크를 받아 보인다.
scenario('b61_map_links_off_by_default_lazy', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  const buf = (n) => { const b = readFileSync(join(FIX, n)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); };
  const pk = packLinks(buf('link.shp'), buf('link.dbf'));
  await apiCall(page.request, '__test_counted', { city_id: cityId, rows: [{ kind: 'alley', link_idx: pk.rec[0], first_day: today }] }); // 그날 링크 하나
  try {
  await page.goto(BASE);
  await page.evaluate(() => {
    sessionStorage.setItem('b61_links_off', '1'); // 이 탭은 하네스가 링크를 켜 두지 않는다
    localStorage.removeItem('links_default_v52');
    localStorage.setItem('ksa_map_links', '1'); // v52 전 값(켬)이어도 v52에서 한 번 끔
  });
  const acts = [];
  page.on('request', (r) => r.url().endsWith('/api') && acts.push(jsonBody(r).action));
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, '배준호', '0000');
  await bndPaths(page);
  await page.waitForTimeout(800);
  const layer = (await mapTools(page)).getByRole('button', { name: '링크', exact: true });
  assert.equal(await layer.getAttribute('aria-pressed'), 'false');
  assert.ok(!acts.includes('link_files'), acts.join());
  assert.equal(await page.evaluate(() => [localStorage.getItem('links_default_v52'), localStorage.getItem('ksa_map_links')].join()), '1,0');
  assert.equal(await linkCount(page, 'all'), 0);
  await layer.click(); // 켜면 그때 받는다
  await page.waitForFunction(() => JSON.parse(document.querySelector('canvas.map-links')?.dataset.links || '{"n":0}').n > 0, null, { timeout: MAP_WAIT });
  assert.ok(acts.includes('link_files'));
  assert.equal(await layer.getAttribute('aria-pressed'), 'true');
  // 기억: 새로고침해도 켬(받아서 켠다)
  await page.reload();
  await bndPaths(page);
  await page.waitForFunction(() => JSON.parse(document.querySelector('canvas.map-links')?.dataset.links || '{"n":0}').n > 0, null, { timeout: MAP_WAIT });
  const layer2 = (await mapTools(page)).getByRole('button', { name: '링크', exact: true });
  assert.equal(await layer2.getAttribute('aria-pressed'), 'true');
  await layer2.click(); // 끔도 기억
  await page.reload();
  acts.length = 0;
  await bndPaths(page);
  await page.waitForTimeout(800);
  assert.ok(!acts.includes('link_files'), acts.join());
  // [일일 현황]은 [링크]가 꺼져 있어도 링크를 받아 그날 링크를 보인다(끄면 [링크]도 꺼짐으로)
  const daily = page.locator('.map-card').getByRole('button', { name: '일일 현황' });
  await daily.click();
  await page.waitForFunction(() => JSON.parse(document.querySelector('canvas.map-links')?.dataset.links || '{}').day?.n === 1, null, { timeout: MAP_WAIT });
  assert.ok(acts.includes('link_files'));
  const layer3 = (await mapTools(page)).getByRole('button', { name: '링크', exact: true });
  assert.equal(await layer3.getAttribute('aria-pressed'), 'true');
  await daily.click();
  assert.equal(await layer3.getAttribute('aria-pressed'), 'false');
  assert.equal(await page.evaluate(() => localStorage.getItem('ksa_map_links')), '0');
  } finally {
    await apiCall(page.request, '__test_counted', { city_id: cityId, rows: [] });
  }
});

// 조사자별 진행 현황: 맨 위 일일 조사 연장(그날 합계만) + 조사자 줄(배분 수·연장·완료·진행률, 완료 바운더리는 전체 연장) + 미배정 줄.
// 조사자마다 그날 줄은 [날짜별 자세히] 안.
scenario('b61_people_progress_rows_and_daily_total', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  const day = shiftDay(today, -3);
  await apiCall(page.request, '__test_add_daily_done', { city_id: cityId, day, name: '김봉근', done_m: 3500, done_boundaries: 1, main_m: 1000, rk4_m: 2000, alley_m: 500 });
  await apiCall(page.request, '__test_add_daily_done', { city_id: cityId, day, name: '배준호', done_m: 250, done_boundaries: 0, main_m: 0, rk4_m: 50, alley_m: 200 });
  const dash = await apiCall(page.request, 'dashboard', { city_id: cityId, polygons: false }, token);
  const { rows, unassigned } = surveyorProgress(dash);
  await login(page, '김봉근', '1111'); // 조사자도 본다([재분배]는 관리자만)
  const sec = page.locator('.done-today');
  await sec.getByRole('heading', { name: '조사자별 진행 현황', exact: true }).waitFor();
  assert.equal(await sec.getByRole('button', { name: '재분배' }).count(), 0);
  // 조사자 줄 = 진행률 높은 순
  const got = await sec.locator('.people-table tbody tr:not(.people-open)').evaluateAll((trs) => trs.map((tr) => [...tr.cells].map((c) => c.innerText.trim())));
  // 131차: 현장 조사자는 아래 따로 표 — 그 표엔 '일일 평균 완료' 칸이 더 있다. 119차-2: 끝에서 둘째 칸 = RK4 조사 연장, 끝 = 진행률
  const order = [...rows.filter((r) => !r.field), ...rows.filter((r) => r.field)];
  assert.deepEqual(got.map((r) => r[0].replace(/\s*현장$/, '')), order.map((r) => r.name));
  for (const [i, r] of order.entries()) {
    assert.deepEqual(got[i].slice(1, 4), [`${r.count}개`, km(r.total_m), km(r.done_m)]);
    assert.equal(got[i].at(-2), km(r.rk4_m));
    assert.equal(got[i].at(-1), r.pct == null ? '–' : pct(r.done_m, r.total_m));
  }
  if (unassigned.count) assert.deepEqual((await sec.locator('.people-open td').allInnerTexts()).slice(0, 3), ['미배정', `${unassigned.count}개`, km(unassigned.total_m)]);
  // 지난 날: 합계만 = (1000 + 2000 + 500) + (0 + 50 + 200) = 3.75 km
  await sec.getByLabel('날짜 고르기').fill(day);
  await sec.getByRole('heading', { name: `일일 조사 연장 (${md(day)})` }).waitFor();
  await sec.locator('.done-day-total', { hasText: '3.75 km' }).waitFor();
  assert.equal(await sec.locator('.done-line').first().isVisible(), false); // 조사자마다 줄은 접혀 있다
  await sec.getByText('날짜별 자세히').click();
  await sec.locator('.done-line', { hasText: '김봉근 · 완료 바운더리 1개 · 메인도로 1.00 km · RK4 2.00 km · 골목길 0.50 km' }).waitFor();
  await shots(page, 'b61-people-progress');
  // 펼친 채는 60초 새로고침에도 남는다
  await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
  await page.waitForTimeout(300);
  assert.equal(await sec.locator('.done-detail').evaluate((d) => d.open), true);
});

// ---- 67차: 바꾸면 화면 전체가 바로(새로고침 없이) ----
// 리스트에서 [완료] → 60초 폴링·F5 없이 KPI %·고리 완료 조각·조사자별 진행 현황·지도 색이 바뀐다. 창 스크롤·ID 검색은 그대로.
// 빠른 수정 두 번 → 대시보드 다시 받기 한 번.
scenario('b67_edit_refreshes_whole_screen_once', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  const expect = async () => {
    const d = await apiCall(page.request, 'dashboard', { city_id: cityId, polygons: false }, token);
    const k = combinedKpi(d.boundaries.filter((b) => b.kind !== 'main'), d.boundaries.filter((b) => b.kind === 'main'), d.total_m, d.total_src);
    const me = surveyorProgress(d).rows.find((r) => r.name === '배준호');
    // 119차-2: 완료 연장과 진행률 사이에 RK4 조사 연장 칸
    return { pct: pct(k.done_m, k.total_m), people: [`${me.count}개`, km(me.total_m), km(me.done_m), km(me.rk4_m), me.pct == null ? '–' : pct(me.done_m, me.total_m)] };
  };
  const acts = [];
  page.on('request', (r) => r.url().endsWith('/api') && acts.push(jsonBody(r).action));
  try {
    await page.setViewportSize({ width: 1440, height: 700 });
    await login(page, '배준호', '0000');
    const map = page.locator('.map-dock').getByRole('button', { name: '지도 펼치기' });
    if (await map.isVisible()) await map.click();
    await bndPaths(page);
    const doneFill = () => page.evaluate(() => document.querySelectorAll('.map-canvas .leaflet-overlay-pane path.bnd-done').length);
    const ringDone = () => page.locator('.top .kpi circle.ring-seg[data-status="완료"]').evaluateAll((cs) => cs.reduce((a, c) => a + Number(c.dataset.len), 0));
    const peopleRow = () => page.locator('.done-today .people-table tbody tr:not(.people-open)', { hasText: '배준호' }).first()
      .evaluate((tr) => [...tr.cells].slice(1, 6).map((c) => c.innerText.trim()));
    const before = await expect();
    await page.locator('.top .kpi .ring-center .big', { hasText: before.pct }).waitFor();
    const fill0 = await doneFill();
    const ring0 = await ringDone();
    await page.locator('#list-search').fill('ZD_00');
    const row = page.locator('.list tbody tr', { hasText: 'ZD_002' });
    await row.waitFor();
    await page.evaluate(() => window.scrollTo(0, 150));
    acts.length = 0;
    await row.locator('select.row-status').selectOption('완료');
    await row.locator('.status-pill.by-hand', { hasText: '완료' }).waitFor();
    const y = await page.evaluate(() => window.scrollY);
    const after = await expect();
    assert.notDeepEqual(after.people, before.people);
    await page.locator('.top .kpi .ring-center .big', { hasText: after.pct }).waitFor();
    await page.waitForFunction((r0) => [...document.querySelectorAll('.top .kpi circle.ring-seg[data-status="완료"]')].reduce((a, c) => a + Number(c.dataset.len), 0) > r0, ring0);
    await page.waitForFunction(async (want) => {
      const tr = [...document.querySelectorAll('.done-today .people-table tbody tr:not(.people-open)')].find((t) => t.innerText.includes('배준호'));
      return tr && JSON.stringify([...tr.cells].slice(1, 6).map((c) => c.innerText.trim())) === want;
    }, JSON.stringify(after.people));
    await page.waitForFunction((f0) => document.querySelectorAll('.map-canvas .leaflet-overlay-pane path.bnd-done').length > f0, fill0, { timeout: MAP_WAIT }); // ring마다 폴리곤 하나
    assert.deepEqual(await peopleRow(), after.people);
    assert.ok((await ringDone()) > ring0);
    assert.equal(await page.evaluate(() => window.scrollY), y, '창 스크롤 그대로');
    assert.equal(await page.locator('#list-search').inputValue(), 'ZD_00', 'ID 검색 그대로');
    assert.equal(acts.filter((a) => a === 'dashboard').length, 1, acts.join());
    assert.ok(acts.includes('daily_totals'), '일일 조사 연장 그래프도 다시 받는다');
    // 빠른 수정 두 번(서로 다른 행) → 대시보드 한 번
    await page.waitForTimeout(400);
    acts.length = 0;
    await page.locator('.list tbody tr', { hasText: 'ZD_001' }).locator('input[type=date]').first().fill(today);
    await row.locator('input[type=date]').first().fill(today);
    await page.waitForFunction(() => document.querySelectorAll('.list .saving').length === 0);
    await page.waitForTimeout(1500);
    assert.equal(acts.filter((a) => a === 'set_dates').length, 2, acts.join());
    assert.equal(acts.filter((a) => a === 'dashboard').length, 1, acts.join());
    // 가만히 있으면 더 부르지 않는다
    acts.length = 0;
    await page.waitForTimeout(1500);
    assert.deepEqual(acts, []);
  } finally {
    for (const bid of ['ZD_001', 'ZD_002']) await setDates(page.request, token, cityId, bid, 'start', null);
    await resetBoundaries(page.request, token, cityId);
  }
});

// 재분배: 느린 김봉근의 진행예정 바운더리 → 빠른 쪽(이광수·배준호). 자동 계산 → 한 줄 빼기 → 한 줄 받을 사람 바꾸기 → 직접 고르기로 하나 더 →
// 확인 → assign_apply(구역 자동 배분과 같은 길) → 결과의 [되돌리기] → 원래 담당자.
const R61 = [
  { bid: 'R61_F1', name: '이광수', len: 300, x: 10, done: true },
  { bid: 'R61_F2', name: '배준호', len: 300, x: 11, done: true },
  { bid: 'R61_S1', name: '김봉근', len: 100, x: 9 },
  { bid: 'R61_S2', name: '김봉근', len: 150, x: 1 },
  { bid: 'R61_S3', name: '김봉근', len: 250, x: 2 },
  { bid: 'R61_S4', name: '김봉근', len: 120, x: 3 },
];
scenario('b61_reassign_auto_manual_apply_undo', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await excludeSeedBoundaries(page.request, token, cityId);
  const sq = (x) => [[[x, 0], [x + 1, 0], [x + 1, 1], [x, 1], [x, 0]]];
  await apiCall(page.request, 'boundaries_upsert', { city_id: cityId, rows: R61.map((r) => ({ bid: r.bid, polygon: sq(r.x), link_count: 0, length_m: r.len })) }, token);
  for (const r of R61) {
    await setAssignee(page.request, token, cityId, r.bid, r.name);
    if (r.done) await setManualDone(page.request, token, cityId, r.bid, true);
  }
  const assignees = async () => Object.fromEntries((await apiCall(page.request, 'dashboard', { city_id: cityId, polygons: false }, token)).boundaries
    .filter((b) => b.bid.startsWith('R61_')).map((b) => [b.bid, b.assignee]));
  try {
    await login(page, '배준호', '0000');
    await page.locator('.done-today').getByRole('button', { name: '재분배' }).click();
    const dlg = page.locator('dialog.reassign-dlg');
    await dlg.waitFor();
    for (const box of await dlg.locator('.reassign-people input[type=checkbox]').all()) {
      const name = await box.getAttribute('data-name');
      if (['김봉근', '이광수', '배준호'].includes(name)) await box.check();
      else await box.uncheck();
    }
    await dlg.getByRole('button', { name: '자동 계산' }).click();
    const rows = dlg.locator('.reassign-moves tbody tr');
    await rows.first().waitFor();
    const auto = await rows.evaluateAll((trs) => trs.map((tr) => [tr.dataset.bid, tr.cells[3].innerText, tr.querySelector('select').value]));
    assert.ok(auto.length >= 2, JSON.stringify(auto));
    assert.ok(auto.every(([bid, from, to]) => bid.startsWith('R61_S') && from === '김봉근' && to !== '김봉근'), JSON.stringify(auto)); // 진행예정만, 느린 쪽 → 빠른 쪽
    assert.equal(auto[0][0], 'R61_S1'); // 받는 사람 구역(R61_F1, x=10) 바로 옆이 먼저
    // 직접 고르기: 자동에 없는 김봉근 바운더리 하나를 이광수에게
    const extra = R61.filter((r) => r.name === '김봉근' && !auto.some(([b]) => b === r.bid)).map((r) => r.bid)[0];
    if (extra) {
      await dlg.getByText('직접 고르기').click();
      await dlg.getByLabel('바운더리를 줄 조사자').selectOption('김봉근');
      await dlg.locator(`.reassign-pick input[data-bid="${extra}"]`).check();
      await dlg.getByLabel('받을 조사자').selectOption('이광수');
      await dlg.locator('.reassign-manual').getByRole('button', { name: '추가' }).click();
      await dlg.locator(`.reassign-moves tbody tr[data-bid="${extra}"]`).waitFor();
    }
    const all = await rows.evaluateAll((trs) => trs.map((tr) => tr.dataset.bid));
    const keep = all[0];
    await dlg.getByLabel(`${keep} 옮기기`).uncheck(); // 한 줄은 그대로 두기
    const retarget = all[1];
    await dlg.getByLabel(`${retarget} 바뀔 조사자`).selectOption('배준호'); // 받을 사람 바꾸기
    const want = Object.fromEntries(await rows.evaluateAll((trs) => trs.filter((tr) => tr.querySelector('input').checked).map((tr) => [tr.dataset.bid, tr.querySelector('select').value])));
    assert.equal(want[retarget], '배준호');
    assert.equal(want[keep], undefined);
    // 사람별 남은 연장·진행률 지금 → 바뀐 뒤
    await dlg.locator('.reassign-sum tbody tr[data-name="김봉근"]').waitFor();
    await dlg.getByRole('button', { name: `적용 (${Object.keys(want).length}개)` }).click();
    const ask = page.locator(`dialog[aria-label="바운더리 ${Object.keys(want).length}개의 담당자를 바꿀까요?"]`);
    await ask.getByRole('button', { name: '바꾸기' }).click();
    const done = page.locator(`dialog.notice[aria-label="바운더리 ${Object.keys(want).length}개 담당자를 바꿨습니다"]`);
    await done.waitFor();
    assert.equal(await done.locator('.reassign-result li').count(), Object.keys(want).length);
    const after = await assignees();
    for (const [bid, to] of Object.entries(want)) assert.equal(after[bid], to, bid);
    assert.equal(after[keep], '김봉근');
    assert.equal(after.R61_F1, '이광수');
    await done.getByRole('button', { name: '되돌리기' }).click();
    assert.match(await closeNotice(page, '되돌렸습니다'), new RegExp(`^${Object.keys(want).length}개 되돌렸습니다$`));
    const back = await assignees();
    for (const r of R61) assert.equal(back[r.bid], r.name, r.bid);
    await page.locator('.people-table tbody tr[data-name="김봉근"]').waitFor(); // 카드 다시 그림
  } finally {
    await apiCall(page.request, 'boundaries_delete', { city_id: cityId, bids: R61.map((r) => r.bid) }, token);
  }
});

// 일일 조사거리 [CSV 내려받기]: 표 그대로(날짜 × 조사자 km + 합계), BOM, {도시}_일일조사거리_{YYYYMMDD}.csv
scenario('b61_daily_distance_csv', async (page) => {
  const token = await adminLogin(page.request);
  const dash = await apiCall(page.request, 'dashboard', { polygons: false }, token);
  await login(page, '김봉근', '1111');
  const sec = page.locator('.daily');
  const [dl] = await Promise.all([page.waitForEvent('download'), sec.getByRole('button', { name: 'CSV 내려받기' }).click()]);
  const city = dash.cities.find((c) => c.id === dash.city_id).name;
  assert.equal(dl.suggestedFilename(), `${city}_일일조사거리_${dash.today.replaceAll('-', '')}.csv`);
  const text = readFileSync(await dl.path(), 'utf8');
  assert.equal(text, dailyCsv(dash));
  assert.ok(text.startsWith('﻿날짜,'), JSON.stringify(text.slice(0, 40)));
  const lines = text.slice(1).trimEnd().split('\r\n');
  assert.equal(lines.length - 1, await sec.locator('tbody tr').count()); // 표 줄 수와 같다
  assert.match(lines[1], /^\d{4}-\d{2}-\d{2},/);
  assert.ok(lines.slice(1).every((l) => l.split(',').slice(1).every((v) => v === '' || /^\d+\.\d{2}$/.test(v))), lines.join('|'));
});

// ---- 62차: 바운더리 txt 일괄 내려받기 — 고른 것 · 조사자별 진행예정 · 전체(조사자별 폴더) ----
// zip 읽기(가운데 목록 → 이름·내용, 저장만) — web/js/lib/zip.js와 따로 짠 작은 읽기.
function readZipEntries(buf, raw = false) { // 81차 raw = 바이트(Buffer) 그대로(SHP·DBF)
  const u8 = new Uint8Array(buf);
  const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const out = new Map();
  for (let p = v.getUint32(u8.length - 6, true); p < u8.length - 22 && v.getUint32(p, true) === 0x02014b50;) {
    const nlen = v.getUint16(p + 28, true);
    const size = v.getUint32(p + 20, true);
    const off = v.getUint32(p + 42, true);
    assert.equal(v.getUint16(p + 8, true) & 0x0800, 0x0800, 'UTF-8 이름 플래그');
    const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nlen));
    const start = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true);
    const body = Buffer.from(u8.subarray(start, start + size));
    out.set(name, raw ? body : body.toString('utf8'));
    p += 46 + nlen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
  }
  return out;
}
const ymdOf = (today) => today.replaceAll('-', '');
const bulkBar = (page) => page.locator('.savedir-bar');
// 누르고 zip을 받는다. 못 받은 것 대화상자가 뜨면(폴리곤 없는 바운더리 등 — 다른 시나리오가 만든 것) [M개만 받기].
async function zipFrom(page, click, raw = false) {
  const dlP = page.waitForEvent('download', { timeout: 30_000 });
  await click();
  const fail = page.locator('dialog.bulk-fail');
  const first = await Promise.race([dlP.then(() => 'dl'), fail.waitFor({ timeout: 30_000 }).then(() => 'fail')]);
  let skipped = 0;
  if (first === 'fail') {
    skipped = await fail.locator('.bulk-fail-list li').count();
    await fail.getByRole('button', { name: /개만 받기$/ }).click();
  }
  const dl = await dlP;
  return { name: dl.suggestedFilename(), entries: readZipEntries(readFileSync(await dl.path()), raw), skipped };
}

scenario('b62_bulk_txt_select_three_zip', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await login(page, '배준호', '0000');
  await waitDlReady(page, 'ZD_001');
  // 고르기 칸은 편집이 아닐 때도 맨 앞(ID 앞)
  assert.equal(await page.locator('.list thead th').first().locator('input[type=checkbox]').count(), 1);
  // 77차: [선택 내려받기 (N)]·[선택 해제] = 서랍 탭 줄 [일일 조사거리] 바로 뒤, 늘 있음(고른 게 없으면 꺼짐) — 지금 탭의 표에
  const tools = page.locator('.drawer-tabs > .sel-tools');
  const dlBtn = tools.locator('#sel-dl');
  const clearBtn = tools.locator('#sel-clear');
  assert.equal(await page.locator('.drawer-tabs > *:nth-last-child(2)').textContent(), '일일 조사거리', '일일 조사거리 탭 바로 뒤');
  assert.equal(await bulkBar(page).locator('.bulk-bar, .sel-tools').count(), 0, '머리줄에는 없다');
  assert.deepEqual([await dlBtn.textContent(), await dlBtn.isDisabled(), await clearBtn.isDisabled()], ['선택 내려받기 (0)', true, true]);
  const onTab = async (name) => {
    await page.locator('.drawer-tab', { hasText: name }).click();
    await page.waitForTimeout(700); // 부드러운 스크롤이 끝나고 탭 따라가기(IO)가 가라앉게
    await page.waitForFunction((n) => document.querySelector('.drawer-tab[aria-current]')?.textContent.startsWith(n), name);
  };
  const toolsAt = () => page.evaluate(() => { const t = document.querySelector('.drawer-tabs').getBoundingClientRect(); const r = document.querySelector('.drawer-tabs > .sel-tools').getBoundingClientRect(); return [Math.round(r.left - t.left), Math.round(r.top - t.top), Math.round(r.width), Math.round(r.height)]; });
  const box = (bid) => page.getByRole('checkbox', { name: `${bid} 선택`, exact: true });
  const unchecked = (bid) => page.waitForFunction((b) => !document.querySelector(`input[aria-label="${b} 선택"]`)?.checked, bid);
  // 고르고 풀어도 제목 줄·표·아래 표가 움직이지 않는다(77차 — 예전엔 머리줄에 줄이 생겨 전부 밀렸다)
  // 스크롤(체크하면 그 칸으로 끌려감)과 상관없이 — 머리줄(.savedir-bar) 위치 기준 상대 자리·크기
  const geo = () => page.evaluate(() => {
    const o = document.querySelector('.savedir-bar').getBoundingClientRect();
    return ['.savedir-bar', '.list-main .card-head', '.list-main .scroll', '.list .card-head', '.list .scroll']
      .map((q) => { const r = document.querySelector(q).getBoundingClientRect(); return [q, Math.round(r.top - o.top), Math.round(r.left - o.left), Math.round(r.width), Math.round(r.height)].join(' '); });
  });
  const before = await geo();
  const tools0 = await toolsAt();
  for (const bid of ['ZD_001', 'ZD_002', MAIN_BIDS[0]]) await box(bid).check();
  assert.deepEqual(await geo(), before, '고르면 배치 그대로');
  assert.deepEqual(await toolsAt(), tools0, '단추 자리·크기 그대로');
  await onTab('골목길');
  assert.equal(await dlBtn.textContent(), '선택 내려받기 (2)', '지금 탭(골목길) 표에서 고른 것만');
  await onTab('메인도로');
  assert.equal(await dlBtn.textContent(), '선택 내려받기 (1)');
  await onTab('영상 조사');
  assert.deepEqual([await dlBtn.textContent(), await dlBtn.isDisabled(), await clearBtn.isDisabled()], ['선택 내려받기 (0)', true, true], '다른 탭이면 꺼짐');
  await onTab('골목길');
  // 거르기·검색을 해도 고른 것은 남는다
  await page.locator('#list-search').fill('ZD_001');
  await page.waitForFunction(() => document.querySelectorAll('.list tbody tr[data-bid]').length === 1);
  assert.equal(await dlBtn.textContent(), '선택 내려받기 (2)');
  await page.locator('#list-search').fill('');
  assert.equal(await box('ZD_002').isChecked(), true);
  await onTab('골목길');
  const z = await zipFrom(page, () => dlBtn.click());
  assert.equal(z.name, `테스트시_바운더리_선택_${ymdOf(today)}.zip`);
  assert.deepEqual([...z.entries.keys()].sort(), ['ZD_001.txt', 'ZD_002.txt']);
  assert.equal(z.entries.get('ZD_001.txt'), FIXTURE_TXT(), '올린 txt 그대로(ID 클릭과 같은 바이트)');
  assert.ok(z.entries.get('ZD_002.txt').startsWith('# KSA Explorer drive area v2\r\n[Polygon]\r\n'), '없으면 폴리곤으로 만든 txt');
  assert.match(await closeNotice(page, '내려받았습니다'), /txt 2개를 다운로드 폴더에 zip으로/);
  // 받기에 성공하면 그 표의 고른 것은 비고(다른 표는 그대로), 다시 고르고 풀 수 있다(77차)
  assert.equal(await box('ZD_001').isChecked(), false);
  assert.equal(await box(MAIN_BIDS[0]).isChecked(), true);
  await box('ZD_001').check();
  assert.equal(await box('ZD_001').isChecked(), true);
  await box('ZD_001').uncheck();
  assert.equal(await box('ZD_001').isChecked(), false);
  assert.deepEqual(await geo(), before, '풀어도 배치 그대로');
  assert.deepEqual(await toolsAt(), tools0, '풀어도 단추 그대로');
  // 하나만 고르면 ID 클릭과 같은 .txt(메인도로 탭)
  await onTab('메인도로');
  const [main1] = await Promise.all([page.waitForEvent('download'), dlBtn.click()]);
  assert.equal(main1.suggestedFilename(), '9978-7170-14.txt');
  await unchecked(MAIN_BIDS[0]);
  assert.deepEqual(await geo(), before, '다 비워도 배치 그대로');
  await box('ZD_001').check();
  await onTab('골목길');
  const [one] = await Promise.all([page.waitForEvent('download'), dlBtn.click()]);
  assert.equal(one.suggestedFilename(), 'ZD_001.txt');
  assert.equal(readFileSync(await one.path(), 'utf8'), FIXTURE_TXT());
  await unchecked('ZD_001');
  await box('ZD_001').check();
  await box('ZD_001').uncheck();
  assert.equal(await box('ZD_001').isChecked(), false, '한 개 받은 뒤에도 풀린다');
  // 조사자로 걸렀으면 zip 이름에 조사자({도시}_{조사자}_txt_{날짜}.zip) — 숨은 고른 행도 같이
  await box('ZD_001').check();
  await page.locator('#list-assignee-filter').selectOption('배준호');
  await page.waitForFunction(() => !document.querySelector('.list tbody tr[data-bid="ZD_001"]'));
  await box('ZD_002').check();
  await onTab('골목길');
  const zf = await zipFrom(page, () => dlBtn.click());
  assert.equal(zf.name, `테스트시_배준호_txt_${ymdOf(today)}.zip`);
  assert.deepEqual([...zf.entries.keys()].sort(), ['ZD_001.txt', 'ZD_002.txt']);
  await closeNotice(page, '내려받았습니다');
  await page.locator('#list-assignee-filter').selectOption('');
  // [선택 해제]
  await box('ZD_001').check();
  await onTab('골목길');
  await clearBtn.click();
  assert.equal(await box('ZD_001').isChecked(), false);
  assert.deepEqual([await dlBtn.textContent(), await clearBtn.isDisabled()], ['선택 내려받기 (0)', true]);
  // 머리 체크박스 = 보이는(거른) 행 전체
  await page.locator('#list-search').fill('ZD_00');
  await page.waitForFunction(() => document.querySelectorAll('.list tbody tr[data-bid]').length === 2);
  await page.locator('.list').getByRole('checkbox', { name: '보이는 행 전체 선택' }).check();
  await onTab('골목길');
  assert.equal(await dlBtn.textContent(), '선택 내려받기 (2)');
  // 편집을 켜도 같은 선택(칸이 둘이 되지 않는다), 편집을 끝내면 그 표 선택은 빈다(28차)
  await page.locator('.list .card-head').getByRole('button', { name: '편집' }).click();
  await page.locator('.list td.edit-cell').first().waitFor();
  assert.equal(await page.locator('.list tbody tr[data-bid="ZD_001"] input[type=checkbox]').count(), 1);
  assert.equal(await page.locator('.list .edit-bar .sel-count').textContent(), '선택 2개');
  await page.locator('.list .card-head').getByRole('button', { name: '편집 끝' }).click();
  await page.waitForFunction(() => document.querySelector('#sel-dl')?.disabled);
  await page.locator('#list-search').fill('');
  // 390px 가로 스크롤 없음, 단추는 탭 밑 줄(고르고 풀어도 그대로)
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  const p0 = await toolsAt();
  await box('ZD_001').check();
  assert.deepEqual(await toolsAt(), p0, '폰: 고르면 단추 그대로');
  const [tb, sb] = [await rect(page, '.drawer-tab'), await rect(page, '.drawer-tabs > .sel-tools')];
  assert.ok(sb.t >= tb.b - 1 && sb.r <= 390, `폰: 탭 밑 줄 ${JSON.stringify([tb, sb])}`);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0);
});

scenario('b62_bulk_txt_surveyor_pending_only', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await setAssignee(page.request, token, cityId, 'ZD_002', '김봉근'); // 김봉근: ZD_001 진행중 · ZD_002 진행예정 · M-9978 진행예정
  try {
    const dash = await apiCall(page.request, 'dashboard', { city_id: cityId }, token);
    const want = dash.boundaries.filter((b) => b.assignee === '김봉근' && b.status === '진행예정').map((b) => b.bid).sort();
    assert.ok(want.length >= 2 && want.includes('ZD_002') && !want.includes('ZD_001'), JSON.stringify(want));
    await login(page, '김봉근', '1111');
    await waitDlReady(page, 'ZD_001');
    assert.equal(await bulkBar(page).getByRole('button', { name: '전체 내려받기' }).count(), 0, '전체는 관리자만');
    assert.equal(await bulkBar(page).getByRole('button', { name: '조사자별 진행예정 내려받기' }).count(), 0);
    const btn = bulkBar(page).getByRole('button', { name: `내 진행예정 내려받기 ${want.length}개` });
    const z = await zipFrom(page, () => btn.click());
    assert.equal(z.name, `테스트시_김봉근_진행예정_${ymdOf(today)}.zip`);
    const names = [...z.entries.keys()];
    assert.equal(names.length + z.skipped, want.length);
    assert.ok(names.includes('ZD_002.txt') && !names.some((n) => n.includes('ZD_001')), JSON.stringify(names));
    if (want.includes(MAIN_BIDS[0])) assert.ok(names.includes('메인도로/9978-7170-14.txt'), JSON.stringify(names));
    await closeNotice(page, '내려받았습니다');
  } finally {
    await resetBoundaries(page.request, token, cityId);
  }
});

scenario('b62_bulk_txt_all_folders_per_assignee', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await setAssignee(page.request, token, cityId, 'ZD_002', null); // 골목길 미배정/
  try {
    const dash = await apiCall(page.request, 'dashboard', { city_id: cityId }, token);
    await login(page, '배준호', '0000');
    await waitDlReady(page, 'ZD_001');
    const z = await zipFrom(page, () => bulkBar(page).getByRole('button', { name: '전체 내려받기' }).click());
    assert.equal(z.name, `테스트시_바운더리_전체_${ymdOf(today)}.zip`);
    const names = [...z.entries.keys()];
    assert.ok(names.includes('김봉근/ZD_001.txt'), JSON.stringify(names));
    assert.ok(names.includes('미배정/ZD_002.txt'), '배정 없음 = 미배정/');
    assert.ok(names.includes('메인도로/김봉근/9978-7170-14.txt') && names.includes('메인도로/미배정/9979-7170-14.txt'), JSON.stringify(names));
    assert.equal(z.entries.get('김봉근/ZD_001.txt'), FIXTURE_TXT());
    assert.equal(names.length + z.skipped, dash.boundaries.length, '전부(못 받은 것은 대화상자에)');
    for (const n of names) assert.ok(n.split('/').length === (n.startsWith('메인도로/') ? 3 : 2), `조사자 폴더 안: ${n}`);
    await closeNotice(page, '내려받았습니다');
    // 조사자별 진행예정 → 조사자 고르기(개수) · [모든 조사자] = 조사자별 폴더, 진행예정만(미배정 빼고)
    await resetBoundaries(page.request, token, cityId); // ZD_002 = 배준호 진행예정 · M-9978 = 김봉근 진행예정
    const dash2 = await apiCall(page.request, 'dashboard', { city_id: cityId }, token);
    await page.reload();
    await waitDlReady(page, 'ZD_001');
    await bulkBar(page).getByRole('button', { name: '조사자별 진행예정 내려받기' }).click();
    const pick = page.locator('dialog[aria-label="조사자별 진행예정 내려받기"]');
    const pend = dash2.boundaries.filter((b) => b.status === '진행예정' && b.assignee);
    assert.ok(pend.length >= 2, JSON.stringify(pend.map((b) => b.bid)));
    const kim = pend.filter((b) => b.assignee === '김봉근').length;
    await pick.getByRole('button', { name: `김봉근 ${kim}개` }).waitFor();
    const all = await zipFrom(page, () => pick.getByRole('button', { name: '모든 조사자 (조사자별 폴더)' }).click());
    assert.equal(all.name, `테스트시_조사자별_진행예정_${ymdOf(today)}.zip`);
    assert.equal(all.entries.size + all.skipped, pend.length);
    for (const n of all.entries.keys()) assert.ok(!n.includes('ZD_001') && !n.startsWith('미배정/') && !n.startsWith('메인도로/미배정/'), n); // ZD_001 = 진행중
    assert.ok(all.entries.has('배준호/ZD_002.txt') && all.entries.has('메인도로/김봉근/9978-7170-14.txt'), JSON.stringify([...all.entries.keys()]));
    await closeNotice(page, '내려받았습니다');
  } finally {
    await resetBoundaries(page.request, token, cityId);
  }
});

// 12-18(사용자 「달력에서 일정 넣을 때 기본 휴무도 같이 체크돼 — 도시별로 설정된 것만」): 도시 휴무가 금·토면 금·토만 잠긴 체크, 일·월은 빈 칸
scenario('b1218_assign_weekdays_follow_city_holidays', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await apiCall(page.request, 'city_holidays_set', { city_id: cityId, value: { weekly: [5, 6], dates: [] } }, token);
  try {
    await login(page, '배준호', '0000');
    const dlg = await openAssignDialog(page);
    const row = dlg.locator('.assign-row').first();
    for (const d of [5, 6]) {
      assert.equal(await row.locator(`[data-day="${d}"]`).isChecked(), true, `${d} 휴무 체크`);
      assert.equal(await row.locator(`[data-day="${d}"]`).isDisabled(), true, `${d} 잠김`);
    }
    for (const d of [0, 1, 2, 3, 4]) {
      assert.equal(await row.locator(`[data-day="${d}"]`).isChecked(), false, `${d} 빈 칸`);
      assert.equal(await row.locator(`[data-day="${d}"]`).isDisabled(), false, `${d} 고를 수 있음`);
    }
    await row.getByText('금·토은 휴무').waitFor();
  } finally {
    await apiCall(page.request, 'city_holidays_set', { city_id: cityId, value: null }, token);
  }
});
// 12-18 [바운더리 SHP 내려받기] — 종류·상태 체크박스로 고른 것만 폴리곤 레이어로
scenario('b1218_boundary_shp_kind_status', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  try {
    const dash = await apiCall(page.request, 'dashboard', { city_id: cityId }, token);
    await login(page, '배준호', '0000');
    await waitDlReady(page, 'ZD_001');
    await bulkBar(page).getByRole('button', { name: '바운더리 SHP 내려받기' }).click();
    const dlg = page.locator('dialog[aria-label="바운더리 SHP 내려받기"]');
    await dlg.getByText(`${dash.boundaries.length}개 —`).waitFor();
    await dlg.getByLabel('메인도로').uncheck();
    await dlg.getByLabel('전체').uncheck();
    await dlg.getByLabel('진행예정').check();
    const want = dash.boundaries.filter((b) => (b.kind ?? 'alley') === 'alley' && b.status === '진행예정' && b.polygon?.some((r) => r?.length >= 3));
    assert.ok(want.length >= 1, JSON.stringify(dash.boundaries.map((b) => [b.bid, b.status])));
    await dlg.getByText(`${want.length}개 — 메인도로 0`).waitFor();
    const z = await zipFrom(page, () => dlg.getByRole('button', { name: '내려받기' }).click(), true);
    assert.equal(z.name, `테스트시_바운더리SHP_${ymdOf(today)}.zip`);
    const names = [...z.entries.keys()].sort();
    assert.deepEqual(names, ['cpg', 'dbf', 'prj', 'shp', 'shx'].map((e) => `테스트시_골목길_바운더리.${e}`).sort());
    const d = openDbf(new Uint8Array(z.entries.get('테스트시_골목길_바운더리.dbf')).buffer, 'UTF-8');
    assert.equal(d.count, want.length);
    for (let i = 0; i < d.count; i++) assert.equal(d.str(i, d.field('STATUS')).trim(), '진행예정');
    await closeNotice(page, '내려받았습니다');
  } finally {
    await resetBoundaries(page.request, token, cityId);
  }
});

// 12-18 배분 창 — 묶기(조사자별/주차별) 고르기 · 지시 칸(이 시험 서버엔 AI 키가 없다 → 친절한 오류) · 주차별 미리보기
scenario('b1218_assign_group_week_and_instruction', withSunMon(async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  const plus = (n) => new Date(Date.parse(today) + n * dayMs).toISOString().slice(0, 10); // 오늘 앞 날은 달력에서 못 고른다
  await excludeSeedBoundaries(page.request, token, cityId);
  await addTargetBoundaries(page.request, token, cityId, [
    { bid: 'AS_W1', length_m: 200000 },
    { bid: 'AS_W2', length_m: 100000 },
  ]);
  await login(page, '배준호', '0000');
  const dlg = await openAssignDialog(page);
  const group = dlg.getByRole('radiogroup', { name: '묶는 방법' });
  assert.equal(await group.getByLabel('조사자별로 가깝게').isChecked(), true);
  await group.getByLabel('주차별로 가깝게 (한 바퀴)').check();
  await dlg.getByText('1주차 옆에 2주차').waitFor();
  for (const n of ['김봉근', '이광수']) await calSet(dlg.locator('.assign-row', { hasText: n }), [plus(2), plus(12)]);
  await dlg.locator('.assign-row', { hasText: '배준호' }).locator('.assign-include').uncheck();
  await dlg.getByRole('button', { name: '지시 읽기' }).click();
  await dlg.getByText('지시를 적으세요').waitFor();
  await dlg.getByLabel('배분 지시').fill('김봉근은 북쪽 위주로');
  await dlg.getByRole('button', { name: '지시 읽기' }).click();
  await dlg.getByText(/지시를 읽지 못했습니다|권한이 없습니다/).waitFor({ timeout: 20_000 });
  await dlg.getByRole('button', { name: '미리보기' }).click();
  await dlg.getByText(/배분 대상 2개/).waitFor();
}));
// 79차(사용자 "조사자별로 필터 후 바운더리 선택하면 선택 내려받기 버튼 활성화가 안돼"): 탭을 누르지 않고 스크롤로 골목길 표에 가서
// 조사자로 거른 뒤 고르면 [선택 내려받기 (1)]이 켜지고 탭도 골목길 — 고른 표가 지금 탭(스크롤 따라가기는 표를 다시 그리면 끊겼다).
// 메인도로 표에서 고르면 메인도로 탭·그 표 개수. 화면을 통째로 새로 그려도(쓰기 뒤 새로고침) 탭이 첫 탭으로 돌아가지 않는다.
scenario('b79_select_after_assignee_filter', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await login(page, '배준호', '0000');
  await waitDlReady(page, 'ZD_001');
  const go = page.locator('.drawer-tabs #sel-dl');
  const tab = () => page.evaluate(() => document.querySelector('.drawer-tab[aria-current]')?.textContent.replace(/\d+$/, ''));
  await page.locator('.list-kind.list').evaluate((e) => e.scrollIntoView({ block: 'start' }));
  await page.locator('.list #list-assignee-filter').selectOption('배준호');
  await page.waitForFunction(() => !document.querySelector('.list tbody tr[data-bid="ZD_001"]'));
  await page.getByRole('checkbox', { name: 'ZD_002 선택', exact: true }).check();
  await page.waitForFunction(() => document.querySelector('#sel-dl')?.textContent === '선택 내려받기 (1)');
  assert.equal(await go.isDisabled(), false);
  assert.equal(await tab(), '골목길');
  await page.getByRole('checkbox', { name: `${MAIN_BIDS[0]} 선택`, exact: true }).check();
  await page.waitForFunction(() => document.querySelector('.drawer-tab[aria-current]')?.textContent.startsWith('메인도로'));
  assert.equal(await go.textContent(), '선택 내려받기 (1)', '메인도로 표에서 고른 1개');
  await page.locator('.drawer-tab', { hasText: '골목길' }).click();
  await page.waitForFunction(() => document.querySelector('.drawer-tab[aria-current]')?.textContent.startsWith('골목길'));
  // 화면 통째로 새로 그리기(67차 쓰기 뒤와 같은 길) — 탭·고른 것 그대로
  await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
  await page.waitForTimeout(1500);
  assert.equal(await tab(), '골목길');
  assert.equal(await go.textContent(), '선택 내려받기 (1)');
  assert.equal(await go.isDisabled(), false);
});

scenario('b62_bulk_txt_failure_modal_retry', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  let calls = 0;
  await page.route('**/api', async (route) => {
    const body = jsonBody(route.request());
    if (body.action !== 'txt_texts') return route.fallback();
    calls++;
    if (calls === 1) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ texts: {}, failed: { 'ZD_001.txt': 'rate_limited' }, meta: {} }) });
    return route.fallback();
  });
  await login(page, '배준호', '0000');
  await waitDlReady(page, 'ZD_001');
  const pick2 = async () => { for (const bid of ['ZD_001', 'ZD_002']) await page.getByRole('checkbox', { name: `${bid} 선택`, exact: true }).check(); };
  const go = page.locator('.drawer-tabs #sel-dl'); // 77차: 서랍 탭 줄 — 지금 탭(골목길)의 표에
  const alleyTab = async () => { await page.locator('.drawer-tab', { hasText: '골목길' }).click(); await page.waitForTimeout(700); await page.waitForFunction(() => document.querySelector('.drawer-tab[aria-current]')?.textContent.startsWith('골목길')); };
  await pick2();
  await alleyTab();
  await go.click();
  const dlg = page.locator('dialog[aria-label="2개 중 1개만 받을까요?"]');
  await dlg.waitFor();
  assert.match(await dlg.locator('.bulk-fail-list').textContent(), /ZD_001\.txt — Drive 요청 한도/);
  assert.deepEqual(await dlg.locator('.dlg-actions button').allTextContents(), ['실패한 것만 다시 받기', '1개만 받기', '취소']);
  const [dl] = await Promise.all([page.waitForEvent('download'), dlg.getByRole('button', { name: '실패한 것만 다시 받기' }).click()]);
  assert.equal(calls, 2, '다시 받기 = txt_texts 한 번 더');
  assert.deepEqual([...readZipEntries(readFileSync(await dl.path())).keys()].sort(), ['ZD_001.txt', 'ZD_002.txt']);
  await closeNotice(page, '내려받았습니다');
  // 취소하면 zip 없음
  calls = 0;
  let downloads = 0;
  page.on('download', () => downloads++);
  await pick2(); // 받기에 성공해 고른 것이 비었다(77차) — 다시 고른다
  await alleyTab();
  await go.click();
  await dlg.getByRole('button', { name: '취소' }).click();
  await dlg.waitFor({ state: 'detached' });
  await page.waitForTimeout(300);
  assert.equal(downloads, 0);
  assert.equal(await page.locator('dialog').count(), 0);
  assert.equal(await bulkBar(page).locator('.bulk-progress').textContent(), '', '받는 중 글은 지워진다');
  assert.equal(await page.getByRole('checkbox', { name: 'ZD_001 선택', exact: true }).isChecked(), true, '취소면 고른 것 그대로');
});

// ---- 60차 지도 중심: 위 막대 · 무대(지도 바탕 + 떠 있는 패널) · 아래 표 서랍 ----
const rect = (page, q) => page.locator(q).first().evaluate((e) => { const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; });
const overlap = (a, b) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;
const noHScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

scenario('b60_layout_map_canvas_floating_panels_drawer', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, '배준호', '0000');
  await bndPaths(page);
  // 사이드바 없음 — 도시 탭은 위 막대 안
  const bar = await rect(page, '#app-header');
  assert.ok(bar.t === 0 && bar.h === 56 && bar.w === 1440, JSON.stringify(bar));
  const tabs = await rect(page, '#app-side nav.tabs');
  assert.ok(tabs.b <= 56, `도시 탭이 위 막대 안 ${JSON.stringify(tabs)}`);
  // 지도 = 무대 전체(막대 밑 ~ 화면 아래), 패널은 그 위에 뜬다
  const map = await rect(page, '.stage .map-card');
  assert.ok(map.t === 56 && map.l === 0 && map.w === 1440 && map.b >= 880, `지도 칸 ${JSON.stringify(map)}`);
  const left = await rect(page, '.stage > .top');
  const right = await rect(page, '.stage > .done-today');
  assert.ok(left.l === 16 && overlap(left, map), `왼쪽 패널 ${JSON.stringify(left)}`);
  assert.ok(Math.round(right.r) === 1424 && overlap(right, map), `오른쪽 카드 ${JSON.stringify(right)}`);
  assert.ok(Math.abs(left.t - right.t) <= 1, `지도 켜면 진행률 판 윗단 = 조사자별 진행 현황 윗단 ${left.t} / ${right.t}`);
  assert.ok(Math.abs(left.b - right.b) <= 1, `77차: 지도 켜면 아랫단도 같다 ${left.b} / ${right.b}`);
  assert.equal(await page.locator('.stage > .top .kpi').count(), 1, '.kpi 왼쪽 패널 안');
  assert.equal(await page.locator('.drawer > .today').count(), 1, '72차: 오늘 제출 줄은 서랍 맨 위');
  // 도시 메뉴는 지도 도구줄 왼쪽(겹치지 않게), 같은 줄
  const acts = await rect(page, '.stage .page-actions');
  const tools = await rect(page, '.map-card .map-top');
  assert.ok(!overlap(acts, tools) && acts.r <= tools.l && Math.abs(acts.t - tools.t) <= 1, `도시 메뉴·지도 도구 ${JSON.stringify([acts, tools])}`);
  // 서랍: 지도 아래 끝에 걸쳐 첫 화면에 탭·표 위 단추가 보인다, 표·영상·일일 조사거리는 서랍 안
  const drawer = await rect(page, '.drawer');
  // 73차: 서랍은 지도 아래 끝에 28 px만 걸친다(오늘 제출 줄 높이만큼 더 올라오지 않음)
  assert.ok(Math.abs(drawer.t - (900 - 28)) <= 1 && drawer.t < map.b, `서랍 걸침 ${JSON.stringify(drawer)}`);
  for (const q of ['.list-area', '.video-area', '.daily']) assert.equal(await page.locator(`.drawer ${q}`).count(), 1, `${q} 서랍 안`);
  const tabTexts = (await page.locator('.drawer-tabs .drawer-tab').allTextContents()).map((t) => t.replace(/\d+$/, ''));
  assert.deepEqual(tabTexts, ['메인도로', '골목길', '영상 조사', '일일 조사거리']);
  for (const name of ['구역 자동 배분', '저장 폴더 선택']) assert.equal(await page.locator('.drawer .assign-bar').getByRole('button', { name }).count(), 1, name); // 73차: 첫 화면 밖(스크롤·서랍 올리면)
  // 탭 = 그 구역으로(서랍 안 표에 바로 닿는다)
  await page.locator('.drawer-tab', { hasText: '일일 조사거리' }).click();
  await page.waitForFunction(() => { const r = document.querySelector('.drawer .daily').getBoundingClientRect(); return r.top >= 56 && r.top < innerHeight - 80 && scrollY > 0; });
  assert.equal(await page.locator('.drawer-tab[aria-current]').textContent(), '일일 조사거리');
  for (const [w, h] of [[1440, 900], [1280, 800], [1024, 768], [390, 844]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(150);
    assert.equal(await noHScroll(page), 0, `${w}px 가로 스크롤`);
  }
  // 390: 지도 위(75차: 화면 높이 62%) → 오늘 제출 줄이 지도 아래 끝에 딱 붙음(틈·겹침 없음) → 패널들 → 서랍 구역
  for (const [w, h] of [[390, 844], [360, 780]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(300);
    const m = await rect(page, '.stage .map-card');
    const t = await rect(page, '.stage > .today');
    const l = await rect(page, '.stage > .top');
    assert.ok(m.w === w && Math.abs(m.h - Math.max(240, Math.min(h * 0.62, h - 320))) <= 1 && /* 147차: 낮은 폰은 (높이 − 320) */ Math.abs(t.t - m.b) <= 1 && l.t >= t.b && l.w === w - 24, `${w}px ${JSON.stringify([m, t, l])}`);
    assert.equal(await page.evaluate(() => { const c = document.querySelector('.stage .map-card'); return Math.round(c.querySelector('.map-canvas').__lmap.getSize().y - c.querySelector('.map-canvas').clientHeight); }), 0, `${w}px Leaflet 크기 = 지도 칸`);
  }
});

scenario('b60_surveyor_map_visible_upload_first_screen', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  for (const [w, h] of [[1280, 800], [390, 844], [360, 780]] /* 75차: 폰 지도 62% 높이에서도 업로드는 첫 화면 */) {
    await page.setViewportSize({ width: w, height: h });
    await login(page, '김봉근', '1111');
    await bndPaths(page); // 60차: 조사자도 지도가 기본으로 보인다
    assert.equal(await page.locator('#map-panel').isHidden(), false);
    const upL = page.getByRole('link', { name: /조사DB (올리기|수정)/ });
    if (w >= 1024) { // 73차: 넓은 폭은 서랍이 지도 아래 끝에 살짝만 걸친다 — 서랍 위 끝은 첫 화면, 줄은 스크롤하면
      assert.ok((await rect(page, '.drawer')).t < h, `${w}px 서랍 걸침`);
      await upL.scrollIntoViewIfNeeded();
    }
    const up = await upL.boundingBox();
    assert.ok(up && up.y >= 0 && up.y + up.height <= h, `${w}px 업로드 버튼이 첫 화면 밖(${up?.y})`);
    assert.equal(await noHScroll(page), 0, `${w}px 가로 스크롤`);
    await logout(page);
  }
});

scenario('b60_drawer_states_keyboard_drag_persist', async (page) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, '배준호', '0000');
  const grip = page.locator('.drawer-grip');
  await grip.waitFor();
  const st = () => page.locator('.drawer').getAttribute('data-state');
  const top = async () => (await rect(page, '.drawer')).t;
  const settle = async () => { // 150차: 서랍이 길어지면(일일 조사거리 10일) 360 ms 움직임이 500 ms 안에 다 안 그려질 수 있다 — 멈출 때까지
    await page.waitForTimeout(500);
    for (let a = await top(), i = 0; i < 30; i++) { await page.waitForTimeout(100); const b = await top(); if (Math.abs(b - a) < 0.5) return; a = b; }
  };
  assert.equal(await st(), 'peek');
  assert.match(await grip.getAttribute('aria-label'), /조금/);
  const t0 = await top();
  await grip.click();
  assert.equal(await st(), 'half');
  await settle();
  const t1 = await top();
  assert.ok(t1 < t0 && Math.abs(t1 - (56 + (900 - 56) / 2)) <= 1, `반 = 지도 가운데 ${t0} → ${t1}`); // 72차: peek이 오늘 제출 줄만큼 높아 올림 거리는 줄었다
  await grip.press('ArrowUp');
  assert.equal(await st(), 'full');
  await settle();
  assert.ok(Math.abs((await top()) - 56) <= 1, '전체 = 막대 바로 밑');
  // 전체에서 표 칸에 닿는다(지도 위를 덮음) — 탭이 붙어 따라온다
  await page.locator('.list tbody tr').first().scrollIntoViewIfNeeded();
  await page.mouse.wheel(0, 600);
  await page.waitForTimeout(200);
  const tabs = await rect(page, '.drawer-tabs');
  assert.ok(Math.abs(tabs.t - 56) <= 1, `탭이 붙음 ${JSON.stringify(tabs)}`);
  await page.evaluate(() => scrollTo(0, 0));
  // 사람마다 기억
  await page.reload();
  await grip.waitFor();
  assert.equal(await st(), 'full');
  await grip.press('ArrowDown');
  await grip.press('ArrowDown');
  assert.equal(await st(), 'peek');
  // 끌기: 손잡이를 위로 끌어 놓으면 가까운(속도로 내다본) 상태
  await settle();
  const g = await grip.boundingBox();
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2 - i * 30);
  assert.equal(await page.locator('.drawer.dragging').count(), 1);
  await page.mouse.up();
  assert.notEqual(await st(), 'peek');
  assert.equal(await page.locator('.drawer.dragging').count(), 0);
  // 좁은 폭은 서랍 상태 없음(그냥 이어진 구역)
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  assert.equal(await grip.isHidden(), true);
  assert.equal(await st(), 'peek');
  await page.evaluate(() => localStorage.removeItem('ksa_drawer'));
});

scenario('b60_map_maximize_panels_toggle_minimize_flow', async (page) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, '배준호', '0000');
  await bndPaths(page);
  await page.getByRole('button', { name: '지도 최대화' }).click();
  await page.waitForTimeout(400); // 여는 움직임(.98 → 1)
  const full = await rect(page, '.map-card');
  assert.deepEqual([full.t, full.l, full.w, full.h].map(Math.round), [0, 0, 1440, 900], '최대화 = 화면 전체');
  assert.equal(await page.evaluate(() => document.elementFromPoint(200, 300)?.closest('.map-card') != null), true, '패널은 가려진다');
  const toggle = page.getByRole('button', { name: '현황 패널' });
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => document.elementFromPoint(200, 300)?.closest('.stage > .top') != null), true, '[현황 패널] = 지도 위에 왼쪽 패널');
  await page.getByRole('link', { name: /조사DB (올리기|수정)/ }).waitFor();
  await toggle.click();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '지도 최대화' }).waitFor();
  // 최소화 = 지도 없이 보통 구역(패널 둘 나란히, 서랍은 이어진 구역), 알약은 무대 맨 위
  await minBtn(page).click();
  await page.locator('.stage.map-min').waitFor();
  await page.waitForFunction(() => !document.querySelector('.stage.morphing')); // 72차: 지도가 흐려지며 사라진 뒤
  await page.locator('#map-panel').waitFor({ state: 'hidden' }); // 72차: 흐려지며 사라진 뒤
  assert.equal(await page.locator('.drawer').getAttribute('data-state'), 'peek');
  assert.equal(await page.locator('.drawer-grip').isHidden(), true);
  const [l, r, d] = [await rect(page, '.stage > .top'), await rect(page, '.stage > .done-today'), await rect(page, '.drawer')];
  assert.ok(Math.abs(l.t - r.t) <= 1 && l.r < r.l && d.t > Math.max(l.b, r.b), JSON.stringify([l, r, d]));
  const pill = page.locator('.stage > .map-dock').getByRole('button', { name: '지도 펼치기' });
  await pill.click();
  await bndPaths(page);
});

// 72차: 지도 기본 켬(고른 적 없는 조사자) · 오늘 제출 줄 = 서랍 맨 위(탭 위, peek에서도 보임) · 지도 끄면 두 패널 높이 같게 ·
// 켜진 지도에서 패널 안쪽 손잡이로 폭(키보드·끌기, 지도 30% 남김, 다시 열어도 그대로) · 끄고 켤 때 움직임(움직임 줄이기면 없음)
scenario('b72_map_default_today_bar_equal_height_grips_motion', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await resetBoundaries(page.request, token, cityId);
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, '김봉근', '1111'); // 새 브라우저 = 고른 적 없음
  await bndPaths(page);
  assert.equal(await page.locator('#map-panel').isHidden(), false, '조사자 기본 = 지도 켬');
  // 오늘 제출 줄: 왼쪽 패널 밖, 서랍 탭 바로 위, peek 첫 화면 안
  assert.equal(await page.locator('.stage > .top .today').count(), 0);
  assert.equal(await page.locator('.drawer').getAttribute('data-state'), 'peek');
  const bar = await rect(page, '.drawer > .today');
  const tabs = await rect(page, '.drawer-tabs');
  assert.ok(Math.abs(bar.b - tabs.t) <= 1 && Math.abs(bar.t - (900 - 28)) <= 1, `줄·탭 ${JSON.stringify([bar, tabs])}`); // 73차: 지도 아래 끝 28 px 위에서 시작
  const up = await page.getByRole('link', { name: /조사DB (올리기|수정)/ }).boundingBox();
  assert.ok(up.y >= bar.t && up.y + up.height <= bar.b, '[조사DB 올리기]는 그 줄 안');
  // 손잡이: 키보드 → 16 px씩, 끌기 → 따라감, 최대 = 지도 30% 남김
  const lg = page.getByRole('separator', { name: '왼쪽 현황 패널 너비' });
  const rg = page.getByRole('separator', { name: '조사자별 진행 현황 패널 너비' });
  const w = async (q) => Math.round((await rect(page, q)).w);
  const l0 = await w('.stage > .top');
  await lg.press('ArrowRight');
  await lg.press('ArrowRight');
  assert.equal(await w('.stage > .top'), l0 + 32, '→ 두 번');
  const r0 = await w('.stage > .done-today');
  const g = await rg.boundingBox();
  await page.mouse.move(g.x + 6, g.y + 40);
  await page.mouse.down();
  for (let i = 1; i <= 6; i++) await page.mouse.move(g.x + 6 - i * 10, g.y + 40);
  await page.mouse.up();
  assert.ok(Math.abs((await w('.stage > .done-today')) - (r0 + 60)) <= 1, '오른쪽 패널을 안쪽으로 60');
  for (let i = 0; i < 40; i++) await lg.press('ArrowRight');
  const [L, R] = [await w('.stage > .top'), await w('.stage > .done-today')];
  assert.ok(1440 - 32 - L - R >= 1440 * 0.3 - 1, `지도 30% 남김 ${L} ${R}`);
  await lg.press('ArrowLeft');
  const keep = [await w('.stage > .top'), await w('.stage > .done-today')];
  await page.reload();
  await bndPaths(page);
  assert.deepEqual([await w('.stage > .top'), await w('.stage > .done-today')], keep, '다시 열어도 그 폭');
  // 77차: 지도 켜면 두 패널 높이 같게(윗단·아랫단) — 폭을 바꿔도, 화면 크기를 바꿔도
  const sameH = async (tag) => {
    const [a, b] = [await rect(page, '.stage > .top'), await rect(page, '.stage > .done-today')];
    assert.ok(Math.abs(a.t - b.t) <= 1 && Math.abs(a.b - b.b) <= 1 && a.h > 100, `${tag} 높이 같게 ${JSON.stringify([a, b])}`);
  };
  await sameH('1440 폭 바꾼 뒤');
  for (const [vw, vh] of [[1280, 800], [1024, 768], [1440, 900]]) {
    await page.setViewportSize({ width: vw, height: vh });
    await page.waitForTimeout(200);
    await sameH(`${vw}x${vh}`);
  }
  // 끄기: 움직임 있음(패널·서랍·지도), 끝나면 두 패널 높이 같고 손잡이 없음, 줄은 그대로 서랍 맨 위
  const ours = () => page.evaluate(() => document.getAnimations().filter((a) => a.constructor === Animation).length);
  await minBtn(page).click();
  assert.ok((await ours()) >= 3, '끌 때 움직임');
  await page.locator('.stage.map-min').waitFor();
  await page.waitForFunction(() => !document.querySelector('.map-leaving') && !document.querySelector('.stage.morphing'));
  await page.locator('#map-panel').waitFor({ state: 'hidden' }); // 72차: 흐려지며 사라진 뒤
  const [l, r] = [await rect(page, '.stage > .top'), await rect(page, '.stage > .done-today')];
  assert.ok(Math.abs(l.t - r.t) <= 1 && Math.abs(l.h - r.h) <= 1, `높이 같게 ${JSON.stringify([l, r])}`);
  // 73차: 그래프 묶음 = 고리·숫자 줄 밑, 패널 폭 전체
  const [km, side, dc] = [await rect(page, '.stage > .top .kpi-main'), await rect(page, '.stage > .top .kpi-side'), await rect(page, '.stage > .top .daily-chart')];
  assert.ok(dc.t >= side.b && dc.w >= km.w - 40 - 1, `그래프 밑·폭 ${JSON.stringify([km, side, dc])}`);
  assert.equal(await lg.isVisible(), false, '지도 끄면 손잡이 없음');
  assert.ok(Math.abs((await rect(page, '.drawer > .today')).b - (await rect(page, '.drawer-tabs')).t) <= 1);
  // 움직임 줄이기 → 켤 때 바로(움직임 0)
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator('.stage > .map-dock').getByRole('button', { name: '지도 펼치기' }).click();
  assert.equal(await ours(), 0, '움직임 줄이기 = 바로');
  await bndPaths(page);
  assert.equal(await page.locator('.stage.morphing').count(), 0);
});

// Amendment 1: 지도 확대·축소는 Ctrl(⌘) + 휠만 — 그냥 휠은 페이지를 내리고, 지도 위에서 굴리면 안내 한 줄
scenario('b60_map_zoom_ctrl_wheel_only', async (page) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page, '배준호', '0000');
  await bndPaths(page);
  const zoom = () => page.evaluate(() => document.querySelector('.map-canvas').__lmap.getZoom());
  await page.waitForFunction(() => !document.querySelector('.map-canvas').__lmap._animatingZoom);
  await page.waitForTimeout(400);
  const z0 = await zoom();
  await page.mouse.move(700, 450);
  await page.mouse.wheel(0, -300);
  await page.locator('.map-wheel-hint.on').waitFor();
  await page.waitForTimeout(400);
  assert.equal(await zoom(), z0, '그냥 휠 = 지도 그대로');
  await page.locator('.map-wheel-hint:not(.on)').waitFor({ state: 'attached', timeout: 3000 }); // 1.2초 뒤 사라짐
  await page.evaluate(() => scrollTo(0, 0));
  await page.mouse.move(700, 450);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -300);
  await page.keyboard.up('Control');
  await page.waitForFunction((z) => document.querySelector('.map-canvas').__lmap.getZoom() > z, z0);
  // + − 단추는 그대로
  const z1 = await zoom();
  await page.waitForFunction(() => !document.querySelector('.map-canvas').__lmap._animatingZoom);
  await page.locator('.leaflet-control-zoom-out').click();
  await page.waitForFunction((z) => document.querySelector('.map-canvas').__lmap.getZoom() < z, z1);
});

// Amendment 3: 관리자 선 색 저장 실패 = 서버 이유를 대화상자로(줄 글만 바뀌고 넘어가지 않게), 지도는 원래 값으로
scenario('b60_stroke_save_failure_modal', async (page) => {
  const token = await adminLogin(page.request);
  await page.setViewportSize({ width: 1440, height: 900 });
  await loginAt(page, `${BASE}?fail=map_stroke_set`, '배준호', '0000');
  await bndPaths(page);
  await waitStatusStroke(page);
  const row = await strokeRow(page);
  await row.getByRole('button', { name: '선 색 빨강', exact: true }).click();
  const text = await closeNotice(page, '바운더리 선 색을 저장하지 못했습니다');
  assert.ok(text.length > 0, '이유 글');
  await waitStatusStroke(page); // 되돌림
  assert.equal(await page.locator('.map-stroke-msg').textContent(), '저장하지 못했습니다');
  assert.deepEqual((await apiCall(page.request, 'map_settings', {}, token)).map_stroke, {});
});

// Amendment 2: 재분배 [수동 배분] — 김봉근 진행예정 2개를 목록에서 골라 이광수에게 → 적용 → 담당자 바뀜 → 되돌리기 → 원래대로. 진행중을 고르면 경고 줄.
// 65차: 총 연장 오른쪽 일일 조사 연장 그래프 — x = 조사기간 모든 날(14일), 막대 = 그날 조사자 합, 휴무 칸 음영, 툴팁 km 2자리,
// 막대 누르기 → 조사자별 진행 현황 날짜. [전체] 탭도 같은 그래프(all:true). 첫 그리기 뒤에 daily_totals로 받는다.
scenario('b65_daily_chart_bars_tooltip_pick', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  const before = await apiCall(page.request, 'dashboard', { city_id: cityId, polygons: false }, token);
  const from = shiftDay(today, -9);
  const to = shiftDay(today, 4);
  const d1 = shiftDay(today, -6);
  await setPeriod(page.request, token, cityId, from, to);
  try {
    await apiCall(page.request, '__test_add_daily_done', { city_id: cityId, day: d1, name: '김봉근', done_m: 9999, done_boundaries: 1, main_m: 380, rk4_m: 1770, alley_m: 2190 });
    await apiCall(page.request, '__test_add_daily_done', { city_id: cityId, day: d1, name: '배준호', done_m: 0, done_boundaries: 0, main_m: 0, rk4_m: 0, alley_m: 0 });
    const totals = ((r) => r.days ?? r)(await apiCall(page.request, 'daily_totals', { city_id: cityId, from, to }, token));
    assert.deepEqual(totals.find((t) => t.day === d1), { day: d1, main_m: 380, rk4_m: 1770, alley_m: 2190, done_m: 4340 });
    const fetched = page.waitForRequest((r) => r.url().endsWith('/api') && r.postDataJSON()?.action === 'daily_totals');
    await login(page, '김봉근', '1111');
    assert.deepEqual((await fetched).postDataJSON(), { city_id: cityId, from, to, action: 'daily_totals' });
    const chart = page.locator('.top .kpi-main .daily-chart');
    await chart.locator('.dc-bar').first().waitFor();
    // 총 연장(kpi-side) 오른쪽 — 60차: 왼쪽 떠 있는 패널이 좁으면 그 밑 한 줄(겹치지 않게)
    const [side, box] = [await page.locator('.top .kpi-side').boundingBox(), await chart.boundingBox()];
    assert.ok(box.x >= side.x + side.width || box.y >= side.y + side.height, '그래프가 총 연장 오른쪽(또는 밑)');
    assert.equal(await chart.locator('.dc-svg').getAttribute('data-days'), '14');
    const want = totals.filter((t) => t.day <= today && t.done_m > 0).map((t) => t.day);
    assert.deepEqual(await chart.locator('.dc-bar').evaluateAll((bs) => bs.map((b) => b.dataset.day)), want);
    const offDays = Array.from({ length: 14 }, (_, i) => shiftDay(from, i)).filter((d) => isOffDay(d, holidaysOf(before)));
    assert.equal(await chart.locator('.dc-off').count(), offDays.length);
    assert.equal(await chart.locator('.dc-today').count(), 1);
    assert.equal(await chart.locator('.dc-x.on').textContent(), mmdd(today));
    await chart.locator('.dc-target-lab', { hasText: /^목표 일 평균 [\d,.]+ km$/ }).waitFor();

    await chart.locator(`.dc-bar[data-day="${d1}"]`).hover();
    const tip = await chart.locator('.dc-tip').innerText();
    assert.ok(tip.startsWith(`${mmdd(d1)} · 4.34 km (메인 0.38 · RK4 1.77 · 골목 2.19)`), tip);

    await chart.locator(`.dc-bar[data-day="${d1}"]`).click();
    const sec = page.locator('.done-today');
    assert.equal(await sec.locator('#done-date').inputValue(), d1);
    await sec.getByRole('heading', { name: new RegExp(`^일일 조사 연장 \\(${md(d1)}`) }).waitFor();
    await sec.locator('.done-day-total', { hasText: '4.34 km' }).waitFor();
    await shots(page, 'b65-daily-chart');

    // 67차: dashboard:refresh = 강제 새로고침 → 그래프도 한 번 다시 받는다(60초 폴링은 last_run이 그대로면 안 부른다). 60초 새로고침과 같은 경로 — 받아 둔 값으로 바로 그린다(last_run이 그대로면 다시 안 부른다)
    let again = 0;
    const bodies = [];
    page.on('request', (r) => { if (r.url().endsWith('/api')) bodies.push(jsonBody(r)); });
    await page.evaluate(() => document.dispatchEvent(new CustomEvent('dashboard:refresh')));
    await page.waitForTimeout(500);
    await chart.locator(`.dc-bar[data-day="${d1}"]`).waitFor();
    assert.ok(bodies.filter((b) => b.action === 'daily_totals').length <= 1);

    // [전체] 탭(관리자) — 모든 도시 합, all:true
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.evaluate(() => localStorage.clear());
    await login(page, '배준호', '0000');
    await page.locator('nav.tabs .tab-all').click();
    const ovChart = page.locator('.ov-kpi .kpi-main .daily-chart');
    await ovChart.locator(`.dc-bar[data-day="${d1}"]`).waitFor();
    assert.ok(bodies.some((b) => b.action === 'daily_totals' && b.all === true && !('city_id' in b)));
    await ovChart.locator(`.dc-bar[data-day="${d1}"]`).hover();
    assert.match(await ovChart.locator('.dc-tip').innerText(), new RegExp(`^${mmdd(d1)} · [\\d,.]+ km`));
    await shots(page, 'b65-daily-chart-all');
  } finally {
    await setPeriod(page.request, token, cityId, before.period_from, before.period_to);
  }
});

// 70차: daily_done이 없는 도시(리야드 1차·2차처럼 시트·수동 완료) — 그래프는 바운더리 완료일 × 연장, 머리에 '완료일 기준'.
scenario('b70_daily_chart_by_end_date', async (page) => {
  const token = await adminLogin(page.request);
  const { today } = await cityIdAndToday(page.request, token);
  const cityId = await newCity(page.request, token, `완료일그래프${Date.now() % 100000}`);
  const from = shiftDay(today, -9);
  const [d1, d2] = [shiftDay(today, -6), shiftDay(today, -2)];
  await setPeriod(page.request, token, cityId, from, shiftDay(today, 4));
  const sq = (x) => [[[x, 0], [x + 1, 0], [x + 1, 1], [x, 1], [x, 0]]];
  const rows = [{ bid: 'E1', len: 1200, end: d1 }, { bid: 'E2', len: 800, end: d1 }, { bid: 'E3', len: 500, end: d2 }, { bid: 'E4', len: 900, end: null }];
  await apiCall(page.request, 'boundaries_upsert', { city_id: cityId, rows: rows.map((r, i) => ({ bid: r.bid, polygon: sq(i), link_count: 0, length_m: r.len })) }, token);
  for (const r of rows.filter((r) => r.end)) {
    await setDates(page.request, token, cityId, r.bid, 'end', r.end);
    await setManualDone(page.request, token, cityId, r.bid, true);
  }
  const res = await apiCall(page.request, 'daily_totals', { city_id: cityId, from, to: shiftDay(today, 4) }, token);
  assert.deepEqual(res.days.map((d) => [d.day, d.done_m]), [[d1, 2000], [d2, 500]]);
  assert.equal(res.end_cities.length, 1);
  await login(page, '배준호', '0000');
  await page.goto(`${BASE}#city=${cityId}`);
  await page.reload();
  const chart = page.locator('.top .kpi-main .daily-chart');
  await chart.locator('.dc-bar').first().waitFor();
  assert.deepEqual(await chart.locator('.dc-bar').evaluateAll((bs) => bs.map((b) => b.dataset.day)), [d1, d2]);
  assert.equal(await chart.locator('.dc-head .dc-mode').innerText(), '완료일 기준');
  await chart.locator(`.dc-bar[data-day="${d1}"]`).hover();
  assert.ok((await chart.locator('.dc-tip').innerText()).startsWith(`${mmdd(d1)} · 2.00 km`));
  await shots(page, 'b70-daily-chart-end');
});

// 71차: 계획 그래프(위, 조사기간 끝까지) + 일일 조사 완료(밑, 오늘까지). 계획이 없으면 빈 칸 + [계획표 올리기] → CSV 고르기 → 칸 짐작 →
// [저장] → 확인 → plan_set. 기간 밖 날·합계 줄은 건너뛰고, 계획이 생기면 목표 점선은 빠진다. 한쪽에 올리면 다른 쪽 같은 날도 칠한다.
scenario('b71_plan_chart_upload', async (page) => {
  const token = await adminLogin(page.request);
  const { today } = await cityIdAndToday(page.request, token);
  const cityId = await newCity(page.request, token, `계획그래프${Date.now() % 100000}`);
  const from = shiftDay(today, -5);
  const to = shiftDay(today, 8);
  const d1 = shiftDay(today, -2);
  await setPeriod(page.request, token, cityId, from, to);
  await apiCall(page.request, '__test_add_daily_done', { city_id: cityId, day: d1, name: '김봉근', done_m: 2500, done_boundaries: 1, main_m: 0, rk4_m: 0, alley_m: 2500 });
  await apiCall(page.request, 'boundaries_upsert', { city_id: cityId, rows: [{ bid: 'P1', polygon: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]], link_count: 0, length_m: 50000 }] }, token);
  await login(page, '배준호', '0000');
  await page.goto(`${BASE}#city=${cityId}`);
  await page.reload();
  const chart = page.locator('.top .kpi-main .daily-chart');
  await chart.locator('.dc-empty', { hasText: '계획표가 없습니다' }).waitFor();
  await chart.locator('.dc-target').waitFor({ state: 'attached' }); // 계획 없으면 목표 점선
  await chart.locator('.dc-empty').getByRole('button', { name: '계획표 올리기' }).click();

  const dlg = page.locator('dialog.plan-up');
  const days = Array.from({ length: 14 }, (_, i) => shiftDay(from, i));
  const csv = ['일자,계획 연장(m)', ...days.map((d, i) => `${d},${1000 + i * 100}`), `${shiftDay(to, 5)},999`, '합계,99999', ''].join('\r\n');
  await dlg.locator('#plan-up-file').setInputFiles({ name: 'plan.csv', mimeType: 'text/csv', buffer: Buffer.from(`﻿${csv}`) });
  await dlg.locator('#plan-up-date').waitFor();
  assert.equal(await dlg.locator('#plan-up-date').inputValue(), '0');
  assert.equal(await dlg.locator('#plan-up-km').inputValue(), '1');
  assert.equal(await dlg.locator('#plan-up-unit').inputValue(), 'm');
  const line = await dlg.locator('.imp-line').last().innerText();
  assert.ok(line.startsWith('14일 · 합 23.10 km') && line.includes('조사기간 밖 1일 건너뜀') && line.includes('읽지 못한 줄 1개 건너뜀'), line);
  await shots(page, 'b71-plan-upload');
  await dlg.getByRole('button', { name: '저장' }).click();
  await page.locator('dialog.ask-both').getByRole('button', { name: '바꾸기' }).click();
  await dlg.waitFor({ state: 'detached' });

  const plan = await apiCall(page.request, 'plan_get', { city_id: cityId }, token);
  assert.equal(plan.length, 14);
  assert.deepEqual(plan[0], { day: from, plan_m: 1000 });
  // 화면이 바로 새로(67차 WRITE_ACTIONS) — 80차: 그래프 하나(계획 대비 누적) · 나누지 않은 CSV 계획 = 선 하나 ·
  // 누적 조사 막대 = d1부터 오늘까지(2.5 km 그대로 이어짐) · 목표 점선 없음
  await chart.locator('.dc-svg.dc-cum .dc-line-total').waitFor();
  assert.deepEqual(await chart.locator('.dc-svg').evaluateAll((ss) => ss.map((s) => s.dataset.days)), ['14']);
  assert.equal(await chart.locator('.dc-line-main, .dc-line-alley').count(), 0);
  // 84차: 골목 막대 = 완료된 골목 바운더리 연장 — GPS 골목 실적(d1 2.5 km)만 있고 완료가 없으니 막대 없음
  assert.equal(await chart.locator('.dc-cbar').count(), 0);
  assert.equal(await chart.locator('.dc-target').count(), 0);
  assert.equal(await chart.locator('.dc-head:not([hidden]) .dc-title').innerText(), '계획 대비 누적');
  await chart.locator('.dc-head').getByRole('button', { name: '계획표 바꾸기' }).waitFor();
  const d3 = shiftDay(today, 3);
  // d3 = 칸 8(기간 첫날 = today-5) — SVG 좌표(PAD.l 32 · PAD.r 8)로 칸 가운데를 가리킨다
  await chart.locator('.dc-svg').scrollIntoViewIfNeeded();
  const at3 = await chart.locator('.dc-svg').evaluate((s) => { const W = s.viewBox.baseVal.width; const r = s.getBoundingClientRect(); const cw = (W - 40) / Number(s.dataset.days); return { x: r.left + (32 + 8.5 * cw) * (r.width / W), y: r.top + r.height / 2 }; });
  await page.mouse.move(at3.x, at3.y);
  const tip = await chart.locator('.dc-tip').first().innerText();
  // 기간 첫날~d3(9일) 계획 누적 = 1000+…+1800 m = 12.60 km = 23.10 km 중 54.5%(83차 y = %), 미래라 조사 없음
  assert.ok(tip.startsWith(`${mmdd(d3)} · 계획 54.5% (12.60 km)`) && !tip.includes('조사'), tip);
  assert.equal(await chart.locator('.dc-y').first().textContent(), '0%');
  await shots(page, 'b71-plan-chart');
});

// 78차: N1 일정표(누적) — 도시 이름 시트를 스스로 골라 B 날짜 · C 메인 누적 · G 골목 누적으로 읽는다(칸 고르기 없음).
// 하루 계획 = 두 누적 합이 그날 늘어난 만큼, 기간 밖 첫날은 누적만 따라감 → [저장] → plan_get 값.
scenario('b78_plan_cumulative_upload', async (page) => {
  const { makeXlsx } = await import('../../web/js/lib/xlsxmake.helper.js');
  const token = await adminLogin(page.request);
  const { today } = await cityIdAndToday(page.request, token);
  const name = `누적계획${Date.now() % 100000}`;
  const cityId = await newCity(page.request, token, name);
  const from = shiftDay(today, -1);
  await setPeriod(page.request, token, cityId, from, shiftDay(today, 10));
  await apiCall(page.request, 'boundaries_upsert', { city_id: cityId, rows: [{ bid: 'C1', polygon: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]], link_count: 0, length_m: 5000 }] }, token);
  const serial = (d) => (Date.parse(`${d}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / 86_400_000;
  const head = [[], ['', `N1 Road Survey 계획 및 현황(${name})`], [], ['', '구분', 'N1 Road Survey'], ['', '', 'Main Road', '', '', '', 'Minor road'],
    ['', '', 'Planed\n(kms)', 'Completed\n(kms)', '증감', 'Ratio\n(%)', 'Planed\n(kms)']];
  // 기간 전날(밖) 골목 10 → from 골목 20 → +1 메인 5·골목 30 → +2 그대로
  const data = [[shiftDay(from, -1), '', 10], [from, '', 20], [shiftDay(from, 1), 5, 30], [shiftDay(from, 2), 5, 30]].map(([d, m, a]) => ['', serial(d), m, '', '', '', a]);
  const xlsx = await makeXlsx([{ name: '다른도시', rows: [['x']] }, { name, rows: [...head, ...data] }]);
  // 83차: 조사 하루(메인 2 km = 메인 계획 5 km의 40% · 골목 6 km = 기간 안 골목 계획 20 km의 30% — 기간 밖 첫날 10 km는 계획에 안 들어감) — 막대 둘이 나란히
  await apiCall(page.request, '__test_add_daily_done', { city_id: cityId, day: from, name: '김봉근', done_m: 8000, done_boundaries: 1, main_m: 2000, rk4_m: 0, alley_m: 6000 });
  await login(page, '배준호', '0000');
  await page.goto(`${BASE}#city=${cityId}`);
  await page.reload();
  const chart = page.locator('.top .kpi-main .daily-chart');
  await chart.locator('.dc-empty').getByRole('button', { name: '계획표 올리기' }).click();
  const dlg = page.locator('dialog.plan-up');
  await dlg.locator('#plan-up-file').setInputFiles({ name: 'n1.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(xlsx) });
  await dlg.locator('.plan-up-how').waitFor();
  assert.ok((await dlg.locator('.plan-up-how').innerText()).includes('B 날짜 · C 메인도로 누적 · G 골목길 누적'));
  assert.equal(await dlg.locator('#plan-up-sheet').inputValue(), '1', '도시 이름 시트');
  assert.equal(await dlg.locator('#plan-up-date').count(), 0, '칸 고르기 없음');
  const line = await dlg.locator('.imp-line').last().innerText();
  assert.ok(line.startsWith('3일 · 합 25.00 km (메인도로 5.00 · 골목길 30.00 km 누적)') && line.includes('조사기간 밖 1일 건너뜀'), line);
  await shots(page, 'b78-plan-cumulative');
  // [칸 직접 고르기] 켜면 71차 칸 고르기, [누적 계획표로 읽기]로 되돌아온다
  await dlg.locator('#plan-up-manual').click(); // 누르면 칸 고르기 화면으로 바뀌어 이 칸은 사라진다(check() 는 쓰지 않음)
  await dlg.locator('#plan-up-date').waitFor();
  await dlg.getByRole('button', { name: '누적 계획표로 읽기' }).click();
  await dlg.locator('.plan-up-how').waitFor();
  await dlg.getByRole('button', { name: '저장' }).click();
  await page.locator('dialog.ask-both').getByRole('button', { name: '바꾸기' }).click();
  await dlg.waitFor({ state: 'detached' });
  const plan = await apiCall(page.request, 'plan_get', { city_id: cityId }, token);
  // 80차: 메인도로·골목길 몫도 저장
  assert.deepEqual(plan, [
    { day: from, plan_m: 10000, main_m: 0, alley_m: 10000 },
    { day: shiftDay(from, 1), plan_m: 15000, main_m: 5000, alley_m: 10000 },
    { day: shiftDay(from, 2), plan_m: 0, main_m: 0, alley_m: 0 },
  ]);
  // 80차: 한 그래프에 메인도로·골목길 계획 선 둘 + 범례
  await chart.locator('.dc-svg.dc-cum .dc-line-main').waitFor();
  assert.equal(await chart.locator('.dc-line-alley').count(), 1);
  assert.deepEqual(await chart.locator('.dc-legend .dc-lg').allTextContents(), ['메인도로 계획', '골목길 계획', '메인도로 조사', '골목길 조사']);
  // 84차: y = 10%마다, 날짜 글자 날마다(기간 12일), 골목 막대 = 완료된 골목 바운더리 연장(GPS 골목 6 km는 안 셈)
  assert.deepEqual((await chart.locator('.dc-y').allTextContents()).slice(0, 3), ['0%', '10%', '20%']);
  assert.equal(await chart.locator('.dc-xr').count(), 12);
  await chart.locator(`.dc-cbar-main[data-day="${from}"]`).waitFor();
  assert.equal(await chart.locator('.dc-cbar-alley').count(), 0, '완료된 골목 바운더리 없음 → 골목 막대 없음');
  // C1(5 km) 완료 → 오늘 칸 골목 막대 = 5 ÷ 기간 안 골목 계획 20 km = 25%, 메인 40% — 같은 칸 나란히
  await page.locator('.list tbody tr[data-bid="C1"] select.row-status').selectOption('완료');
  await chart.locator(`.dc-cbar-alley[data-day="${today}"]`).waitFor();
  // 완료로 바꾸면 화면을 새로 그린다 — 같은 그래프 안에서 두 막대를 한 번에 잰다(따로 재면 사이에 옛 그래프가 떨어져 null)
  const geo = await page.waitForFunction((d) => {
    const svg = document.querySelector('.top .kpi-main .daily-chart .dc-svg.dc-cum');
    const [m, a] = ['main', 'alley'].map((k) => svg?.querySelector(`.dc-cbar-${k}[data-day="${d}"]`)?.getBoundingClientRect());
    return m && a ? { mh: m.height, ah: a.height, mr: m.right, al: a.left } : null;
  }, today).then((h) => h.jsonValue());
  assert.ok(Math.abs(geo.mh / geo.ah - 40 / 25) < 0.05 && geo.mr <= geo.al + 1, JSON.stringify(geo));
  // 86차: 진행률 상태 줄(완료·진행중·진행예정)은 그래프 칸 맨 위 — 그래프보다 위에
  const above = await page.evaluate(() => {
    const c = document.querySelector('.top .kpi-main .daily-chart');
    const ss = c?.querySelector(':scope > .status-share')?.getBoundingClientRect();
    const sv = c?.querySelector('.dc-svg')?.getBoundingClientRect();
    return ss && sv ? ss.bottom <= sv.top : 'missing';
  });
  assert.equal(above, true);
  await shots(page, 'b84-cumulative-alley-done');
  await shots(page, 'b80-cumulative-chart');
});

// 76차: [구역 자동 배분] → [투입 계획표 올리기] → 진짜 xlsx(제다 모양) 고르기 → 미리보기(칸 칠함, 없는 이름 건너뜀) → [저장] → 확인 →
// 대화상자가 계획표를 다시 받아 "투입 계획표 기준"(기본 켬) — 골목길 미리보기 근무일·몫이 계획표를 따른다 · 확정 params에 schedule.
scenario('b76_work_schedule_upload_assign', async (page) => {
  const { makeXlsx } = await import('../../web/js/lib/xlsxmake.helper.js');
  const token = await adminLogin(page.request);
  const { today } = await cityIdAndToday(page.request, token);
  const cityId = await newCity(page.request, token, `투입계획${Date.now() % 100000}`);
  await setPeriod(page.request, token, cityId, today, shiftDay(today, 30));
  const cell = (c) => [[[c * 0.01, 0], [c * 0.01 + 0.009, 0], [c * 0.01 + 0.009, 0.009], [c * 0.01, 0.009], [c * 0.01, 0]]];
  await apiCall(page.request, 'boundaries_upsert', { city_id: cityId, rows: Array.from({ length: 12 }, (_, c) => ({ bid: `WS_${c}`, polygon: cell(c), link_count: 0, length_m: 1000 })) }, token);
  const days = Array.from({ length: 8 }, (_, i) => shiftDay(today, i + 1));
  const serial = (d) => (Date.parse(`${d}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / 86_400_000;
  const grid = [
    ['', ...days.map(serial)],
    ['김봉근', ...days.map(() => '골목길')],
    ['이광수', ...days.map((_, i) => (i < 4 ? (i === 0 ? '제다도착' : '') : '골목길'))], // 중간에 도착 — 골목길 4일
    ['배준호', ...days.map(() => '주요도로')], // 메인도로만 — 골목길 배분에서 빠진다
    ['말릭1', ...days.map(() => '골목길')], // 등록되지 않은 이름
    [],
    ['인원', ...days.map(() => 3)],
  ];
  const xlsx = await makeXlsx([{ name: 'Sheet1', rows: [['합계']] }, { name: '투입', rows: grid }]);

  await login(page, '배준호', '0000');
  await page.goto(`${BASE}#city=${cityId}`);
  await page.reload();
  const dlg = await openAssignDialog(page);
  await dlg.locator('.assign-sched', { hasText: '투입 계획표가 없습니다' }).waitFor();
  await dlg.getByRole('button', { name: '투입 계획표 올리기' }).click();
  const up = page.locator('dialog.wp-up');
  await up.locator('#wp-up-file').setInputFiles({ name: '투입인원.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(xlsx) });
  await up.locator('.wp-grid').waitFor();
  assert.equal(await up.locator('#wp-up-sheet').inputValue(), '1'); // 날짜 7칸 이상인 첫 시트
  assert.equal(await up.locator('.wp-grid tr[data-name="김봉근"] td.wp-alley').count(), 8);
  assert.equal(await up.locator('.wp-grid tr[data-name="배준호"] td.wp-main').count(), 8);
  assert.equal(await up.locator('.wp-grid tr[data-name="이광수"] td.wp-off').count(), 4);
  await up.locator('.wp-warn', { hasText: '등록되지 않은 조사자 — 건너뜀: 말릭1' }).waitFor();
  const line = await up.locator('.imp-line').last().innerText();
  assert.ok(line.startsWith('3명 · 메인도로 8칸 · 골목길 12칸'), line);
  await shots(page, 'b76-work-schedule-upload');
  await up.getByRole('button', { name: '저장' }).click();
  await page.locator('dialog.ask-both').getByRole('button', { name: '바꾸기' }).click();
  await up.waitFor({ state: 'detached' });
  const got = await apiCall(page.request, 'work_schedule_get', { city_id: cityId }, token);
  assert.equal(got.rows.length, 20);
  assert.equal(got.file_name, '투입인원.xlsx');

  // 대화상자가 계획표를 다시 받는다 — 기본 켬, 계획표에 골목길 날이 있는 사람만 포함, 달력은 숨김
  const on = dlg.locator('#assign-sched-on');
  await on.waitFor();
  assert.equal(await on.isChecked(), true);
  await dlg.locator('.assign-sched-info', { hasText: '3명 · 메인도로 8칸 · 골목길 12칸' }).waitFor();
  const rowOf = (n) => dlg.locator('.assign-row', { hasText: n });
  assert.equal(await rowOf('김봉근').locator('.assign-days-count').innerText(), '계획표 8일');
  assert.equal(await rowOf('이광수').locator('.assign-days-count').innerText(), '계획표 4일');
  assert.equal(await rowOf('배준호').locator('.assign-include').isChecked(), false);
  assert.equal(await dlg.locator('.assign-cal').isVisible(), false);
  await shots(page, 'b76-assign-schedule');
  await dlg.getByRole('button', { name: '미리보기' }).click();
  const tbl = dlg.locator('.assign-pin-table');
  await tbl.waitFor();
  assert.deepEqual((await tbl.locator('tbody tr').evaluateAll((ts) => ts.map((t) => t.dataset.name))).sort(), ['김봉근', '이광수']);
  const cells = async (n) => (await tbl.locator(`tr[data-name="${n}"] td`).allInnerTexts()).slice(3, 5);
  assert.deepEqual(await cells('김봉근'), ['8.00 km', '8일']); // 12 km × 8/12
  assert.deepEqual(await cells('이광수'), ['4.00 km', '4일']);
  await dlg.getByRole('button', { name: '확정' }).click();
  await dlg.waitFor({ state: 'detached' });
  const dash = await apiCall(page.request, 'dashboard', { city_id: cityId }, token);
  assert.equal(dash.last_assign.alley.schedule, true);
  assert.match(dash.last_assign.alley.schedule_rev, /^[0-9a-f]{8}$/);
  const plan = await apiCall(page.request, 'assign_plan', { city_id: cityId, kind: 'alley' }, token);
  assert.deepEqual(plan.alley.flatMap((w) => w.people.filter((p) => p.name === '이광수').flatMap((p) => p.dates)), days.slice(4));
});

// 109차(사용자 11-24 「투입 계획표에 없는 조사자가 있고 체크를 하면 날짜를 정할 수 있게 — 기존 달력처럼」): 계획표에 김봉근·배준호만 —
// 이광수는 계획표에 없음 → 처음엔 빠짐·달력 숨김, 체크하면 그 줄에 구간·요일 + 달력(고르기 버튼엔 이광수만), 미리보기에 손으로 정한 날로 들어간다.
scenario('b109_unscheduled_person_gets_calendar', async (page) => {
  const { makeXlsx } = await import('../../web/js/lib/xlsxmake.helper.js');
  const token = await adminLogin(page.request);
  const { today } = await cityIdAndToday(page.request, token);
  const cityId = await newCity(page.request, token, `계획밖${Date.now() % 100000}`);
  await setPeriod(page.request, token, cityId, today, shiftDay(today, 30));
  const cell = (c) => [[[c * 0.01, 0], [c * 0.01 + 0.009, 0], [c * 0.01 + 0.009, 0.009], [c * 0.01, 0.009], [c * 0.01, 0]]];
  await apiCall(page.request, 'boundaries_upsert', { city_id: cityId, rows: Array.from({ length: 12 }, (_, c) => ({ bid: `UN_${c}`, polygon: cell(c), link_count: 0, length_m: 1000 })) }, token);
  const days = Array.from({ length: 8 }, (_, i) => shiftDay(today, i + 1));
  const serial = (d) => (Date.parse(`${d}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / 86_400_000;
  const grid = [['', ...days.map(serial)], ['김봉근', ...days.map(() => '골목길')], ['배준호', ...days.map(() => '주요도로')], [], ['인원', ...days.map(() => 2)]];
  const xlsx = await makeXlsx([{ name: '투입', rows: grid }]);

  await login(page, '배준호', '0000');
  await page.goto(`${BASE}#city=${cityId}`);
  await page.reload();
  const dlg = await openAssignDialog(page);
  await dlg.getByRole('button', { name: '투입 계획표 올리기' }).click();
  const up = page.locator('dialog.wp-up');
  await up.locator('#wp-up-file').setInputFiles({ name: '계획.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(xlsx) });
  await up.locator('.wp-grid').waitFor();
  await up.getByRole('button', { name: '저장' }).click();
  await page.locator('dialog.ask-both').getByRole('button', { name: '바꾸기' }).click({ timeout: 3000 }).catch(() => {}); // 새 도시라 안 뜰 수 있음
  await up.waitFor({ state: 'detached' });

  const on = dlg.locator('#assign-sched-on');
  await on.waitFor();
  assert.equal(await on.isChecked(), true, 'sched on');
  const rowOf = (n) => dlg.locator('.assign-row', { hasText: n });
  const lee = rowOf('이광수');
  assert.equal(await lee.locator('.assign-include').isChecked(), false, 'lee unchecked'); // 계획표에 없음 → 처음엔 빠짐
  assert.equal(await dlg.locator('.assign-cal').isVisible(), false, 'cal hidden');
  assert.equal(await lee.locator('.assign-ranges').isVisible(), false, 'lee ranges hidden');
  await lee.locator('.assign-include').check();
  await dlg.locator('.assign-cal').waitFor(); // 달력이 보인다
  await lee.locator('.assign-ranges').waitFor(); // 그 줄에 구간
  await lee.locator('.assign-weekdays').waitFor(); // 제외 요일
  assert.deepEqual(await dlg.locator('.rangecal-person').allInnerTexts(), ['이광수']); // 고르기 버튼엔 계획표 밖 사람만
  assert.equal(await rowOf('김봉근').locator('.assign-ranges').isVisible(), false, 'kim ranges hidden'); // 계획표에 있는 사람은 그대로
  assert.match(await rowOf('김봉근').locator('.assign-days-count').innerText(), /^계획표 /);
  assert.match(await lee.locator('.assign-days-count').innerText(), /^\d+일$/); // 손으로 정한 기간의 근무일 수
  await dlg.getByRole('button', { name: '미리보기' }).click();
  const tbl = dlg.locator('.assign-pin-table');
  await tbl.waitFor();
  assert.deepEqual((await tbl.locator('tbody tr').evaluateAll((ts) => ts.map((t) => t.dataset.name))).sort(), ['김봉근', '이광수']);
  await dlg.getByRole('button', { name: '닫기' }).click();
  await dlg.waitFor({ state: 'detached' });
});

scenario('b60_reassign_manual_mode_apply_undo', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await excludeSeedBoundaries(page.request, token, cityId);
  const sq = (x) => [[[x, 0], [x + 1, 0], [x + 1, 1], [x, 1], [x, 0]]];
  await apiCall(page.request, 'boundaries_upsert', { city_id: cityId, rows: R61.map((r) => ({ bid: r.bid, polygon: sq(r.x), link_count: 0, length_m: r.len })) }, token);
  for (const r of R61) {
    await setAssignee(page.request, token, cityId, r.bid, r.name);
    if (r.done) await setManualDone(page.request, token, cityId, r.bid, true);
  }
  const assignees = async () => Object.fromEntries((await apiCall(page.request, 'dashboard', { city_id: cityId, polygons: false }, token)).boundaries
    .filter((b) => b.bid.startsWith('R61_')).map((b) => [b.bid, b.assignee]));
  try {
    await login(page, '배준호', '0000');
    await page.locator('.done-today').getByRole('button', { name: '재분배' }).click();
    const dlg = page.locator('dialog.reassign-dlg');
    await dlg.waitFor();
    const modes = dlg.getByRole('group', { name: '재분배 방법' });
    assert.equal(await modes.getByRole('button', { name: '자동 계산' }).getAttribute('aria-pressed'), 'true');
    await modes.getByRole('button', { name: '수동 배분' }).click();
    assert.equal(await modes.getByRole('button', { name: '수동 배분' }).getAttribute('aria-pressed'), 'true');
    assert.equal(await dlg.locator('.reassign-people').isHidden(), true); // 참여 조사자 체크는 자동 계산용
    await dlg.getByLabel('지금 조사자').selectOption('김봉근');
    await dlg.getByLabel('상태').selectOption('진행중'); // 진행중은 경고와 함께
    await dlg.locator('.reassign-warn').waitFor();
    await dlg.getByLabel('상태').selectOption('진행예정');
    assert.equal(await dlg.locator('.reassign-warn').count(), 0);
    const pick = ['R61_S1', 'R61_S2'];
    for (const bid of pick) await dlg.getByLabel(`${bid} 고르기`).check();
    await dlg.getByLabel('받을 조사자').selectOption('이광수');
    await dlg.getByRole('button', { name: '목록에 추가' }).click();
    const rows = dlg.locator('.reassign-moves tbody tr');
    await rows.nth(1).waitFor();
    assert.deepEqual(await rows.evaluateAll((trs) => trs.map((tr) => [tr.dataset.bid, tr.cells[3].innerText, tr.querySelector('select').value])), pick.map((b) => [b, '김봉근', '이광수']));
    await dlg.locator('.reassign-sum tbody tr[data-name="이광수"]').waitFor();
    await dlg.getByRole('button', { name: '적용 (2개)' }).click();
    await page.locator('dialog[aria-label="바운더리 2개의 담당자를 바꿀까요?"]').getByRole('button', { name: '바꾸기' }).click();
    const done = page.locator('dialog.notice[aria-label="바운더리 2개 담당자를 바꿨습니다"]');
    await done.waitFor();
    const after = await assignees();
    for (const bid of pick) assert.equal(after[bid], '이광수', bid);
    for (const r of R61.filter((x) => !pick.includes(x.bid))) assert.equal(after[r.bid], r.name, r.bid);
    await done.getByRole('button', { name: '되돌리기' }).click();
    assert.equal(await closeNotice(page, '되돌렸습니다'), '2개 되돌렸습니다');
    const back = await assignees();
    for (const r of R61) assert.equal(back[r.bid], r.name, r.bid);
  } finally {
    await apiCall(page.request, 'boundaries_delete', { city_id: cityId, bids: R61.map((r) => r.bid) }, token);
  }
});

// 68차: 재분배 창 — 처음 열 때 미리 보기(옮길 줄)가 바로 · 오른쪽 지도(옮길 바운더리 = 받을 사람 색 굵게) · [수동 배분]에서 지도 누르기 = 목록 체크 · 폰은 지도 접힘
// 108차(사용자 11-24 「자동배분 후 조사자별 바운더리도 지도로 확인」): 메인 지도 [조사자별 색] — 켜면 범례에 조사자 이름·수, 끄면 숨김
scenario('b108_map_person_colors_toggle', async (page) => {
  await login(page, '배준호', '0000');
  const tools = await mapTools(page);
  const btn = tools.getByRole('button', { name: '조사자별 색' });
  await btn.waitFor();
  assert.equal(await btn.getAttribute('aria-pressed'), 'false');
  const legend = page.locator('.map-legend-person');
  assert.equal(await legend.isHidden(), true);
  await btn.click();
  assert.equal(await btn.getAttribute('aria-pressed'), 'true');
  await legend.waitFor();
  assert.ok((await legend.locator('.map-legend-item').count()) >= 1); // 조사자마다 한 줄
  assert.match(await legend.innerText(), /\d/); // 이름 옆 바운더리 수
  await btn.click();
  await legend.waitFor({ state: 'hidden' });
});

scenario('b68_reassign_initial_preview_and_map', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  await excludeSeedBoundaries(page.request, token, cityId);
  const sq = (x) => [[[x, 0], [x + 1, 0], [x + 1, 1], [x, 1], [x, 0]]];
  await apiCall(page.request, 'boundaries_upsert', { city_id: cityId, rows: R61.map((r) => ({ bid: r.bid, polygon: sq(r.x), link_count: 0, length_m: r.len })) }, token);
  for (const r of R61) {
    await setAssignee(page.request, token, cityId, r.bid, r.name);
    if (r.done) await setManualDone(page.request, token, cityId, r.bid, true);
  }
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await login(page, '배준호', '0000');
    const open = async () => {
      await page.locator('.done-today').getByRole('button', { name: '재분배' }).click();
      const dlg = page.locator('dialog.reassign-dlg');
      await dlg.waitFor();
      return dlg;
    };
    const dlg = await open();
    const rows = dlg.locator('.reassign-moves tbody tr');
    const bidsNow = () => rows.evaluateAll((trs) => trs.map((tr) => [tr.dataset.bid, tr.querySelector('select').value]));
    await rows.first().waitFor({ timeout: 3000 }); // 누르지 않아도 바로
    const first = await bidsNow();
    assert.ok(first.length >= 1, JSON.stringify(first));
    assert.equal(await dlg.locator('.reassign-sum').count(), 1);
    // 오른쪽 지도: 펼친 채, 옮길 바운더리는 굵게(받을 사람 색), 나머지는 상태 색
    assert.equal(await dlg.locator('details.reassign-mapbox').evaluate((d) => d.open), true);
    const path = (bid) => dlg.locator(`.reassign-map path[data-bid="${bid}"]`);
    await path('R61_F1').waitFor();
    const box = await dlg.locator('.reassign-layout').evaluate((g) => [...g.children].map((c) => Math.round(c.getBoundingClientRect().left)));
    assert.ok(box[1] > box[0] + 200, `두 칸: ${box}`);
    for (const [bid] of first) assert.equal(await path(bid).getAttribute('stroke-width'), '3', bid);
    assert.notEqual(await path('R61_F1').getAttribute('stroke-width'), '3');
    // 왕복해도 같다
    const modes = dlg.getByRole('group', { name: '재분배 방법' });
    await modes.getByRole('button', { name: '수동 배분' }).click();
    await modes.getByRole('button', { name: '자동 계산' }).click();
    await rows.first().waitFor();
    assert.deepEqual(await bidsNow(), first);
    // [수동 배분]: 지도 누르기 = 목록 체크 켜고 끄기, 목록 밖은 알림
    await modes.getByRole('button', { name: '수동 배분' }).click();
    await dlg.getByLabel('지금 조사자').selectOption('김봉근');
    const pick = dlg.getByLabel('R61_S1 고르기');
    assert.equal(await pick.isChecked(), false);
    await path('R61_S1').click();
    assert.equal(await pick.isChecked(), true);
    assert.equal(await path('R61_S1').getAttribute('stroke-dasharray'), '4 3'); // 고르는 중 = 점선
    await path('R61_S1').click();
    assert.equal(await pick.isChecked(), false);
    await path('R61_F1').click();
    assert.match(await dlg.locator('.dlg-msg').innerText(), /R61_F1 — 지금 고른 조사자·상태 목록에 없는/);
    await pick.check(); // 키보드 길(목록)도 같은 지도 색
    assert.equal(await path('R61_S1').getAttribute('stroke-dasharray'), '4 3');
    await dlg.getByLabel('받을 조사자').selectOption('이광수');
    await dlg.getByRole('button', { name: '목록에 추가' }).click();
    await dlg.locator('.reassign-moves tbody tr[data-bid="R61_S1"]').waitFor();
    assert.equal(await path('R61_S1').getAttribute('stroke-width'), '3');
    await shots(page, 'b68-reassign-map');
    await dlg.getByRole('button', { name: '취소' }).click();
    await dlg.waitFor({ state: 'detached' });
    // 폰: 지도는 아래·접힘(Leaflet 층 없음), 미리 보기는 그대로 바로
    await page.setViewportSize({ width: 390, height: 800 });
    const phone = await open();
    await phone.locator('.reassign-moves tbody tr').first().waitFor({ timeout: 3000 });
    assert.equal(await phone.locator('details.reassign-mapbox').evaluate((d) => d.open), false);
    assert.equal(await phone.locator('.reassign-map path').count(), 0);
    await phone.locator('details.reassign-mapbox > summary').click();
    await phone.locator('.reassign-map path[data-bid="R61_F1"]').waitFor();
    await phone.getByRole('button', { name: '취소' }).click();
  } finally {
    await page.setViewportSize({ width: 1280, height: 720 });
    await apiCall(page.request, 'boundaries_delete', { city_id: cityId, bids: R61.map((r) => r.bid) }, token);
  }
});

// ---- 74차: [사용자 관리] 이름 바꾸기·삭제 ----
// 조사자 이름을 바꾸면 그 사람 바운더리·조사자별 진행 현황이 새로고침 없이 새 이름(67차), 결과 대화상자에 업로더 다시 로그인 안내.
// 지우면 진행예정은 미배정, 완료는 기록으로 이름이 남는다.
scenario('b74_user_rename_delete', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId } = await cityIdAndToday(page.request, token);
  const bids = ['B74_P', 'B74_D'];
  await apiCall(page.request, 'user_save', { name: '개명전', admin: false, is_surveyor: true, active: true, pin: '7474', create: true }, token);
  await addTargetBoundaries(page.request, token, cityId, bids.map((bid) => ({ bid, length_m: 100 })));
  for (const bid of bids) await setAssignee(page.request, token, cityId, bid, '개명전');
  await setManualDone(page.request, token, cityId, 'B74_D', true);
  const assignee = (bid) => page.locator(`#assignee-${bid}`).inputValue();
  const waitAssignee = (bid, v) => page.waitForFunction(([b, want]) => document.querySelector(`#assignee-${b}`)?.value === want, [bid, v]);
  try {
    await login(page, '배준호', '0000');
    await page.locator('#list-search').fill('B74_');
    await waitAssignee('B74_P', '개명전');
    const users = page.locator('dialog.dlg[aria-labelledby="users-title"]');
    await sideClick(page, '사용자 관리');
    const row = users.locator('tbody tr', { hasText: '개명전' });
    await row.waitFor();
    assert.equal(await users.getByRole('button', { name: '배준호 삭제' }).count(), 0, '본인 줄엔 없음');

    // 이름 바꾸기: 같은 이름은 화면이 먼저 막는다 → 새 이름
    await row.getByRole('button', { name: '개명전 이름 바꾸기' }).click();
    const rn = page.locator('dialog.user-rename-dlg');
    await rn.getByLabel('새 이름').fill('김봉근');
    await rn.getByRole('button', { name: '바꾸기' }).click();
    await rn.getByText('이미 있는 이름입니다').waitFor();
    await rn.getByLabel('새 이름').fill('개명후');
    await rn.getByRole('button', { name: '바꾸기' }).click();
    const done = await closeNotice(page, '이름을 바꿨습니다');
    assert.match(done, /개명전 → 개명후/);
    assert.match(done, /업로더에서 새 이름으로 다시 로그인해야 합니다/);
    await users.locator('tbody tr', { hasText: '개명후' }).waitFor();
    assert.equal(await users.locator('tbody tr', { hasText: '개명전' }).count(), 0);
    await shots(page, 'b74-users-manage');
    await users.getByRole('button', { name: '닫기' }).click();
    // 새로고침 없이: 리스트 두 줄 + 조사자별 진행 현황
    await waitAssignee('B74_P', '개명후');
    assert.equal(await assignee('B74_D'), '개명후');
    await page.locator('.done-today .people-table tbody tr', { hasText: '개명후' }).first().waitFor();
    assert.equal(await page.locator('.done-today .people-table tbody tr', { hasText: '개명전' }).count(), 0);
    // 옛 이름으로는 못 들어오고 새 이름으로 들어온다(같은 PIN)
    assert.equal((await apiCall(page.request, 'login', { name: '개명전', pin: '7474' })).token, undefined);
    assert.ok((await apiCall(page.request, 'login', { name: '개명후', pin: '7474' })).token);

    // 삭제: 개수 → 이름을 쳐야 [삭제]
    await sideClick(page, '사용자 관리');
    await users.getByRole('button', { name: '개명후 삭제' }).click();
    const del = page.locator('dialog.user-delete-dlg');
    await del.getByText('배분된 진행예정 바운더리 1개는 미배정으로 돌아갑니다 · 진행중 0개·완료 1개는 기록으로 이름이 남습니다 · 일일 기록과 올린 조사 파일은 그대로 남습니다').waitFor();
    const go = del.getByRole('button', { name: '삭제', exact: true });
    assert.equal(await go.isDisabled(), true);
    await del.getByLabel('확인하려면 이름을 그대로 입력').fill('개명');
    assert.equal(await go.isDisabled(), true);
    await del.getByLabel('확인하려면 이름을 그대로 입력').fill('개명후');
    await go.click();
    assert.match(await closeNotice(page, '삭제했습니다'), /개명후 — 진행예정 1개 미배정/);
    await users.locator('tbody tr').first().waitFor();
    assert.equal(await users.locator('tbody tr', { hasText: '개명후' }).count(), 0);
    await users.getByRole('button', { name: '닫기' }).click();
    await waitAssignee('B74_P', '');
    assert.equal(await assignee('B74_D'), '개명후'); // 완료는 기록으로 이름이 남는다
    assert.equal((await apiCall(page.request, 'login', { name: '개명후', pin: '7474' })).token, undefined);
  } finally {
    await apiCall(page.request, 'boundaries_delete', { city_id: cityId, bids }, token);
  }
});

// 101차(사용자 「바운더리 현황에서 스크롤 끝까지 내렸다가 다시 올라오면 젤 위에 행들이 안보이는 오류」): 조금씩 올려 맨 위에 닿아도 첫 행이 그려진다.
scenario('b101_list_scroll_back_to_top_shows_first_rows', async (page) => {
  const token = await adminLogin(page.request);
  await apiCall(page.request, '__test_add_run', { day: (await cityIdAndToday(page.request, token)).today, status: 'ok' });
  const name = '스크롤표';
  const cityId = await newCity(page.request, token, name);
  try {
    const sq = (k) => {
      const x = 46.5 + (k % 20) * 0.004, y = 24.5 + Math.floor(k / 20) * 0.004;
      return [[[x, y], [x + 0.003, y], [x + 0.003, y + 0.003], [x, y + 0.003], [x, y]]];
    };
    const rows = Array.from({ length: 400 }, (_, k) => ({ bid: `ZD_${String(k).padStart(4, '0')}`, polygon: sq(k), link_count: 1, length_m: 1000 }));
    for (let i = 0; i < rows.length; i += 200) await apiCall(page.request, 'boundaries_upsert', { city_id: cityId, rows: rows.slice(i, i + 200) }, token);
    await login(page, '배준호', '0000');
    await page.locator('.today').waitFor();
    await page.goto(`${BASE}#city=${cityId}`);
    await page.reload();
    const list = page.locator('.list-kind.list');
    await list.getByText('400개 중 400개').waitFor({ timeout: 15_000 });
    const sc = list.locator('.scroll');
    await sc.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await list.locator('tr[data-bid="ZD_0399"]').waitFor();
    for (let i = 0; i < 400; i++) { // 휠처럼 조금씩 위로(스크롤 이벤트마다 창 판단)
      const top = await sc.evaluate((el) => (el.scrollTop = Math.max(0, el.scrollTop - 120)));
      await page.waitForTimeout(10);
      if (top === 0) break;
    }
    await page.waitForTimeout(100);
    const first = list.locator('tr[data-bid="ZD_0000"]');
    assert.equal(await first.count(), 1, '맨 위 첫 행이 안 그려짐');
    const [r, box] = await Promise.all([first.boundingBox(), sc.boundingBox()]);
    assert.ok(r.y >= box.y - 1 && r.y < box.y + box.height, `첫 행이 보이는 칸 밖(${r.y} / ${box.y})`);
  } finally {
    await apiCall(page.request, 'city_delete', { city_id: cityId, confirm_name: name, trash_drive: false }, token);
  }
});

// 101차(사용자 「오늘 제출을 날짜 변경해서 이전 현황도 … 조사자별 진행현황에서 날짜를 바꾸면 아래 표도 해당 날짜 기준 누적진행률로」).
// 146차(사용자 11-26 「이전 날로 가니까 10명 남음 이 텍스트가 왼쪽으로 이동해 … 고정」): 오늘 ↔ 지난 날을 오가도 아래 줄의 「n명 남음」·
// ETC 칸 자리가 그대로(가로 1px 안).
scenario('b146_past_day_actions_row_stays_put', async (page) => {
  await login(page, '배준호', '0000');
  const today = page.locator('.today');
  await today.waitFor();
  const left = today.locator('.today-actions .lab', { hasText: /명 남음$/ });
  await left.waitFor();
  const etc = today.locator('.survey-upload .etc-dl');
  const xs = async () => [Math.round((await left.boundingBox()).x), Math.round((await etc.boundingBox()).x)];
  const before = await xs();
  if (process.env.SHOT_DIR) await today.screenshot({ path: `${process.env.SHOT_DIR}/b146_today.png` });
  await today.getByRole('button', { name: '이전 날' }).click();
  await today.locator('.lab', { hasText: /^제출 \(/ }).waitFor();
  await today.locator('.survey-upload .etc-dl[data-day]').last().waitFor();
  await page.waitForTimeout(300);
  if (process.env.SHOT_DIR) await today.screenshot({ path: `${process.env.SHOT_DIR}/b146_past.png` });
  const past = await xs();
  assert.ok(Math.abs(past[0] - before[0]) <= 1, `「n명 남음」이 움직임 ${before[0]} → ${past[0]}`);
  await today.getByRole('button', { name: '다음 날' }).click();
  await today.locator('.lab', { hasText: /^오늘 제출/ }).waitFor();
  await page.waitForTimeout(300);
  const back = await xs();
  assert.ok(Math.abs(back[0] - before[0]) <= 1, `오늘로 와도 자리 다름 ${before[0]} → ${back[0]}`);
});

scenario('b101_past_day_submissions_and_people_as_of', async (page) => {
  const token = await adminLogin(page.request);
  const { cityId, today } = await cityIdAndToday(page.request, token);
  const yday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  await resetBoundaries(page.request, token, cityId); // ZD_002 = 배준호
  await apiCall(page.request, '__test_close_runs', {});
  try {
    await apiCall(page.request, '__test_set_done', { city_id: cityId, bid: 'ZD_002', done_m: 300, done_rk4_m: 0 });
    await apiCall(page.request, '__test_snapshot', { city_id: cityId, day: yday });
    await apiCall(page.request, '__test_set_done', { city_id: cityId, bid: 'ZD_002', done_m: 700, done_rk4_m: 0 });
    // 119차: 골목길은 완료된 바운더리만 센다(덜 된 done_m은 0) — 어제는 덜 됨(0), 오늘 완료(전체 연장)로 그 날 기준 누적 차이를 본다
    await setManualDone(page.request, token, cityId, 'ZD_002', true);
    const zd2Km = (await boundaryRow(page.request, token, cityId, 'ZD_002')).length_m / 1000;
    await apiCall(page.request, '__test_add_submission', { day: yday, name: '김봉근', state: '완료' });
    await login(page, '배준호', '0000');
    // 오늘 제출 → 이전 날: 그 날 제출 배지만, 올리기 줄은 없음
    const today = page.locator('.today');
    await today.waitFor();
    await today.getByRole('button', { name: '이전 날' }).click();
    await today.locator('.lab', { hasText: /^제출 \(/ }).waitFor();
    await today.getByRole('group', { name: '조사 완료', exact: true }).locator('.pill', { hasText: '김봉근' }).waitFor();
    // 102차: 배지는 제목·날짜 밑 줄, 지난 날도 고르기 배지 + [내려받기]만(올리기 줄 없음), 대화상자 날짜 = 그 날
    const [navBox, pillsBox] = await Promise.all([today.locator('.sub-nav').boundingBox(), today.locator('.sub-pills').boundingBox()]);
    assert.ok(pillsBox.y >= navBox.y + navBox.height - 1, `배지가 날짜 줄 밑이 아님(${pillsBox.y} / ${navBox.y})`);
    assert.equal(await today.locator('button.pick', { hasText: '김봉근' }).getAttribute('aria-pressed'), 'true');
    // 141차: 지난 날엔 줄은 그대로, 올리기 버튼은 보이되 못 누른다(inert — 접근성 트리에서 빠져 역할로는 안 잡힌다)
    assert.equal(await today.locator('.today-actions').isVisible(), true, '지난 날에 아래 줄이 사라짐');
    assert.equal(await today.locator('.today-actions .past-off').first().evaluate((n) => n.inert), true, '지난 날 올리기 줄이 눌림');
    // 144차: 기존 ETC 칸이 잠기지 않고 그 날 기준으로(관리자 [ETC 병합] = 그 날로)
    await today.locator(`.survey-upload .etc-dl[data-day="${yday}"]`).waitFor();
    assert.equal(await today.locator('.survey-upload .etc-dl').getByRole('button', { name: 'ETC 병합' }).count(), 1, '지난 날 [ETC 병합] 없음');
    assert.equal(await today.locator('.today-actions .etc-dl').count(), 1, 'ETC 칸이 둘');
    await today.locator('#dl-toggle').click();
    assert.equal(await page.locator('#dl-day').inputValue(), yday);
    await page.locator('.dl-dialog').getByRole('button', { name: '닫기' }).click();
    await today.getByRole('button', { name: '다음 날' }).click();
    await page.locator('.today .lab', { hasText: /^오늘 제출/ }).waitFor();
    await page.locator('.today .today-actions').waitFor();
    // 144차: 오늘로 오면 올리기 줄이 다시 눌린다(v124는 한 번 지난 날로 가면 줄이 계속 숨었다)
    assert.equal(await today.locator('.today-actions').isVisible(), true, '오늘로 와도 아래 줄이 숨음');
    assert.equal(await today.locator('.today-actions .past-off').count(), 0, '오늘인데 올리기 줄이 잠김');
    await today.locator(`.survey-upload .etc-dl[data-day="${new Date(Date.parse(`${yday}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)}"]`).waitFor(); // ETC 칸도 다시 오늘 기준
    await today.locator('#dl-toggle').click();
    assert.equal(await page.locator('#dl-day').inputValue(), await page.locator('#dl-day').getAttribute('max')); // 오늘로 오면 다시 오늘
    await page.locator('.dl-dialog').getByRole('button', { name: '닫기' }).click();
    // 조사자별 진행 현황 → 이전 날: 그 날 기준 누적(ZD_002 0.3 km)
    const sec = page.locator('.done-today');
    const doneCell = () => sec.locator('.people-table tbody tr', { hasText: '배준호' }).first().evaluate((tr) => tr.cells[3].innerText.trim());
    const kmOf = (t) => Number(t.replace(/,/g, ''));
    const now = kmOf(await doneCell());
    await sec.locator('.done-nav').getByRole('button', { name: '이전 날' }).click();
    await sec.locator('.people-asof', { hasText: '기준 누적' }).waitFor();
    const past = kmOf(await doneCell());
    assert.equal(past, 0, `어제(덜 된 골목길) ${past}`);
    assert.ok(Math.abs(now - past - zd2Km) < 0.011, `오늘 ${now} · 어제 ${past} · ZD_002 ${zd2Km}`);
    await sec.locator('.done-nav').getByRole('button', { name: '다음 날' }).click();
    await page.waitForFunction(() => !document.querySelector('.done-today .people-asof'));
    assert.equal(kmOf(await doneCell()), now);
  } finally {
    await apiCall(page.request, '__test_set_done', { city_id: cityId, bid: 'ZD_002', done_m: 0, done_rk4_m: 0 });
    await resetBoundaries(page.request, token, cityId);
  }
});

// 12-18 사용자 「텔레그램 연결 모달 창에 사용방법 ppt 내려 받을 수 있게」 · 「추천대로 ID 칸 빼고 목록만 남겨줘」:
// 연결 창 [사용법 PPT 받기] = 링크를 못 만들어도(dev엔 봇 설정 없음) 받아진다 · [설정] 「텔레그램 비서」 = 연결한 사람만, ID 칸 없음,
// 저장 직전 다시 읽어 그새 연결한 사람은 남긴다. B1218TG_SHOT=<폴더>면 두 화면을 찍는다.
scenario('b1218_tg_guide_and_bot_users_list', async (page) => {
  const token = await adminLogin(page.request);
  const setRows = (rows) => apiCall(page.request, 'bot_users_set', { rows }, token);
  const shot = (loc, n) => process.env.B1218TG_SHOT && loc.screenshot({ path: join(process.env.B1218TG_SHOT, `${n}.png`) });
  const two = [{ name: '배준호', tg_id: '821000001', can_command: true }, { name: '김봉근', tg_id: '821000002' }];
  await setRows(two);
  try {
    await login(page, '배준호', '0000');
    await sideClick(page, '텔레그램 연결');
    const conn = page.getByRole('dialog', { name: '텔레그램 연결' });
    await conn.getByText('텔레그램 봇 설정이 아직 없습니다').waitFor({ timeout: 15_000 });
    await shot(conn, 'tg-connect');
    const [dl] = await Promise.all([page.waitForEvent('download'), conn.getByRole('link', { name: '사용법 PPT 받기' }).click()]);
    assert.equal(dl.suggestedFilename(), '텔레그램_비서_사용법.pptx');
    assert.equal(readFileSync(await dl.path()).subarray(0, 2).toString(), 'PK'); // pptx = zip
    await conn.getByRole('button', { name: '닫기' }).click();

    await sideClick(page, '설정');
    const dlg = page.locator('dialog.dlg');
    const list = dlg.getByRole('group', { name: '텔레그램 비서를 연결한 사람' });
    await list.getByLabel('배준호 사용').waitFor();
    assert.equal(await list.locator('input:not([type=checkbox])').count(), 0, 'ID 칸이 남음');
    assert.equal(await list.getByLabel('이광수 사용').count(), 0, '연결 안 한 사람이 보임');
    assert.ok(await list.getByLabel('김봉근 명령 가능').isDisabled());
    assert.ok(await list.getByLabel('배준호 명령 가능').isChecked());
    await setRows([...two, { name: '이광수', tg_id: '821000003' }]); // 목록을 연 뒤 이광수가 [텔레그램 연결]
    await list.getByLabel('김봉근 사용').uncheck();
    await shot(list.locator('xpath=..'), 'tg-settings');
    await dlg.getByRole('button', { name: '텔레그램 비서 저장' }).click();
    await dlg.getByText('저장했습니다 (2명 사용)').waitFor();
    const { rows } = await apiCall(page.request, 'bot_users_get', {}, token);
    assert.deepEqual(rows.map((r) => `${r.name}:${r.enabled}:${r.can_command}:${r.tg_id}`).sort(),
      ['김봉근:false:false:821000002', '배준호:true:true:821000001', '이광수:true:false:821000003']);
  } finally {
    await setRows([]);
  }
});

const only = process.argv[2];
const server = spawn(process.execPath, [fileURLToPath(new URL('../../scripts/dev_server.mjs', import.meta.url))], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, CHUNK_BYTES: String(CHUNK), RETRY_MS: '50,100' }, // 조각 256 KiB · 자동 재시도 대기 짧게
});
let serverLog = '';
server.stderr.on('data', (c) => (serverLog += c));
await new Promise((resolve, reject) => {
  server.stdout.on('data', (c) => String(c).includes('ready') && resolve());
  server.on('exit', (code) => reject(new Error(`dev_server가 끝났습니다(${code}):\n${serverLog}`)));
});

const browser = await chromium.launch({ channel: process.env.E2E_CHANNEL || 'msedge' }); // 90차: Mac은 E2E_CHANNEL=chrome
// 61차: 지도 [링크]는 이제 기본 끔(v52, links_default_v52). 61차 전에 쓴 시나리오는 "도시를 열면 링크가 켜진다"를 전제로 해서
// 새 컨텍스트마다 그 브라우저가 [링크]를 켜 둔 사람인 것처럼 시작한다(표시가 없을 때만 — 시나리오가 바꾼 값·localStorage.clear() 뒤
// 다시 읽어도 켬). 기본 끔을 보는 b61 시나리오는 LINKS_OFF로 끈다.
const newContext = browser.newContext.bind(browser);
browser.newContext = async (opts) => {
  const ctx = await newContext(opts);
  await ctx.addInitScript(() => {
    try {
      if (!localStorage.getItem('links_default_v52') && !sessionStorage.getItem('b61_links_off')) {
        localStorage.setItem('links_default_v52', '1');
        localStorage.setItem('ksa_map_links', '1');
      }
    } catch {}
  });
  return ctx;
};
// 103차(사용자 「전체 진행률 밑에 … 그날 끝난 링크 … 이거 나오는 요소가 위 요소랑 겹쳐 있어 좀 떨어뜨려 주고 좌우 넓이를 텍스트에 맞춰줘」):
// [일일 현황]을 켜도 범례가 진행률 판과 안 겹치고(8px 이상 떨어짐), 폭은 글자 폭(가장 긴 줄 + 안쪽 여백)만큼.
scenario('b103_map_legend_clear_and_fit', async (page) => {
  for (const [w, h] of [[1440, 900], [1280, 800]]) {
    await page.setViewportSize({ width: w, height: h });
    await login(page, '배준호', '0000');
    await bndPaths(page);
    const btn = page.locator('.map-card').getByRole('button', { name: '일일 현황' });
    if ((await btn.getAttribute('aria-pressed')) !== 'true') await btn.click();
    await page.locator('.map-legend-daily').getByText('그날 끝난 링크', { exact: false }).waitFor();
    await page.waitForTimeout(200);
    const m = await page.evaluate(() => {
      const r = (q) => document.querySelector(q)?.getBoundingClientRect();
      const lg = document.querySelector('.map-legend');
      const kids = [...lg.children].filter((c) => c.getClientRects().length);
      const inner = Math.max(...kids.map((c) => c.getBoundingClientRect().width));
      const cs = getComputedStyle(lg);
      return { legend: r('.map-legend'), top: r('.stage > .top'), inner, pad: parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) };
    });
    if (process.env.B103_SHOT) await page.screenshot({ path: `${process.env.B103_SHOT}/legend-${w}.png` });
    assert.ok(m.legend.top >= m.top.bottom + 8, `${w}: 범례 위 ${m.legend.top} < 진행률 판 아래 ${m.top.bottom} + 8`);
    assert.ok(m.legend.width <= m.inner + m.pad + 2, `${w}: 범례 폭 ${m.legend.width} > 글자 ${m.inner} + ${m.pad}`);
    await btn.click(); // 끄고 다음 크기
    await logout(page);
  }
});

let failed = 0;
scenario('b149_notice_board_admin_writes_surveyor_sees_dot_and_searches', async (page) => {
  // 149차 공지 게시판: 관리자 [공지] → [새 글] 올리기 · 조사자는 [공지]에 새 글 점 → 열면 검색·카테고리 거르기 → 닫으면 점 꺼짐
  await login(page, '배준호', '0000');
  await page.locator('.page-head').waitFor();
  const btn = page.locator('[data-notice]').first();
  await btn.click();
  const dlg = page.locator('dialog.nt-dlg');
  await dlg.waitFor();
  await dlg.getByRole('button', { name: '새 글', exact: true }).click();
  await dlg.getByLabel('제목').fill('제다 조사 일정 변경');
  await dlg.getByLabel('내용').fill('금요일은 휴무입니다');
  await dlg.getByRole('button', { name: '올리기' }).click();
  await dlg.locator('.nt-title', { hasText: '제다 조사 일정 변경' }).waitFor();
  await dlg.getByLabel('제목').waitFor({ state: 'detached' });
  await dlg.getByRole('button', { name: '닫기' }).first().click();
  await logout(page);

  await login(page, '김봉근', '1111');
  await page.locator('.page-head').waitFor();
  await page.locator('[data-notice].has-new').first().waitFor(); // 새 글 점
  await page.locator('[data-notice]').first().click();
  await dlg.waitFor();
  await dlg.locator('.nt-title', { hasText: '제다 조사 일정 변경' }).waitFor();
  assert.equal(await dlg.getByRole('button', { name: '새 글', exact: true }).count(), 0, '조사자는 쓰기 없음');
  await dlg.getByLabel('공지 검색').fill('없는낱말');
  await dlg.getByText('찾는 글이 없습니다').waitFor();
  await dlg.getByLabel('공지 검색').fill('휴무');
  await dlg.locator('.nt-title', { hasText: '제다 조사 일정 변경' }).waitFor();
  await dlg.locator('.nt-head').first().click();
  await dlg.locator('.nt-body', { hasText: '금요일은 휴무입니다' }).waitFor();
  await dlg.getByRole('button', { name: '닫기' }).first().click();
  assert.equal(await page.locator('[data-notice].has-new').count(), 0, '본 뒤 점 꺼짐');
});

try {
  const re = process.env.ONLY_RE ? new RegExp(process.env.ONLY_RE) : null; // 41차: 여러 시나리오를 차례대로(앞 시나리오가 남긴 상태까지)
  for (const { name, fn } of scenarios.filter((s) => (re ? re.test(s.name) : !only || s.name.includes(only)))) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.setDefaultTimeout(5000);
    page.setDefaultNavigationTimeout(30_000); // CDN(jsdelivr)이 느린 날 load가 5초를 넘는다 — 이동만 넉넉히
    try {
      await fn(page);
      assert.deepEqual(errors, [], 'JS 오류');
      console.log(`ok   ${name}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${name}\n     ${String(e.message).split('\n').join('\n     ')}`);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
  server.removeAllListeners('exit');
  server.kill();
}
if (failed) {
  console.log(`\n${failed} failed`);
  process.exitCode = 1;
} else console.log('\nall passed');

