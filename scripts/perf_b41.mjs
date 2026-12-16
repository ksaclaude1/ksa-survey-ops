// 41차 속도 비교(개발용): main 스냅숏 web/(BASE_WEB)과 이 작업 폴더 web/을 dev_server 두 개로 나란히 띄우고, 같은 순서로 번갈아
// 재서 중앙값을 낸다. headless Chrome, 캐시 끔. OSM 타일은 1x1 PNG로 대신 준다(외부 타일 회선 잡음 — 요청 수는 센다).
//   git archive d11db20 web | tar -x -C <dir>      # 스냅숏
//   BASE_WEB=<dir>/web RUNS=5 node scripts/perf_b41.mjs
// 잰 것: 로그인→현황 표 첫 그림(조사자·관리자), 첫 도시 열기 바이트·요청 수(지도 기본 상태), 긴 작업(개수·합 ms),
// 390px·CPU 4배 느리게 현황 표 스크롤 fps, 도시 바꾸기([전체] → 도시, 표가 그려질 때까지).
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(new URL('../supabase/functions/package.json', import.meta.url));
const { chromium } = require('playwright-core');

const RUNS = Number(process.env.RUNS) || 5;
// 60차: 첫 그림 기준 — 기본 = 현황 표 첫 줄. PROBE='.top .today .survey-upload' 처럼 바꿔 '왼쪽 패널 오늘 제출(업로드 줄)'로(두 판에 다 있는 요소)
const PROBE = process.env.PROBE || '.list tbody tr';
const variants = process.env.VARIANTS // 'name=dir;name=dir' — 도시 바꾸기(SWITCH)에서 여러 갈래를 한 번에(가르기용)
  ? process.env.VARIANTS.split(';').map((x, i) => ({ name: x.split('=')[0], port: 8801 + i, web: x.slice(x.indexOf('=') + 1) }))
  : [
    { name: 'before', port: 8801, web: process.env.BASE_WEB },
    { name: 'after', port: 8802, web: fileURLToPath(new URL('../web/', import.meta.url)) },
  ];
if (!variants[0].web) throw new Error('BASE_WEB 필요');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

function startServer(v) {
  const p = spawn(process.execPath, [fileURLToPath(new URL('./dev_server.mjs', import.meta.url))], {
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PORT: String(v.port), WEB_ROOT: v.web },
  });
  return new Promise((ok, fail) => {
    p.stdout.on('data', (c) => String(c).includes('ready') && ok(p));
    p.on('exit', (c) => fail(new Error(`dev_server ${v.name} exit ${c}`)));
  });
}

const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

async function newPage(browser, viewport) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  page.setDefaultTimeout(20_000);
  // REAL_TILES=1: 진짜 OSM 타일(운영처럼 — 지도 칸 크기만큼 받는다). 기본은 1x1 PNG(회선 잡음 없이)
  if (!process.env.REAL_TILES) await page.route(/tile\.openstreetmap\.org/, (r) => r.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  const net = { reqs: 0, bytes: 0, inflight: new Set(), last: Date.now(), on: false, urls: [] };
  cdp.on('Network.requestWillBeSent', (e) => {
    if (e.request.url.startsWith('data:')) return;
    net.inflight.add(e.requestId);
    net.last = Date.now();
    if (net.on) {
      net.reqs++;
      net.urls.push(e.request.url);
    }
  });
  const done = (e) => {
    if (!net.inflight.delete(e.requestId)) return;
    net.last = Date.now();
    if (net.on && e.encodedDataLength) net.bytes += e.encodedDataLength;
  };
  cdp.on('Network.loadingFinished', done);
  cdp.on('Network.loadingFailed', done);
  await page.addInitScript(() => {
    window.__lt = [];
    try {
      new PerformanceObserver((l) => window.__lt.push(...l.getEntries().map((e) => [e.startTime, e.duration]))).observe({ type: 'longtask', buffered: true });
    } catch {}
  });
  return { ctx, page, cdp, net };
}

async function quiet(net, ms = 1500, max = 20_000) {
  const t = Date.now();
  while (Date.now() - t < max) {
    if (net.inflight.size === 0 && Date.now() - net.last >= ms) return;
    await new Promise((r) => setTimeout(r, 100));
  }
}

const painted = (page, sel) => page.waitForFunction((s) => document.querySelector(s), sel, { polling: 'raf' })
  .then(() => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(performance.now() - window.__t0))))));

