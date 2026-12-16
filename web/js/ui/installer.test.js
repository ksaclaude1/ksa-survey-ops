// 9차 업로더 설치: 패널 상태 전이·ping 판정·설정 한 줄·올릴 파일 준비(sha256 맞춤) — DOM·실제 업로드는 e2e.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { INITIAL, installerStep, pingExe, pingInfo, exeNameOf, fetchInstaller, updateOfferVersion, markOffered, offerSeen, installerLine, installerVersionNote, installerFiles, mb, shaMatches, lnaHint, MAX_INSTALLER_BYTES } from './installer.js';

const run = (...events) => events.reduce(installerStep, INITIAL);

test('panel_state_machine: ping 실패면 패널, 다시 확인 실패면 안내 문구, 성공·닫기면 처음으로', () => {
  assert.deepEqual(run({ type: 'check' }), { ...INITIAL, checking: true });
  const dead = run({ type: 'check' }, { type: 'dead' });
  assert.equal(dead.panel, true);
  assert.equal(dead.checking, false);
  assert.equal(dead.msg, '');
  // 패널이 열린 채 다시 확인 → 또 실패면 한 줄 안내
  const again = installerStep(installerStep(dead, { type: 'check' }), { type: 'dead' });
  assert.match(again.msg, /아직 업로더가 응답하지 않습니다/);
  // 다시 확인 → 성공이면 패널 닫힘(호출 쪽이 exe 화면을 연다)
  assert.deepEqual(installerStep(installerStep(again, { type: 'check' }), { type: 'alive' }), INITIAL);
  assert.deepEqual(installerStep(again, { type: 'close' }), INITIAL);
});

test('panel_download_states: 정보·내려받기 진행·실패 문구', () => {
  const s = run({ type: 'dead' }, { type: 'info', info: { name: 'KSA_Uploader.exe', size: 10 } }, { type: 'dl_start' });
  assert.equal(s.dl, 'busy');
  assert.equal(installerStep(s, { type: 'dl_done' }).dl, 'done');
  const err = installerStep(s, { type: 'dl_error', msg: 'x' });
  assert.deepEqual([err.dl, err.msg, err.panel], ['error', 'x', true]);
  assert.equal(run({ type: 'dead' }, { type: 'info', info: null }).info, null); // 관리자가 아직 안 올림
});

test('ping_exe: ksa-uploader 응답만 true, 거부·다른 앱·오류 상태는 false', async () => {
  const ok = async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:47615/api/ping');
    assert.ok(init.signal);
    return new Response(JSON.stringify({ app: 'ksa-uploader' }));
  };
  assert.equal(await pingExe(ok), true);
  assert.equal(await pingExe(async () => new Response(JSON.stringify({ app: 'other' }))), false);
  assert.equal(await pingExe(async () => new Response('{}', { status: 403 })), false);
  assert.equal(await pingExe(async () => { throw new TypeError('Failed to fetch'); }), false);
  // 시간 초과(응답 없음) — 짧게
  assert.equal(await pingExe((_u, init) => new Promise((_r, rej) => init.signal.addEventListener('abort', () => rej(init.signal.reason))), 20), false);
});

test('installer_line: 이름·크기·날짜·sha 앞 8자리', () => {
  assert.equal(installerLine(null), '업로더: 아직 안 올림');
  const line = installerLine({ name: 'KSA_Uploader.exe', size: 9.6 * 1024 * 1024, modified: '2026-11-05T03:00:00Z', sha256: '1a2b3c4d'.repeat(8) });
  assert.match(line, /^업로더: KSA_Uploader\.exe · 9\.6 MB · 2026-11-0\d · sha256 1a2b3c4d$/);
  assert.equal(mb(10 * 1024 * 1024), '10.0 MB');
});

