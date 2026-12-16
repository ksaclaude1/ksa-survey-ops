// 45차 배치 점검(개발용): dev_server(WEB_ROOT)를 띄워 관리자·조사자 × 폭 × 지도 상태(보통·최소화·최대화) × 바운더리 있음/없음을
// 찍고(.superpowers/sdd/b45-{TAG}-*.png) 어긋남 수치를 JSON으로 낸다(위 칸 두 칸 아래 끝 차이, 표 카드 좌우 = 위 칸 좌우, 가로 스크롤).
//   TAG=before WEB_ROOT=<dir>/web node scripts/shots_b45.mjs     (WEB_ROOT 없으면 이 작업 폴더 web/)
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../supabase/functions/package.json', import.meta.url));
const { chromium } = require('playwright-core');
const TAG = process.env.TAG || 'after';
const PORT = Number(process.env.PORT) || 8811;
const BASE = `http://127.0.0.1:${PORT}/`;
const OUT = fileURLToPath(new URL('../.superpowers/sdd/', import.meta.url));
mkdirSync(OUT, { recursive: true });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

const server = spawn(process.execPath, [fileURLToPath(new URL('./dev_server.mjs', import.meta.url))], {
  stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, PORT: String(PORT) },
});
await new Promise((ok) => server.stdout.on('data', (c) => String(c).includes('ready') && ok()));

const post = (data, token) => fetch(`${BASE}api`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(data) }).then((r) => r.json());
const { token } = await post({ action: 'login', name: '배준호', pin: '0000' });
const dash = await post({ action: 'dashboard', polygons: false }, token);
const withB = dash.city_id;
const { id: noB } = await post({ action: 'city_create', name: '리야드 1차' }, token);

const SIZES = (process.env.SIZES || '1440x900,1280x800,1024x768,768x1024,390x844,844x390').split(',').map((s) => s.split('x').map(Number));
const WHO = [['admin', '배준호', '0000'], ['field', '김봉근', '1111']];
const STATES = ['normal', 'min', 'max'];
const browser = await chromium.launch({ channel: 'msedge' });
const report = [];
for (const [role, name, pin] of WHO) {
  for (const [cityKey, cityId] of [['bnd', withB], ['nobnd', noB]]) {
    for (const state of STATES) {
      for (const [w, h] of SIZES) {
        const ctx = await browser.newContext({ viewport: { width: w, height: h } });
        const page = await ctx.newPage();
        page.setDefaultTimeout(20_000);
        await page.route(/tile\.openstreetmap\.org/, (r) => r.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
        await page.addInitScript(([n, s]) => localStorage.setItem('ksa_map_open', JSON.stringify({ [n]: s === 'min' ? 'min' : 'normal' })), [name, state]);
        await page.goto(`${BASE}#city=${cityId}${state === 'max' ? '&view=map' : ''}`);
        await page.getByLabel('이름').selectOption(name);
        await page.getByLabel('PIN').fill(pin);
        await page.getByRole('button', { name: '들어가기' }).click();
        await page.locator('.page-head').waitFor();
        await page.waitForTimeout(state === 'min' ? 400 : 1500);
        await page.evaluate(() => Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 3000))]));
        const m = await page.evaluate(() => {
          const r = (e) => e && e.getBoundingClientRect();
          const top = document.querySelector('.top');
          const left = [...(top?.children ?? [])].filter((e) => !e.classList.contains('map-panel') && e.offsetParent);
          const panel = document.querySelector('.map-panel:not([hidden])');
          const lb = left.length ? Math.max(...left.map((e) => r(e).bottom)) : null;
          const lt = left.length ? Math.min(...left.map((e) => r(e).top)) : null;
          const cards = [...document.querySelectorAll('.list-area .card, .video-area .card, .daily, .ov-table')].filter((e) => e.offsetParent).map(r);
          const t = r(top);
          return {
            hscroll: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            twoCol: !!(panel && left.length && r(panel).left > r(left[0]).right - 1),
            leftTop: lt, leftBottom: lb, mapTop: panel && r(panel).top, mapBottom: panel && r(panel).bottom, mapH: panel && r(panel).height,
            topLeft: t?.left, topRight: t?.right,
            cardEdges: [...new Set(cards.map((c) => `${Math.round(c.left)}-${Math.round(c.right)}`))],
          };
        });
        const file = `b45-${TAG}-${role}-${cityKey}-${state}-${w}x${h}.png`;
        await page.screenshot({ path: OUT + file, fullPage: state !== 'max', timeout: 15_000 }).catch(() => {});
        report.push({ file, ...m });
        await ctx.close();
      }
    }
  }
}
await browser.close();
server.kill();
writeFileSync(`${OUT}b45-${TAG}-metrics.json`, JSON.stringify(report, null, 1));
for (const x of report) {
  const gap = x.twoCol ? `bottomΔ=${(x.mapBottom - x.leftBottom).toFixed(1)} topΔ=${(x.mapTop - x.leftTop).toFixed(1)}` : `mapH=${x.mapH?.toFixed(0) ?? '-'}`;
  console.log(`${x.file.padEnd(52)} h=${x.hscroll} ${gap} top=${x.topLeft?.toFixed(0)}-${x.topRight?.toFixed(0)} cards=${x.cardEdges.join(',')}`);
}