// 로그인 → 현황 표 첫 그림. 바이트·요청 = 페이지 열기부터 첫 도시가 조용해질 때까지(앱 껍데기 + 첫 도시).
async function openCity(browser, v, who, pin) {
  const { ctx, page, net, cdp } = await newPage(browser, { width: 1440, height: 900 });
  // CPU=4: 스크립트·레이아웃 비용을 키워 회선 잡음과 가른다(바이트·요청 수는 같다)
  if (process.env.CPU) await cdp.send('Emulation.setCPUThrottlingRate', { rate: Number(process.env.CPU) });
  net.on = true;
  await page.goto(`http://127.0.0.1:${v.port}/`);
  await page.getByLabel('이름').selectOption(who);
  await page.getByLabel('PIN').fill(pin);
  await page.evaluate(() => (window.__t0 = performance.now()));
  await page.getByRole('button', { name: '들어가기' }).click();
  const firstTable = await painted(page, PROBE);
  await quiet(net);
  const t0 = await page.evaluate(() => window.__t0);
  const lt = (await page.evaluate(() => window.__lt)).filter(([s]) => s >= t0);
  const out = { firstTable, bytes: net.bytes, reqs: net.reqs, ltCount: lt.length, ltMs: lt.reduce((s, [, d]) => s + d, 0) };
  // 도시 바꾸기: [전체] → 테스트시(현황 표가 그려질 때까지)
  await page.locator('#app-header').getByRole('button', { name: '전체', exact: true }).first().click();
  await page.locator('.ov-table tbody tr').first().waitFor();
  await quiet(net, 800);
  await page.evaluate(() => (window.__t0 = performance.now()));
  await page.locator('#app-header').getByRole('button', { name: '테스트시', exact: true }).first().click();
  out.switchMs = await page.waitForFunction(() => document.querySelector('.list tbody tr') && !document.querySelector('.ov-table'), null, { polling: 'raf' })
    .then(() => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(performance.now() - window.__t0))))));
  await ctx.close();
  return out;
}

// 390px, CPU 4배 느리게: 현황 표가 있는 곳을 한 프레임에 8px씩 창 스크롤(120프레임) → fps
async function scrollFps(browser, v) {
  const { ctx, page, cdp } = await newPage(browser, { width: 390, height: 844 });
  await page.goto(`http://127.0.0.1:${v.port}/`);
  await page.getByLabel('이름').selectOption('김봉근');
  await page.getByLabel('PIN').fill('1111');
  await page.getByRole('button', { name: '들어가기' }).click();
  await page.locator('.list tbody tr').first().waitFor();
  await page.waitForTimeout(1000);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const fps = await page.evaluate(() => new Promise((done) => {
    const top = document.querySelector('.list').getBoundingClientRect().top + scrollY - 200;
    scrollTo(0, Math.max(0, top));
    const max = document.documentElement.scrollHeight - innerHeight;
    let n = 0;
    let dir = 8;
    let t;
    const step = (now) => {
      if (n === 0) t = now;
      if (scrollY + dir > max || scrollY + dir < 0) dir = -dir;
      scrollBy(0, dir);
      if (++n < 121) requestAnimationFrame(step);
      else done((120 * 1000) / (now - t));
    };
    requestAnimationFrame(step);
  }));
  await ctx.close();
  return fps;
}

// SWITCH=n: 도시 바꾸기만 — 한 페이지에서 [전체] ↔ 테스트시를 n번(표본을 많이). 1440, 조사자·관리자.
async function switchOnly(browser, v, who, pin, n) {
  const { ctx, page, cdp } = await newPage(browser, { width: 1440, height: 900 });
  await page.goto(`http://127.0.0.1:${v.port}/`);
  await page.getByLabel('이름').selectOption(who);
  await page.getByLabel('PIN').fill(pin);
  await page.getByRole('button', { name: '들어가기' }).click();
  await page.locator('.list tbody tr').first().waitFor();
  await page.waitForTimeout(1500);
  if (process.env.CPU) await cdp.send('Emulation.setCPUThrottlingRate', { rate: Number(process.env.CPU) });
  const out = [];
  for (let i = 0; i < n; i++) {
    await page.evaluate(() => [...document.querySelectorAll('#app-header button')].find((b) => b.textContent === '전체').click());
    await page.locator('.ov-table tbody tr').first().waitFor();
    await page.waitForTimeout(400);
    await page.evaluate(() => (window.__t0 = performance.now()));
    await page.evaluate(() => [...document.querySelectorAll('#app-header button')].find((b) => b.textContent === '테스트시').click());
    out.push(await page.waitForFunction(() => document.querySelector('.list tbody tr') && !document.querySelector('.ov-table'), null, { polling: 'raf' })
      .then(() => page.evaluate((paint) => new Promise((r) => requestAnimationFrame(() => (paint
        ? setTimeout(() => r(performance.now() - window.__t0), 0) // METRIC=paint: 그 프레임이 그려진 바로 뒤(뒤로 미룬 한가한 일은 안 셈)
        : requestAnimationFrame(() => r(performance.now() - window.__t0))))), process.env.METRIC === 'paint')));
    await page.waitForTimeout(400);
  }
  await ctx.close();
  return out;
}

