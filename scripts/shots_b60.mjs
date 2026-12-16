// 60차 화면(개발용): 지도 중심 — 1440·1280·390 × 관리자 도시 · 조사자 도시 · [전체] · 서랍 반/전체 · 지도 최대화/최소화 · 대화상자
//   node scripts/shots_b60.mjs          → .superpowers/sdd/b60-{TAG}-*.png (TAG 기본 after, ONLY=admin 처럼 이름 거르기, W=1440 폭 하나만)
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../supabase/functions/package.json', import.meta.url));
const { chromium } = require('playwright-core');
const TAG = process.env.TAG || 'after';
const PORT = Number(process.env.PORT) || 8814;
const BASE = `http://127.0.0.1:${PORT}/`;
const OUT = fileURLToPath(new URL('../.superpowers/sdd/', import.meta.url));
mkdirSync(OUT, { recursive: true });

const server = spawn(process.execPath, [fileURLToPath(new URL('./dev_server.mjs', import.meta.url))], {
  stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, PORT: String(PORT) },
});
await new Promise((ok) => server.stdout.on('data', (c) => String(c).includes('ready') && ok()));

const WIDTHS = [[1440, 900], [1280, 800], [390, 844]].filter(([w]) => !process.env.W || String(w) === process.env.W);
const SHOTS = [
  // [이름, 사람, PIN, 해시, 찍기 전에, 페이지 전체]
  ['admin-city', '배준호', '0000', '', null, false],
  ['admin-city-full', '배준호', '0000', '', null, true],
  ['field-city', '김봉근', '1111', '', null, false],
  ['all', '배준호', '0000', 'all', null, false],
  ['drawer-half', '배준호', '0000', '', async (p) => p.locator('.drawer-grip').click(), false],
  ['drawer-full', '배준호', '0000', '', async (p) => { await p.locator('.drawer-grip').click(); await p.locator('.drawer-grip').click(); }, false],
  ['map-max', '배준호', '0000', '', async (p) => p.getByRole('button', { name: '지도 최대화' }).click(), false],
  ['map-max-panels', '배준호', '0000', '', async (p) => { await p.getByRole('button', { name: '지도 최대화' }).click(); await p.getByRole('button', { name: '현황 패널' }).click(); }, false],
  ['map-min', '배준호', '0000', '', async (p) => p.getByRole('button', { name: '지도 최소화' }).click(), true],
  ['dialog', '배준호', '0000', '', async (p) => {
    await p.locator('.page-actions').getByRole('button', { name: '도시 설정' }).click();
    await p.locator('dialog[open]').waitFor();
  }, false],
  ['reassign-manual', '배준호', '0000', '', async (p) => {
    await p.locator('.done-today').getByRole('button', { name: '재분배' }).click();
    await p.locator('dialog.reassign-dlg').getByRole('button', { name: '수동 배분' }).click();
    await p.locator('dialog.reassign-dlg').getByLabel('지금 조사자').selectOption('배준호');
  }, false],
  ['map-settings-stroke', '배준호', '0000', '', async (p) => {
    await p.locator('.map-card').getByRole('button', { name: '레이어·설정' }).click();
    await p.locator('.map-layers').getByRole('button', { name: '지도 설정' }).click();
    await p.locator('dialog.map-style-dlg .map-stroke-section').scrollIntoViewIfNeeded();
  }, false],
].filter(([n]) => !process.env.ONLY || n.includes(process.env.ONLY));
const browser = await chromium.launch({ channel: 'msedge' });
for (const [shot, name, pin, hash, before, full] of SHOTS) {
  for (const [w, h] of WIDTHS) {
    if (w < 1024 && shot.startsWith('drawer-')) continue; // 좁은 폭은 서랍 상태 없음
    const ctx = await browser.newContext({ viewport: { width: w, height: h } });
    const page = await ctx.newPage();
    page.setDefaultTimeout(20_000);
    await page.goto(BASE);
    await page.getByLabel('이름').selectOption(name);
    await page.getByLabel('PIN').fill(pin);
    await page.getByRole('button', { name: '들어가기' }).click();
    await page.locator('.stage').waitFor();
    if (hash === 'all') {
      await page.evaluate(() => (location.hash = '#city=all'));
      await page.reload();
      await page.locator('.ov-table tbody tr').first().waitFor();
    }
    await page.waitForTimeout(3000);
    await page.evaluate(() => Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 3000))]));
    try {
      if (before) await before(page);
      await page.waitForTimeout(700);
      await page.screenshot({ path: `${OUT}b60-${TAG}-${shot}-${w}.png`, fullPage: full || w < 768, timeout: 15_000 });
      console.log(`b60-${TAG}-${shot}-${w}.png`);
    } catch (e) {
      console.error(shot, w, e.message);
    }
    await ctx.close();
  }
}
await browser.close();
server.kill();
