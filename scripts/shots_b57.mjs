// 57차 화면 비교(개발용): shots_b46 + 배분 달력 · 가져오기 칸 고르기 대화상자. 1440·1280·390 폭 → .superpowers/sdd/b57-{TAG}-*.png
//   TAG=before WEB_ROOT=<dir>/web node scripts/shots_b57.mjs     (WEB_ROOT 없으면 이 작업 폴더 web/; ONLY=assign 처럼 이름 거르기)
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../supabase/functions/package.json', import.meta.url));
const { chromium } = require('playwright-core');
const TAG = process.env.TAG || 'after';
const PORT = Number(process.env.PORT) || 8813;
const BASE = `http://127.0.0.1:${PORT}/`;
const OUT = fileURLToPath(new URL('../.superpowers/sdd/', import.meta.url));
const FIX = fileURLToPath(new URL('../web/js/lib/fixtures/', import.meta.url)).replace(/[\\/]$/, '');
mkdirSync(OUT, { recursive: true });

const server = spawn(process.execPath, [fileURLToPath(new URL('./dev_server.mjs', import.meta.url))], {
  stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, PORT: String(PORT) },
});
await new Promise((ok) => server.stdout.on('data', (c) => String(c).includes('ready') && ok()));

const WIDTHS = [[1440, 900], [1280, 800], [390, 844]];
const SHOTS = [
  // [이름, 사람, PIN, 해시, 찍기 전에]
  ['admin-city', '배준호', '0000', ''],
  ['field-city', '김봉근', '1111', ''],
  ['map-max', '배준호', '0000', '&view=map'],
  ['all', '배준호', '0000', 'all'],
  ['dialog', '배준호', '0000', '', async (page) => {
    await page.locator('.page-actions').getByRole('button', { name: '도시 설정' }).click();
    await page.locator('dialog[open]').waitFor();
  }],
  ['assign', '배준호', '0000', '', async (page) => {
    await page.locator('.assign-bar').getByRole('button', { name: '구역 자동 배분' }).click();
    await page.locator('dialog[open] .rangecal').waitFor();
  }],
  ['import', '배준호', '0000', '', async (page) => {
    await page.locator('.page-head').getByRole('button', { name: '바운더리 다시 가져오기' }).click();
    const dlg = page.locator('dialog[open]');
    await dlg.locator('#imp-bnd').setInputFiles(FIX);
    await dlg.locator('#imp-bnd-pick').selectOption({ label: 'fixtures/bnd.shp' });
    await dlg.locator('#imp-link').setInputFiles(FIX);
    await dlg.locator('#imp-attr-total').waitFor();
  }],
].filter(([n]) => !process.env.ONLY || n.includes(process.env.ONLY));
const browser = await chromium.launch({ channel: 'msedge' });
for (const [shot, name, pin, hash, before] of SHOTS) {
  for (const [w, h] of WIDTHS) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h } });
    const page = await ctx.newPage();
    page.setDefaultTimeout(20_000);
    const st = name === '김봉근' && w < 768 ? null : 'normal'; // 조사자 휴대폰은 기본(최소화) 그대로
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
    try {
      if (before) await before(page);
      await page.waitForTimeout(400);
      const full = !['map-max', 'dialog', 'assign', 'import'].includes(shot);
      await page.screenshot({ path: `${OUT}b57-${TAG}-${shot}-${w}.png`, fullPage: full, timeout: 15_000 });
      console.log(`b57-${TAG}-${shot}-${w}.png`);
    } catch (e) {
      console.error(shot, w, e.message);
    }
    await ctx.close();
  }
}
await browser.close();
server.kill();