test('installer_line_version (43차): 버전이 있으면 끝에 vNN, 없으면 스스로 안 바뀐다는 안내', () => {
  const info = { name: 'KSA_Uploader.exe', size: 1024 * 1024, modified: null, sha256: 'ab'.repeat(32), version: '20' };
  assert.match(installerLine(info), / · sha256 abababab · v20$/);
  assert.equal(installerVersionNote(info), null);
  assert.match(installerVersionNote({ ...info, version: undefined }), /스스로 바꾸지 않습니다/);
  assert.equal(installerVersionNote(null), null);
});

test('installer_files: sha256이 없으면 만들고, 있으면 exe와 맞아야 한다', async () => {
  const exeBytes = new Uint8Array([1, 2, 3, 4]);
  const sha = createHash('sha256').update(exeBytes).digest('hex');
  const exe = new File([exeBytes], 'ksa_uploader.exe');

  const made = await installerFiles([exe]);
  assert.equal(made.sha, sha);
  assert.deepEqual(made.files.map((f) => f.name), ['KSA_Uploader.exe', 'KSA_Uploader.exe.sha256']);
  assert.equal(made.files[0].md5, createHash('md5').update(exeBytes).digest('hex'));
  assert.equal(await made.files[1].blob.text(), `${sha}\r\n`);

  const given = await installerFiles([exe, new File([`${sha.toUpperCase()}\r\npython=3.12\r\n`], 'KSA_Uploader.exe.sha256')]);
  assert.match(await given.files[1].blob.text(), /python=3\.12/); // 고른 파일 그대로

  await assert.rejects(installerFiles([exe, new File(['0'.repeat(64)], 'KSA_Uploader.exe.sha256')]), /맞지 않습니다/);
  await assert.rejects(installerFiles([new File(['x'], 'other.exe')]), /골라 주세요/);
});

test('popup_blocked_keeps_panel: exe는 답했는데 새 탭이 막히면 패널을 열어 둔 채 직접 링크', () => {
  const s = run({ type: 'check' }, { type: 'blocked' });
  assert.deepEqual([s.panel, s.blocked, s.checking], [true, true, false]);
  assert.deepEqual(installerStep(s, { type: 'close' }), INITIAL);
  assert.equal(run({ type: 'dead' }, { type: 'lna', lna: 'denied' }).lna, 'denied');
});

test('lna_hint: 차단이면 사이트 설정 안내, 아니면 허용 질문 안내', () => {
  assert.match(lnaHint('denied'), /사이트 설정 → 로컬 네트워크 액세스/);
  assert.match(lnaHint('prompt'), /\[허용\]을 누른 뒤/);
  assert.match(lnaHint(null), /\[허용\]을 누른 뒤/);
});

test('sha_matches: info의 sha256과 받은 바이트 비교(없으면 통과)', async () => {
  const buf = new Uint8Array([9, 8, 7]).buffer;
  const sha = createHash('sha256').update(new Uint8Array(buf)).digest('hex');
  assert.equal(await shaMatches({ sha256: sha }, buf), true);
  assert.equal(await shaMatches({ sha256: '0'.repeat(64) }, buf), false);
  assert.equal(await shaMatches({ size: 3 }, buf), true);
  assert.equal(await shaMatches(null, buf), true);
});

test('installer_files_size_cap: 50 MB 넘는 exe는 읽기 전에 거절', async () => {
  const big = { name: 'KSA_Uploader.exe', size: MAX_INSTALLER_BYTES + 1, arrayBuffer: () => assert.fail('읽으면 안 됨') };
  await assert.rejects(installerFiles([big]), /50 MB/);
});

test('업로더 팝업: 브라우저 창 가운데, 화면보다 크지 않게', async () => {
  const { exePopupFeatures } = await import('./installer.js');
  assert.equal(
    exePopupFeatures({ availWidth: 1920, availHeight: 1080 }, { screenX: 0, screenY: 0, outerWidth: 1920, outerHeight: 1080 }),
    'popup=yes,width=520,height=720,left=700,top=180',
  );
  const small = exePopupFeatures({ availWidth: 500, availHeight: 600 }, { screenX: 0, screenY: 0, outerWidth: 500, outerHeight: 600 });
  assert.match(small, /width=460,height=540,left=20,top=30/);
});


