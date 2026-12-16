// 폰 화면 점검(개발용): 여러 폭 × 여러 상태를 찍고, 서로 겹치는 단추·입력칸·글자와 화면 밖으로 나간 것을 찾는다.
//   node scripts/shots_mobile.mjs   → .superpowers/sdd/mob-{TAG}-{상태}-{폭}.png, 겹침 목록은 콘솔
//   W=390 처럼 폭 하나, ONLY=weekly 처럼 상태 거르기
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../supabase/functions/package.json', import.meta.url));
const { chromium } = require('playwright-core');
const TAG = process.env.TAG || 'after';
const PORT = Number(process.env.PORT) || 8815;
const BASE = `http://127.0.0.1:${PORT}/`;
const OUT = fileURLToPath(new URL('../.superpowers/sdd/', import.meta.url));
mkdirSync(OUT, { recursive: true });

const WIDTHS = [320, 360, 390, 412, 600].filter((w) => !process.env.W || String(w) === process.env.W);
const click = (name) => async (p) => p.locator('.map-top').getByRole('button', { name }).click();
const tab = (name) => async (p) => p.locator('.drawer-tabs').getByRole('button', { name }).click();
const STATES = [
  // [이름, 사람, PIN, 찍기 전에, 페이지 전체]
  ['login', null, null, null, false],
  ['admin', '배준호', '0000', null, true],
  ['field', '김봉근', '1111', null, true],
  ['daily', '배준호', '0000', click('일일 현황'), false],
  ['weekly', '배준호', '0000', click('위클리'), false],
  ['layers', '배준호', '0000', click('레이어·설정'), false],
  ['tab-alley', '배준호', '0000', tab(/골목길/), true],
  ['tab-video', '배준호', '0000', tab(/영상 조사/), true],
  ['tab-daily', '배준호', '0000', tab(/일일 조사거리/), true],
  ['all', '배준호', '0000', async (p) => { await p.evaluate(() => (location.hash = '#city=all')); await p.reload(); await p.locator('.ov-table tbody tr').first().waitFor(); }, true],
  ['max-panels', '배준호', '0000', async (p) => { await p.getByRole('button', { name: '지도 최대화' }).click(); await p.getByRole('button', { name: '현황 패널' }).click(); }, false],
  ['menu', '배준호', '0000', async (p) => p.locator('.mbar-menu').click(), false],
  ['city-dialog', '배준호', '0000', async (p) => { await p.locator('.page-actions').getByRole('button', { name: '도시 설정' }).click(); await p.locator('dialog[open]').waitFor(); }, false],
  ['reassign', '배준호', '0000', async (p) => { await p.locator('.done-today').getByRole('button', { name: '재분배' }).click(); await p.locator('dialog[open]').waitFor(); }, false],
].filter(([n]) => !process.env.ONLY || n.includes(process.env.ONLY));

