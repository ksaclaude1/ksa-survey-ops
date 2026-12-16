// 46차 화면 비교(개발용): dev_server(WEB_ROOT)를 띄워 관리자 도시 · 조사자 도시 · 지도 최대화 · [전체] · 대화상자([도시 설정])를
// 1440·1280·390 폭으로 찍는다(.superpowers/sdd/b46-{TAG}-*.png). 지도 타일은 진짜 OSM(FAKE_TILES=1이면 1x1 PNG).
//   TAG=before WEB_ROOT=<dir>/web node scripts/shots_b46.mjs     (WEB_ROOT 없으면 이 작업 폴더 web/)
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../supabase/functions/package.json', import.meta.url));
const { chromium } = require('playwright-core');
const TAG = process.env.TAG || 'after';
const PORT = Number(process.env.PORT) || 8812;
const BASE = `http://127.0.0.1:${PORT}/`;
const OUT = fileURLToPath(new URL('../.superpowers/sdd/', import.meta.url));
mkdirSync(OUT, { recursive: true });
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

const server = spawn(process.execPath, [fileURLToPath(new URL('./dev_server.mjs', import.meta.url))], {
  stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, PORT: String(PORT) },
});
await new Promise((ok) => server.stdout.on('data', (c) => String(c).includes('ready') && ok()));

const WIDTHS = [[1440, 900], [1280, 800], [390, 844]];
const SHOTS = [
  // [이름, 사람, PIN, 해시, 지도 상태, 찍기 전에]
  ['admin-city', '배준호', '0000', '', 'normal'],
  ['field-city', '김봉근', '1111', '', 'normal'],
  ['map-max', '배준호', '0000', '&view=map', 'normal'],
  ['all', '배준호', '0000', 'all', 'normal'],
  ['dialog', '배준호', '0000', '', 'normal', async (page) => {
    await page.locator('.page-actions').getByRole('button', { name: '도시 설정' }).click();
    await page.locator('dialog[open]').waitFor();
  }],
];
const browser = await chromium.launch({ channel: 'msedge' });
for (const [shot, name, pin, hash, state, before] of SHOTS) {
  for (const [w, h] of WIDTHS) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h } });
    const page = await ctx.newPage();
    page.setDefaultTimeout(20_000);
    if (process.env.FAKE_TILES) await page.route(/tile\.openstreetmap\.org/, (r) => r.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
    // 조사자 휴대폰은 기본(최소화) 그대로 — 나머지는 지도 보통
    const st = name === '김봉근' && w < 768 ? null : state;
    await page.addInitScript(([n, s]) => s && localStorage.setItem('ksa_map_open', JSON.stringify({ [n]: s })), [name, st]);
    await page.goto(BASE);
    await page.getByLabel('이름').selectOption(name);
    await page.getByLabel('PIN').fill(pin);
    await page.getByRole('button', { name: '들어가기' }).click();
    await page.locator('.page-head').waitFor();
    if (hash === 'all') {
      await page.evaluate(() => (location.hash = '#city=all'));
      await page.reload();
      await page.locator('.ov-table tbody tr').first().waitFor();
    } else if (hash) {
      await page.evaluate((x) => (location.hash = location.hash + x), hash);
      await page.reload();
      await page.locator('.page-head').waitFor();
    }
    await page.waitForTimeout(2500);
    await page.evaluate(() => Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 3000))]));
    if (before) await before(page);
    await page.screenshot({ path: `${OUT}b46-${TAG}-${shot}-${w}.png`, fullPage: shot !== 'map-max' && shot !== 'dialog', timeout: 15_000 }).catch((e) => console.error(shot, w, e.message));
    console.log(`b46-${TAG}-${shot}-${w}.png`);
    await ctx.close();
  }
}
await browser.close();
server.kill();