// 53차: 새 업로더 안내 — exe가 떠 있고(ping) 서버 판보다 낮거나 판을 안 알려 주면(v22 이전) 안내, 사람·판마다 하루 한 번.
test('b53_ping_info_reports_version_or_null', async () => {
  const res = (body, status = 200) => async () => new Response(JSON.stringify(body), { status });
  assert.deepEqual(await pingInfo(res({ app: 'ksa-uploader', version: 22 })), { app: 'ksa-uploader', version: 22 });
  assert.deepEqual(await pingInfo(res({ app: 'ksa-uploader' })), { app: 'ksa-uploader' });
  assert.equal(await pingInfo(res({ app: 'other' })), null);
  assert.equal(await pingInfo(res({}, 403)), null);
  assert.equal(await pingInfo(async () => { throw new TypeError('Failed to fetch'); }), null);
});

test('b53_update_offer_version_compare', () => {
  const info = { version: '22', sha256: 'a'.repeat(64) };
  assert.equal(updateOfferVersion({ app: 'ksa-uploader', version: 21 }, info), 22); // 낮음 → 안내
  assert.equal(updateOfferVersion({ app: 'ksa-uploader' }, info), 22); // 판을 안 알려 줌 = v22 이전
  assert.equal(updateOfferVersion({ app: 'ksa-uploader', version: 22 }, info), null); // 같음
  assert.equal(updateOfferVersion({ app: 'ksa-uploader', version: 23 }, info), null); // 더 새것
  assert.equal(updateOfferVersion(null, info), null); // exe가 안 떠 있음 → 조르지 않는다
  assert.equal(updateOfferVersion({ app: 'ksa-uploader', version: 21 }, null), null); // 관리자가 안 올림
  assert.equal(updateOfferVersion({ app: 'ksa-uploader', version: 21 }, { version: undefined }), null); // 판 없는 빌드
  assert.equal(updateOfferVersion({ app: 'ksa-uploader', version: 21 }, { version: 'v23' }), 23);
  assert.equal(updateOfferVersion({ app: 'ksa-uploader', version: 21 }, { version: 'x' }), null);
});

test('b53_offer_once_per_version_per_user_per_day', () => {
  const store = new Map();
  const ls = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
  assert.equal(offerSeen('김봉근', 22, '2026-11-09', ls), false);
  markOffered('김봉근', 22, '2026-11-09', ls);
  assert.equal(offerSeen('김봉근', 22, '2026-11-09', ls), true);
  assert.equal(offerSeen('김봉근', 23, '2026-11-09', ls), false); // 새 판은 그날 또
  assert.equal(offerSeen('김봉근', 22, '2026-11-10', ls), false); // 다음 날 또
  assert.equal(offerSeen('배준호', 22, '2026-11-09', ls), false); // 사람마다
  markOffered('배준호', 22, '2026-11-09', ls);
  assert.equal(offerSeen('김봉근', 22, '2026-11-09', ls), true); // 다른 사람 기록이 지우지 않는다
  const broken = { getItem: () => { throw new Error('막힘'); }, setItem: () => { throw new Error('막힘'); } };
  assert.equal(offerSeen('김봉근', 22, '2026-11-09', broken), false); // 저장소가 막혀도 던지지 않는다
  markOffered('김봉근', 22, '2026-11-09', broken);
  store.set('ksa_update_offer', '{깨짐');
  assert.equal(offerSeen('김봉근', 22, '2026-11-09', ls), false);
});

