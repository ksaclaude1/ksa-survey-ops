// 21차: 링크 경량 파일(.ksl, lib/ksl.js) — 지도 표시 전용. 원본 링크 SHP·DBF는 Drive에 그대로 두고 모든 계산(가져오기 매칭·
// 연장·link_count·[링크 SHP 열기]·매일 계산 엔진)은 원본만 쓴다. 여기 것은 map.js 자동 불러오기와, 가져오기 뒤 경량 파일 만들기뿐.
import { call, callBytes, sendChunk } from '../api.js';
import { UPLOAD_CHUNK_BYTES } from '../config.js';
import { linkJob } from '../lib/ksl.js';

// 29차: 경량 파일을 못 만들거나 못 올렸을 때 안내 줄에 보이는 이유(코드 → 한국어) — 예전엔 조용히 넘어가서, 관리자가 열 때마다
// 원본을 다시 읽고 다시 만들어도 왜 그런지 알 수 없었다. 코드도 괄호로 같이 보인다(운영 로그를 못 볼 때 원인을 바로 알게).
const COMPACT_FAIL = {
  forbidden: '관리자만 저장할 수 있습니다',
  stale_compact: '그사이 원본 링크 SHP가 바뀌었습니다 — 도시를 다시 열면 새로 만듭니다',
  too_large: '경량 파일이 너무 큽니다',
  quota: 'Drive 저장 공간이 부족합니다',
  stale: '업로드 주소가 만료됐습니다',
  bad_request: '서버가 받지 않았습니다 — 서버(Edge 함수)가 21차 이전 판일 수 있습니다',
  md5: '올린 파일 확인값(md5)이 다릅니다',
  no_progress: 'Drive가 조각을 받지 않습니다',
  offline: '인터넷 연결이 끊겼습니다',
  timeout: '서버 응답이 늦습니다',
  internal: 'Drive·서버 오류',
  bad_parts: '링크 SHP의 파트·점 모양을 옮길 수 없습니다',
  bad_coords: '링크 좌표에 숫자가 아닌 값이 있습니다',
  bad_ksl: '만든 파일을 다시 풀어 보니 맞지 않습니다',
  bad_md5: '원본 md5가 이상합니다',
  no_links: '올린 링크 SHP가 없습니다',
  unauthorized: '로그인이 끝났습니다 — 다시 로그인해 주세요',
  limit: '요청이 너무 잦습니다 — 잠시 뒤 다시',
  no_root: 'Drive 폴더(KSA_조사관리)를 찾을 수 없습니다',
  not_found: '도시나 파일을 찾을 수 없습니다',
  placeholder_name: 'Drive에 같은 이름의 덜 올라간 파일이 있습니다',
  encode: '경량 파일을 만들지 못했습니다',
};

/** 오류(code 또는 message) → "이유 (코드)". */
export function compactFailText(e) {
  const code = String(e?.code ?? e?.message ?? 'unknown');
  return `${COMPACT_FAIL[code] ?? '알 수 없는 오류'} (${code})`;
}

const stemOf = (name) => name.slice(0, name.lastIndexOf('.')).toLowerCase();

/** 이름·md5가 있는 파일 목록 → 지도가 쓰는 링크 SHP·같은 이름 DBF 한 쌍(이름에 link가 든 것 먼저) 또는 null. */
export function pickLinkPair(files) {
  const dbfs = new Map(files.filter((f) => /\.dbf$/i.test(f.name)).map((f) => [stemOf(f.name), f]));
  const shps = files.filter((f) => /\.shp$/i.test(f.name) && dbfs.has(stemOf(f.name)));
  const shp = shps.find((f) => /link/i.test(f.name)) ?? shps[0];
  return shp ? { shp, dbf: dbfs.get(stemOf(shp.name)) } : null;
}

/**
 * linkJob(lib/ksl.js)을 module worker에서 — 화면 스레드가 1~2초 멈추지 않게(20차). 바이트는 복사해 넘긴다(넘겨주면 worker를
 * 못 띄웠을 때 되읽을 바이트도, 보관할 바이트도 없다). worker를 못 만들거나 로드·결과 받기에 실패하면 화면 스레드에서 그대로.
 * hold(stop) = 부르는 쪽이 끝낼 수 있게(stop() → worker 끝, promise는 'cancelled').
 */
export function runLinkJob(msg, hold = () => {}) {
  let w;
  try {
    w = new Worker(new URL('../lib/linkworker.js', import.meta.url), { type: 'module' });
  } catch {
    return Promise.resolve().then(() => linkJob(msg));
  }
  return new Promise((resolve, reject) => {
    hold(() => reject(Object.assign(new Error('cancelled'), { code: 'cancelled' })));
    w.onmessage = ({ data }) => (data.error ? reject(Object.assign(new Error(data.error), { code: data.code })) : resolve(data));
    w.onerror = (e) => {
      e?.preventDefault?.();
      linkJob(msg).then(resolve, reject);
    };
    w.onmessageerror = w.onerror; // 리뷰 M3(20차)
    w.postMessage(msg);
  }).finally(() => w.terminate());
}

