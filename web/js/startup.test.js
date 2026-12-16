// 15차: index.html의 <link rel="modulepreload">가 main.js의 정적 import 전부와 같은지 — 모듈을 더하거나 빼면 이 목록도
// 같이 고쳐야 한다(빠지면 그 모듈만 늦게 받아 단계가 다시 깊어지고, 남으면 안 쓰는 파일을 받는다).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';

const WEB = new URL('../', import.meta.url);
const read = (p) => readFileSync(new URL(p, WEB), 'utf8');

function staticGraph(entry, readFile = read) {
  const seen = new Set();
  const walk = (p) => {
    if (seen.has(p)) return;
    seen.add(p);
    // import … from · export … from · 부수효과 import './x.js' 모두
    for (const m of readFile(p).matchAll(/^(?:import|export)\s[^'"]*?from\s+'(\.[^']+)'|^import\s+'(\.[^']+)'/gm)) walk(posix.join(posix.dirname(p), m[1] ?? m[2]));
  };
  walk(entry);
  seen.delete(entry);
  return seen;
}

test('import 그래프는 export … from·부수효과 import도 따라간다', () => {
  const files = {
    'js/main.js': "import { a } from './a.js';\nimport './side.js';\n",
    'js/a.js': "export { b } from './b.js';\n",
    'js/b.js': '',
    'js/side.js': '',
  };
  assert.deepEqual(staticGraph('js/main.js', (p) => files[p]), new Set(['js/a.js', 'js/b.js', 'js/side.js']));
});

test('modulepreload 목록 = main.js 정적 import 전부', () => {
  const html = read('index.html');
  const listed = [...html.matchAll(/<link rel="modulepreload" href="([^"]+)">/g)].map((m) => m[1]);
  assert.equal(new Set(listed).size, listed.length, '같은 모듈이 두 번');
  assert.deepEqual(new Set(listed), staticGraph('js/main.js'));
});

// 21차: 화면 버전은 한 곳(version.js)에서 — index.html meta와 같아야 한다(배포 때 둘 다 올린다).
test('화면 버전: version.js = index.html <meta name="app-version">', () => {
  const v = /APP_VERSION = '([^']+)'/.exec(read('js/version.js'))?.[1];
  const meta = /<meta name="app-version" content="([^"]+)">/.exec(read('index.html'))?.[1];
  assert.ok(v);
  assert.equal(meta, v);
});

// 21차(사용자 확인): 링크 경량 파일(.ksl)은 지도 표시 전용 — 가져오기 매칭·연장·link_count·메인도로 계산은 원본 SHP만 읽는다.
test('계산 모듈은 경량 파일 풀기(lib/ksl.js)를 import하지 않는다', () => {
  for (const m of ['js/lib/importplan.js', 'js/lib/linkmatch.js', 'js/lib/links.js', 'js/lib/mainroad.js', 'js/lib/shp.js']) {
    const g = staticGraph(m);
    assert.ok(!g.has('js/lib/ksl.js') && !g.has('js/ui/linkcompact.js'), m);
  }
});

// 21차: Cloudflare Pages _headers — 화면 파일은 매번 다시 확인(no-cache). 배포(robocopy)가 빼는 건 *.test.js·*.helper.js·fixtures뿐이라 들어간다.
test('_headers: /, /index.html, /js/*, /css/* 는 Cache-Control: no-cache', () => {
  const h = read('_headers');
  for (const p of ['/', '/index.html', '/js/*', '/css/*']) assert.ok(`\n${h}`.includes(`\n${p}\n  Cache-Control: no-cache\n`), p);
});
