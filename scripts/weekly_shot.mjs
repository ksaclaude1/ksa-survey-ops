// 12-16(사용자 「위클리 캡쳐해서 보내달라니까 이해를 못하네」 → 「클라우드에는 저장하지 말고 텔레그램으로만. 진행해줘」):
// GitHub 러너(.github/workflows/weekly-shot.yml)에서 크롬을 화면 없이 켜 대시보드에 캡처 전용 열람 계정으로 들어가, 위클리 지도(PPT 그림 틀)를
// 2배 화질로 찍어 텔레그램 그 방으로 사진(+원본 파일)을 보낸다. 파일은 어디에도 저장하지 않는다(메모리에서 바로 보냄).
// 텔레그램 비서 /weekly → 서버 dispatchGithub('weekly_shot', {chat, city_id, day, tabs}).
import { writeFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

const env = process.env;
const SITE = (env.SITE_URL || 'https://ksa-survey.pages.dev').replace(/\/+$/, '');
const CHAT = env.CHAT ?? '';
const CITY = env.CITY_ID ?? '';
const DAY = env.DAY ?? '';
const TABS = (env.TABS || 'main').split(',');
const LABEL = { main: '메인도로', alley: '골목길' };
// 12-16 「텔레그램으로 파일 저장 요청 → PC 받는 곳」: PC_JOB이 있으면 사진을 채팅 대신 DB에 잠깐 둔다(pc_job_files) —
// 그 PC 업로더가 가져가면 서버가 지운다(클라우드 저장 없음).
const PC_JOB = env.PC_JOB ?? '';

async function rpc(name, args) {
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: 'POST', body: JSON.stringify(args),
    headers: { apikey: env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' },
  });
  if (!res.ok) throw new Error(`DB ${name} ${res.status}`);
}

