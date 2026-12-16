// 60차 개발용: 폭 W에서 화면 밖으로 넘치는 요소 찾기 + 원하는 식 계산(EVAL)
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../supabase/functions/package.json', import.meta.url));
const { chromium } = require('playwright-core');
const PORT = Number(process.env.PORT) || 8815;
const W = Number(process.env.W) || 390;
const server = spawn(process.execPath, [fileURLToPath(new URL('./dev_server.mjs', import.meta.url))], {
  stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, PORT: String(PORT) },
});
await new Promise((ok) => server.stdout.on('data', (c) => String(c).includes('ready') && ok()));
const browser = await chromium.launch({ channel: 'msedge' });
const page = await browser.newPage({ viewport: { width: W, height: 844 } });
page.on('pageerror', (e) => console.log('PAGEERROR', e.message));
await page.goto(`http://127.0.0.1:${PORT}/`);
await page.getByLabel('이름').selectOption(process.env.WHO || '배준호');
await page.getByLabel('PIN').fill(process.env.PIN || '0000');
await page.getByRole('button', { name: '들어가기' }).click();
await page.locator('.stage').waitFor();
await page.waitForTimeout(2500);
console.log(await page.evaluate((w) => {
  const out = [`scrollWidth ${document.documentElement.scrollWidth}`];
  for (const e of document.querySelectorAll('body *')) {
    const r = e.getBoundingClientRect();
    if (r.right > w + 1 && r.width > 0 && !e.closest('.leaflet-pane, .leaflet-control-container')) out.push(`${e.tagName}.${String(e.className?.baseVal ?? e.className).slice(0, 50)} r=${Math.round(r.right)} w=${Math.round(r.width)}`);
  }
  return out.slice(0, 25).join('\n');
}, W));
if (process.env.EVAL) console.log(await page.evaluate(process.env.EVAL));
await browser.close();
server.kill();