/** 만든 경량 파일 {name, bytes, md5}를 그 도시 네트워크_링크 폴더로(관리자 — asset_sessions kind link_compact, 서버가 옛 .ksl을 지운다).
 * 같은 이름·md5가 이미 있으면 서버가 skip. 실패는 throw — 부르는 쪽은 무시해도 된다(다음에 관리자가 도시를 열면 다시). */
export async function putCompact(cityId, { name, bytes, md5 }) {
  const { results } = await call('asset_sessions', { city_id: cityId, files: [{ kind: 'link_compact', name, size: bytes.length, md5 }] });
  const r = results?.[0];
  if (!r || r.skip) return;
  const blob = new Blob([bytes]);
  for (let start = 0; ; ) {
    const res = await sendChunk({ url: r.url, start, total: bytes.length }, blob.slice(start, start + UPLOAD_CHUNK_BYTES));
    if (res.done) {
      if (res.md5 && res.md5 !== md5) throw new Error('md5');
      return;
    }
    if (!(res.next > start)) throw new Error('no_progress');
    start = res.next;
  }
}

/** 가져오기에서 링크 SHP를 올린 뒤(원본 그대로) — 같은 바이트로 경량 파일도 만들어 올린다. files = {name, md5, file}. 실패는 조용히. */
// 리뷰 M6: 실패를 삼키지 않는다 — 오류(code)를 돌려준다(성공·링크 없음 = null). 가져오기 결과 줄이 이유를 보인다.
export function compactFromFiles(cityId, files) {
  const pair = pickLinkPair(files.filter((f) => f.md5 && f.file));
  if (!pair) return Promise.resolve(null);
  const src = [pair.shp.md5, pair.dbf.md5];
  return Promise.all([pair.shp.file.arrayBuffer(), pair.dbf.file.arrayBuffer()])
    .then(([shp, dbf]) => runLinkJob({ shp, dbf, md5s: [], encode: src }))
    .then((out) => {
      if (!out.ksl) throw Object.assign(new Error(out.kslError ?? 'encode'), { code: out.kslError ?? 'encode' });
      return putCompact(cityId, out.ksl);
    })
    .then(
      () => null,
      (e) => {
        console.warn('링크 경량 파일', e?.code ?? e?.message);
        return e;
      },
    );
}

// 링크 바이트 브라우저 보관(Cache Storage) — map.js 자동 불러오기와 [지금 만들기]가 같이 쓴다(리뷰 M7). 열쇠 = (도시, 이름, md5).
export const LINK_CACHE = 'ksa-links-v1';
export const cacheDir = (cityId) => `/__ksa_links/${cityId}/`;
export const cacheKey = (cityId, f) => `${cacheDir(cityId)}${encodeURIComponent(f.name.toLowerCase())}`;
/** 보관본(md5가 같을 때만) 바이트 또는 null — 보관할 때 이미 md5를 확인했다. 못 열면(사생활 보호 모드 등) null. */
export async function cachedBytes(cityId, f) {
  try {
    const hit = await (await globalThis.caches.open(LINK_CACHE)).match(`${cacheKey(cityId, f)}?md5=${f.md5}`);
    return hit ? await hit.arrayBuffer() : null;
  } catch {
    return null;
  }
}

const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;

/** 29차 [도시 설정] [지금 만들기]: 그 도시 원본 링크 SHP·DBF로 경량 파일을 만들어 올린다 — 도시 탭을 여는 것과 같은 만들기.
 * 리뷰 M7: 이 브라우저에 md5가 같은 원본 보관본이 있으면 그것을(안 받는다). step(문구) = 진행 표시. 실패는 throw(code). */
export async function buildCompact(cityId, step = () => {}) {
  step('원본 목록 확인 중…');
  const { files } = await call('link_files', { city_id: cityId }, { timeout: 60_000 });
  const pair = pickLinkPair(files);
  if (!pair) throw Object.assign(new Error('no_links'), { code: 'no_links' });
  const src = [pair.shp.md5, pair.dbf.md5];
  const kept = await Promise.all([pair.shp, pair.dbf].map((f) => cachedBytes(cityId, f)));
  const need = [pair.shp, pair.dbf].filter((f, i) => !kept[i]);
  step(need.length ? `원본 받는 중… (${need.map((f) => `${f.name} ${mb(f.size)}`).join(' · ')})` : '이 브라우저에 보관된 원본으로 만드는 중…');
  const [shp, dbf] = await Promise.all([pair.shp, pair.dbf].map((f, i) => kept[i] ?? callBytes('asset_get', { city_id: cityId, kind: 'link', name: f.name })));
  step('경량 파일 만드는 중…');
  const out = await runLinkJob({ shp, dbf, md5s: kept.map((k, i) => (k ? null : src[i])), encode: src });
  if (!out.ksl) throw Object.assign(new Error(out.kslError ?? 'encode'), { code: out.kslError ?? 'encode' });
  step(`Drive에 올리는 중… (${mb(out.ksl.bytes.length)})`);
  await putCompact(cityId, out.ksl);
}