async function tg(method, body) {
  const json = !(body instanceof FormData);
  const res = await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/${method}`, {
    method: 'POST', headers: json ? { 'Content-Type': 'application/json' } : {}, body: json ? JSON.stringify(body) : body,
  });
  if (!res.ok) throw new Error(`텔레그램 ${method} ${res.status}`); // 토큰이 든 주소는 남기지 않는다
}

async function settle(page, ms = 4000) {
  await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => {}); // 지도 타일·링크 받기
  await page.waitForTimeout(ms);
}

async function shoot() {
  const browser = await chromium.launch({ channel: env.CHROME_CHANNEL || 'chrome' }); // 시험: CHROME_CHANNEL=msedge
  try {
    const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, locale: 'ko-KR', timezoneId: 'Asia/Riyadh' });
    const page = await ctx.newPage();
    page.setDefaultTimeout(60_000);
    await page.goto(`${SITE}/#city=${CITY}&view=map`);
    // 12-16: 이름 목록(활성·숨기지 않은 계정)에 없으면 60초 기다리다 'Timeout'만 남았다 — 무엇이 문제인지 바로 알리게
    // 12-16(사용자 「관리자는 그냥 열어줘야지」): 숨은 admin은 목록에 없고 [admin 로그인](PIN만)으로 — 웹 session.js와 같은 길
    if ((env.SHOT_NAME ?? '').trim().toLowerCase() === 'admin') {
      await page.getByRole('button', { name: 'admin 로그인' }).click();
      await page.getByLabel('admin PIN', { exact: false }).fill(env.SHOT_PIN);
    } else {
      const pick = page.getByLabel('이름');
      await page.waitForFunction(() => (document.querySelector('select')?.options.length ?? 0) > 1, null, { timeout: 30_000 }).catch(() => {});
      const listed = await pick.evaluate((s) => [...s.options].map((o) => o.value || o.textContent.trim())).catch(() => []);
      if (!listed.includes(env.SHOT_NAME)) {
        throw new Error('캡처 계정 이름이 로그인 목록에 없습니다(아직 안 만듦·숨김·비활성·오타) — 웹 [사용자 관리]에서 확인하고 gh secret set WEEKLY_SHOT_NAME으로 다시 넣어 주세요(숨은 관리자는 admin)');
      }
      await pick.selectOption(env.SHOT_NAME);
      await page.getByLabel('PIN').fill(env.SHOT_PIN);
    }
    await page.getByRole('button', { name: '들어가기' }).click();
    await page.locator('.stage').waitFor();
    // 12-16(사용자 「리야드 외 다른 지역 선택이 안되고」): 로그인하면서 그 계정 기본 도시로 바뀐다 — 로그인을 둔 채
    // 고른 도시 주소로 다시 열고(주소의 도시가 늘 이긴다), 그 도시인지 확인한 뒤 찍는다.
    await page.goto(`${SITE}/#city=${CITY}&view=map`);
    await page.reload();
    await page.locator('.stage').waitFor();
    await settle(page, 2000);
    const at = await page.evaluate(() => location.hash);
    if (!new RegExp(`city=${CITY}(&|$)`).test(at)) throw new Error(`도시 ${CITY}로 못 바꿈(지금 ${at})`);
    await page.locator('.map-top').getByRole('button', { name: '위클리' }).click();
    await page.locator('.map-top input[type="date"]').first().fill(DAY); // 지도 위 [일일 현황] 날짜 칸
    for (const tab of TABS) {
      await page.locator('.map-report-tabs').getByRole('button', { name: LABEL[tab] }).click();
      await settle(page);
      const title = (await page.locator('.map-report-title').innerText().catch(() => '')).trim();
      await page.evaluate(() => document.body.classList.add('map-capturing')); // 웹 [캡처]와 같게 — 단추·도구는 숨김
      await page.waitForTimeout(500);
      const box = await page.locator('.map-report-frame').boundingBox();
      if (!box) throw new Error('위클리 그림 틀을 못 찾음');
      const png = await page.screenshot({ clip: box });
      await page.evaluate(() => document.body.classList.remove('map-capturing'));
      const name = `weekly_${DAY.replaceAll('-', '')}_${CITY}_${tab}.png`;
      const caption = `📸 위클리 ${LABEL[tab]} · ${DAY}${title ? `\n${title}` : ''}`.slice(0, 1000);
      if (PC_JOB) {
        await rpc('pc_job_file_put', { p_job: Number(PC_JOB), p_name: name, p_data: png.toString('base64') });
        continue;
      }
      if (env.DRY_DIR) { // 시험 전용(러너엔 없음): 텔레그램 대신 그 폴더에
        writeFileSync(`${env.DRY_DIR}/${name}`, png);
        console.log('DRY', name, caption.replace(/\n/g, ' | '));
        continue;
      }
      const photo = new FormData();
      photo.append('chat_id', CHAT);
      photo.append('caption', caption);
      photo.append('photo', new Blob([png], { type: 'image/png' }), name);
      await tg('sendPhoto', photo);
      const file = new FormData(); // 텔레그램이 사진은 줄이므로 원본도 파일로
      file.append('chat_id', CHAT);
      file.append('caption', `${LABEL[tab]} 원본(고화질)`);
      file.append('document', new Blob([png], { type: 'image/png' }), name);
      await tg('sendDocument', file);
    }
  } finally {
    await browser.close();
  }
}

if ((PC_JOB && !/^\d{1,15}$/.test(PC_JOB)) || !/^-?\d{1,20}$/.test(CHAT) || !/^\d{1,10}$/.test(CITY) || !/^\d{4}-\d{2}-\d{2}$/.test(DAY) || !TABS.length || TABS.some((t) => !LABEL[t])) {
  console.error('잘못된 요청 값');
  process.exit(1);
}
try {
  await shoot();
  console.log('위클리 보냄', DAY, CITY, TABS.join(','));
} catch (e) {
  const why = String(e?.message || e).split('\n')[0].slice(0, 300);
  console.error('위클리 캡처 실패:', why);
  if (PC_JOB) await rpc('pc_job_fail', { p_job: Number(PC_JOB), p_error: `위클리 캡처 실패 — ${why}` }).catch(() => {}); // 실패 알림은 서버 트리거가
  else await tg('sendMessage', { chat_id: Number(CHAT), text: `❌ 위클리 캡처 실패 — ${why}\n잠시 뒤 다시 /weekly 해 보세요.` }).catch(() => {});
  process.exit(1);
}