// 겹침: 보이는 잎 요소(단추·입력·글자 든 요소)끼리 사각형이 4px 넘게 겹치면(조상·자손 사이 제외). 화면 밖: 오른쪽이 폭을 넘음(옆으로 미는 줄 안은 뺌).
const audit = () => {
  const vis = (el) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.visibility !== 'hidden' && s.display !== 'none' && +s.opacity > 0 && r.width > 2 && r.height > 2; };
  const inScroller = (el) => { for (let e = el.parentElement; e; e = e.parentElement) { const s = getComputedStyle(e); if (/(auto|scroll|hidden)/.test(s.overflowX) && e.scrollWidth > e.clientWidth + 1) return e; } return null; };
  const clipRect = (el) => { let r = el.getBoundingClientRect(); for (let e = el.parentElement; e; e = e.parentElement) { const s = getComputedStyle(e); if (/(auto|scroll|hidden|clip)/.test(s.overflowX + s.overflowY)) { const q = e.getBoundingClientRect(); r = { left: Math.max(r.left, q.left), right: Math.min(r.right, q.right), top: Math.max(r.top, q.top), bottom: Math.min(r.bottom, q.bottom) }; } } return r; };
  const name = (el) => `${el.tagName.toLowerCase()}${typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}「${(el.textContent || el.value || el.placeholder || el.getAttribute('aria-label') || '').trim().slice(0, 14)}」`;
  const pinned = (el) => { for (let e = el; e && e !== document.body; e = e.parentElement) { if (e.tagName === 'DIALOG') return null; const p = getComputedStyle(e).position; if (p === 'sticky' || p === 'fixed') return e; } return null; };
  const root = document.querySelector('dialog[open]') || document.body;
  const leaves = [...root.querySelectorAll('button, a.btn, input, select, label, h1, h2, h3, .lab, small, .val, .big, .page-time, .dc-title, .count, th, .map-legend-item, .status-pill, .pill')]
    .filter((el) => vis(el) && (document.querySelector('dialog[open]') || !document.body.classList.contains('drawer-open') || el.closest('.side')) && !el.closest('.leaflet-pane, .leaflet-control-container, svg, .dc-plot') && !el.parentElement.closest('button, label'));
  const out = [];
  for (let i = 0; i < leaves.length; i++) {
    const a = leaves[i]; const ra = clipRect(a);
    if (ra.right - ra.left < 2 || ra.bottom - ra.top < 2) continue;
    if (ra.right > innerWidth + 1 && !inScroller(a)) out.push(`화면 밖 ${name(a)} right=${Math.round(ra.right)}`);
    for (let j = i + 1; j < leaves.length; j++) {
      const b = leaves[j]; if (a.contains(b) || b.contains(a)) continue;
      if (pinned(a) !== pinned(b)) continue; // 머리글·탭처럼 붙어 다니는 것이 내용 위에 뜨는 건 정상
      const rb = clipRect(b);
      const ox = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left), oy = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
      if (ox > 4 && oy > 4) out.push(`겹침 ${name(a)} × ${name(b)} (${Math.round(ox)}×${Math.round(oy)})`);
    }
  }
  return [...new Set(out)].slice(0, 25);
};

const server = spawn(process.execPath, [fileURLToPath(new URL('./dev_server.mjs', import.meta.url))], {
  stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, PORT: String(PORT) },
});
await new Promise((ok) => server.stdout.on('data', (c) => String(c).includes('ready') && ok()));
const browser = await chromium.launch({ channel: 'msedge' });
let problems = 0;
for (const [state, name, pin, before, full] of STATES) {
  for (const w of WIDTHS) {
    const ctx = await browser.newContext({ viewport: { width: w, height: Math.round(w * 2.1) }, deviceScaleFactor: 1, hasTouch: true, isMobile: w < 768 });
    const page = await ctx.newPage();
    page.setDefaultTimeout(15_000);
    try {
      await page.goto(BASE);
      if (name) {
        await page.getByLabel('이름').selectOption(name);
        await page.getByLabel('PIN').fill(pin);
        await page.getByRole('button', { name: '들어가기' }).click();
        await page.locator('.stage').waitFor();
        await page.waitForTimeout(2500);
      } else await page.waitForTimeout(800);
      if (before) { await before(page); await page.waitForTimeout(1200); }
      const found = await page.evaluate(audit);
      const sw = await page.evaluate(() => document.documentElement.scrollWidth);
      if (sw > w) found.unshift(`페이지가 옆으로 넘침 scrollWidth=${sw}`);
      problems += found.length;
      console.log(`[${state} ${w}] ${found.length ? '\n  ' + found.join('\n  ') : 'OK'}`);
      await page.screenshot({ path: `${OUT}mob-${TAG}-${state}-${w}.png`, fullPage: full });
    } catch (e) { console.log(`[${state} ${w}] 실패 ${e.message.split('\n')[0]}`); problems++; }
    await ctx.close();
  }
}
console.log(`문제 ${problems}건`);
await browser.close();
server.kill();