// FIRST=1: 로그인 → 현황 표 첫 그림만(조사자·관리자), 여러 갈래(VARIANTS) 번갈아 — 표본을 많이.
async function firstOnly(browser, v, who, pin) {
  const { ctx, page, net } = await newPage(browser, { width: 1440, height: 900 });
  if (process.env.NOFONT) await page.route(/cdn\.jsdelivr\.net/, (r) => r.abort()); // 글꼴 회선 빼고(가르기용)
  await page.goto(`http://127.0.0.1:${v.port}/`);
  await page.getByLabel('이름').selectOption(who);
  await page.getByLabel('PIN').fill(pin);
  await quiet(net, 500);
  if (process.env.CPU) await (await page.context().newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: Number(process.env.CPU) });
  await page.evaluate(() => (window.__t0 = performance.now()));
  await page.getByRole('button', { name: '들어가기' }).click();
  const t = await painted(page, PROBE);
  await ctx.close();
  return t;
}
if (process.env.FIRST) {
  const servers = await Promise.all(variants.map(startServer));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const r = Object.fromEntries(variants.map((v) => [v.name, { field: [], admin: [] }]));
  try {
    for (let i = 0; i < RUNS; i++) for (const v of i % 2 ? [...variants].reverse() : variants) {
      r[v.name].field.push(await firstOnly(browser, v, '김봉근', '1111'));
      r[v.name].admin.push(await firstOnly(browser, v, '배준호', '0000'));
    }
  } finally {
    await browser.close();
    for (const s of servers) s.kill();
  }
  console.log(`| who | ${variants.map((v) => v.name).join(' | ')} |`);
  for (const who of ['field', 'admin']) console.log(`| ${who} firstTable (n=${RUNS}) | ${variants.map((v) => median(r[v.name][who]).toFixed(1)).join(' | ')} |`);
  process.exit(0);
}

// FPS=1: 390px·CPU 4배 스크롤 fps만, 여러 갈래(VARIANTS) 번갈아.
if (process.env.FPS) {
  const servers = await Promise.all(variants.map(startServer));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const r = Object.fromEntries(variants.map((v) => [v.name, []]));
  try {
    for (let i = 0; i < RUNS; i++) for (const v of i % 2 ? [...variants].reverse() : variants) r[v.name].push(await scrollFps(browser, v));
  } finally {
    await browser.close();
    for (const s of servers) s.kill();
  }
  console.log(`| fps (n=${RUNS}) | ${variants.map((v) => `${v.name} ${median(r[v.name]).toFixed(1)} [${r[v.name].map((x) => x.toFixed(0)).join(' ')}]`).join(' | ')} |`);
  process.exit(0);
}

if (process.env.SWITCH) {
  const servers = await Promise.all(variants.map(startServer));
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const r = Object.fromEntries(variants.map((v) => [v.name, { field: [], admin: [] }]));
  try {
    for (let i = 0; i < RUNS; i++) {
      for (const v of i % 2 ? [...variants].reverse() : variants) {
        r[v.name].field.push(...(await switchOnly(browser, v, '김봉근', '1111', Number(process.env.SWITCH))));
        r[v.name].admin.push(...(await switchOnly(browser, v, '배준호', '0000', Number(process.env.SWITCH))));
      }
    }
  } finally {
    await browser.close();
    for (const s of servers) s.kill();
  }
  console.log(`| who | ${variants.map((v) => v.name).join(' | ')} |`);
  for (const who of ['field', 'admin']) console.log(`| ${who} switchMs (n=${r[variants[0].name][who].length}) | ${variants.map((v) => median(r[v.name][who]).toFixed(1)).join(' | ')} |`);
  process.exit(0);
}

const servers = await Promise.all(variants.map(startServer));
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const res = Object.fromEntries(variants.map((v) => [v.name, { field: [], admin: [], fps: [] }]));
try {
  for (let i = 0; i < RUNS; i++) {
    const order = i % 2 ? [...variants].reverse() : variants; // 번갈아(같은 부하에서)
    for (const v of order) {
      res[v.name].field.push(await openCity(browser, v, '김봉근', '1111'));
      res[v.name].admin.push(await openCity(browser, v, '배준호', '0000'));
      res[v.name].fps.push(await scrollFps(browser, v));
      console.error(`run ${i + 1} ${v.name} ok`);
    }
  }
} finally {
  await browser.close();
  for (const s of servers) s.kill();
}

const keys = ['firstTable', 'switchMs', 'bytes', 'reqs', 'ltCount', 'ltMs'];
const rows = [];
for (const who of ['field', 'admin']) {
  for (const k of keys) rows.push([`${who} ${k}`, ...variants.map((v) => median(res[v.name][who].map((r) => r[k])))]);
}
rows.push(['390px 4x scroll fps', ...variants.map((v) => median(res[v.name].fps))]);
console.log('| metric | before (median) | after (median) |\n|---|---|---|');
for (const [k, a, b] of rows) console.log(`| ${k} | ${+a.toFixed(1)} | ${+b.toFixed(1)} |`);
console.log(JSON.stringify(res));