// 55차: exe 이름에 판 번호 — KSA_Uploader_vNN.exe는 같은 이름 .sha256의 version= 줄이 NN이어야 올린다(옛 이름은 예전처럼).
test('b55_installer_files_versioned_name_must_match_sha_version', async () => {
  const bytes = new Uint8Array([5, 6, 7]);
  const sha = createHash('sha256').update(bytes).digest('hex');
  const shaFile = (name, version) => new File([`${sha}\r\npython=3.12 pyinstaller=6\r\n${version ? `version=${version}\r\n` : ''}`], name);

  const ok = await installerFiles([new File([bytes], 'ksa_uploader_V23.EXE'), shaFile('KSA_Uploader_v23.exe.sha256', 23)]);
  assert.deepEqual(ok.files.map((f) => f.name), ['KSA_Uploader_v23.exe', 'KSA_Uploader_v23.exe.sha256']);
  assert.match(await ok.files[1].blob.text(), /version=23/);

  const exe = new File([bytes], 'KSA_Uploader_v23.exe');
  const modal = (re) => (e) => e.modal === true && re.test(e.message);
  await assert.rejects(installerFiles([exe, shaFile('KSA_Uploader_v23.exe.sha256', 22)]), modal(/exe 이름은 v23인데 \.sha256의 판\(version=\)은 v22입니다/));
  await assert.rejects(installerFiles([exe, shaFile('KSA_Uploader_v23.exe.sha256')]), modal(/판\(version=\)은 없음입니다/));
  await assert.rejects(installerFiles([exe]), modal(/KSA_Uploader_v23\.exe\.sha256도 같이 골라 주세요/));
  await assert.rejects(installerFiles([exe, shaFile('KSA_Uploader.exe.sha256', 23)]), modal(/\.sha256도 같이/)); // 다른 이름의 .sha256은 짝이 아니다
  await assert.rejects(installerFiles([exe, new File(['0'.repeat(64) + '\r\nversion=23\r\n'], 'KSA_Uploader_v23.exe.sha256')]), /맞지 않습니다/);
  await assert.rejects(installerFiles([exe, new File([bytes], 'KSA_Uploader_v24.exe')]), /하나만/);
  for (const bad of ['KSA_Uploader_v023.exe', 'KSA_Uploader_v.exe', 'KSA_Uploader_v23.exe.exe']) {
    await assert.rejects(installerFiles([new File([bytes], bad)]), /KSA_Uploader_vNN\.exe를 골라 주세요/, bad);
  }
  // 옛 고정 이름은 예전처럼(.sha256 없어도, version= 줄 없어도)
  const legacy = await installerFiles([new File([bytes], 'KSA_Uploader.exe')]);
  assert.deepEqual(legacy.files.map((f) => f.name), ['KSA_Uploader.exe', 'KSA_Uploader.exe.sha256']);
});

test('b55_exe_name_of: 서버가 준 이름(모양이 맞을 때만), 아니면 옛 고정 이름', () => {
  assert.equal(exeNameOf({ name: 'KSA_Uploader_v23.exe' }), 'KSA_Uploader_v23.exe');
  assert.equal(exeNameOf({ name: 'KSA_Uploader.exe' }), 'KSA_Uploader.exe');
  for (const info of [undefined, null, 'error', {}, { name: '../evil.exe' }, { name: 'KSA_Uploader_v23.bat' }]) assert.equal(exeNameOf(info), 'KSA_Uploader.exe');
});

test('b55_fetch_installer_saves_with_server_name: 내려받은 파일 이름 = installer_info 이름(sha가 안 맞아 다시 물으면 새 이름)', async () => {
  const bytes = new Uint8Array([1, 2, 3]).buffer;
  const sha = createHash('sha256').update(new Uint8Array(bytes)).digest('hex');
  const saved = [];
  const save = async (_dir, name) => saved.push(name);
  await fetchInstaller({ name: 'KSA_Uploader_v23.exe', sha256: sha }, () => {}, { getBytes: async () => bytes, save });
  assert.deepEqual(saved, ['KSA_Uploader_v23.exe']);
  const infos = [];
  await fetchInstaller({ name: 'KSA_Uploader_v23.exe', sha256: '0'.repeat(64) }, (i) => infos.push(i),
    { getBytes: async () => bytes, getInfo: async () => ({ name: 'KSA_Uploader_v24.exe', sha256: sha }), save });
  assert.deepEqual(saved, ['KSA_Uploader_v23.exe', 'KSA_Uploader_v24.exe']);
  assert.equal(infos.length, 1);
});
