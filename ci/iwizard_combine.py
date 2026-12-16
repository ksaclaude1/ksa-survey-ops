"""178차(사용자 12-02 「같은 날에 현장조사, 영상 조사에 같은 이름이 있으면 그 etc랑 링크는 합쳐서 업로드할 거야. 같은날, 같은 조사자의
link는 여러 파일이 있으면 파일이름 뒤에 _{1}을 붙혀서 한폴더로 업로드」 · GPSLog·Log는 「현장조사 것만」 · etc 병합은 「GitHub 러너」):
실행기가 받은 조사DB 폴더에 같은 이름의 영상조사DB를 합친다 — Link는 같은 Link 폴더로(이름이 겹치면 _1, _2 …), etc.db는 러너가
합친 것으로 바꾸고(한쪽에만 있으면 그것), GPSLog·Log 등 나머지 영상조사 파일은 쓰지 않는다. iWizard에는 합친 폴더 하나만 넣는다."""
import json
import logging
import shutil
import time
import uuid
from pathlib import Path

SURVEY, VIDEO = '##조사데이터', '##영상조사데이터'
ETC_WAIT_S = 45 * 60


def result_dir(job: int, nonce: str) -> list[str]:
    """러너(ci/iwizard_etc.py)가 합친 etc.db·_result.json을 두는 Drive 자리."""
    return ['KSA_조사관리', '조사DB', 'iwizard_etc', str(job), nonce]


def folder(work: Path, top: str, stamp: str, name: str) -> Path:
    return work / top / f'{stamp}_{name}(조사DB)'


def overlap(names: list[str], videos: list[str]) -> list[str]:
    return [n for n in names if n in set(videos)]


def need_etc_merge(work: Path, stamp: str, names: list[str], videos: list[str]) -> list[str]:
    """둘 다 DB/etc.db가 있는 이름 — 이것만 러너가 합친다."""
    return [n for n in overlap(names, videos)
            if (folder(work, SURVEY, stamp, n) / 'DB' / 'etc.db').is_file() and (folder(work, VIDEO, stamp, n) / 'DB' / 'etc.db').is_file()]


def add_links(src: Path, dst: Path) -> list[str]:
    """src의 링크 파일을 dst로 복사 — 같은 이름이 있으면 이름 뒤에 _1, _2 …(대소문자 무시). 넣은 이름들."""
    if not src.is_dir():
        return []
    dst.mkdir(exist_ok=True)
    taken = {p.name.casefold() for p in dst.iterdir()}
    added = []
    for f in sorted(p for p in src.iterdir() if p.is_file()):
        target, i = f.name, 0
        while target.casefold() in taken:
            i += 1
            target = f'{f.stem}_{i}{f.suffix}'
        shutil.copy2(f, dst / target)
        taken.add(target.casefold())
        added.append(target)
    return added


def _copy_unique(src: Path, dst: Path) -> None:
    """src 파일을 dst로 — 같은 이름이 있으면 이름 뒤에 _1, _2 …(대소문자 무시)."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    taken = {p.name.casefold() for p in dst.parent.iterdir()}
    target, i = dst.name, 0
    while target.casefold() in taken:
        i += 1
        target = f'{dst.stem}_{i}{dst.suffix}'
    shutil.copy2(src, dst.parent / target)


def fold_days(work: Path, stamp: str, earlier: list[dict]) -> tuple[list[str], list[str]]:
    """12-09(사용자 「여러 날을 선택하면 제일 최근날에 선택한 차수의 DB를 한 폴더로 · etc도 제일 최근 날 거만」):
    앞선 날(earlier = [{day, names, videos}]) 폴더를 그 사람의 stamp(가장 최근 날) 폴더로 합친다. 최근 날부터 거슬러 —
    stamp 폴더가 없는 사람은 그 사람의 가장 최근 날 폴더를 통째로 옮겨 오고(그 날 DB\\etc.db 그대로), 있으면 DB 밖 파일만
    같은 자리로(이름이 겹치면 _1 …), DB(etc.db 등)는 가장 최근 것을 둔다. 돌려주는 것 = stamp에 있는 조사DB·영상조사DB 이름들."""
    for e in sorted(earlier, key=lambda x: x['day'], reverse=True):
        e_stamp = e['day'].replace('-', '')
        for top, names in ((SURVEY, e.get('names') or []), (VIDEO, e.get('videos') or [])):
            for n in names:
                src, dst = folder(work, top, e_stamp, n), folder(work, top, stamp, n)
                if not src.is_dir():
                    raise RuntimeError(f'missing_day_folder: {e_stamp} {n}')
                if not dst.exists():
                    shutil.copytree(src, dst)
                    continue
                for f in sorted(p for p in src.rglob('*') if p.is_file()):
                    rel = f.relative_to(src)
                    if rel.parts[0].casefold() == 'db':
                        continue
                    _copy_unique(f, dst / rel)
                logging.info('%s %s 폴더를 %s로 합침', e_stamp, n, stamp)
    names = sorted({p.name[len(stamp) + 1:-len('(조사DB)')] for p in (work / SURVEY).glob(f'{stamp}_*(조사DB)')}) if (work / SURVEY).is_dir() else []
    videos = sorted({p.name[len(stamp) + 1:-len('(조사DB)')] for p in (work / VIDEO).glob(f'{stamp}_*(조사DB)')}) if (work / VIDEO).is_dir() else []
    return names, videos


def combine(work: Path, stamp: str, names: list[str], videos: list[str], merged_etc: dict[str, Path]) -> list[Path]:
    """iWizard에 넣을 폴더들: 조사DB 전부(겹치는 이름은 영상조사를 합친 것) + 겹치지 않는 영상조사DB."""
    both = overlap(names, videos)
    # 178차 v3 안전장치(요청 7번 — 겹친 사람인데 병합 없이 지나감): 겹친 사람은 반드시 병합본으로. etc.db가 한쪽에만 있거나
    # 병합본이 없으면 올리지 않는다(한쪽 ETC가 말없이 빠지는 것보다 멈추는 게 낫다). 폴더는 아직 안 건드렸다.
    for n in both:
        s, v = folder(work, SURVEY, stamp, n), folder(work, VIDEO, stamp, n)
        has = ((s / 'DB' / 'etc.db').is_file(), (v / 'DB' / 'etc.db').is_file())
        if has == (True, True) and n not in merged_etc:
            raise RuntimeError(f'etc_merge_missing: {n} 병합본 없음')
        if has in ((True, False), (False, True)):
            raise RuntimeError(f'etc_one_side: {n} etc.db가 {"조사DB" if has[0] else "영상조사DB"}에만 있음')
    for n in both:
        s, v = folder(work, SURVEY, stamp, n), folder(work, VIDEO, stamp, n)
        add_links(v / 'Link', s / 'Link')
        if n in merged_etc:
            shutil.copyfile(merged_etc[n], s / 'DB' / 'etc.db')
    return ([folder(work, SURVEY, stamp, n) for n in names] +
            [folder(work, VIDEO, stamp, n) for n in videos if n not in both])


def place(paths: list[Path], dests: list[Path], job: int) -> list[Path]:
    """12-16(사용자 「C드라이브에 … 날짜별로 내려받아서 올릴 수 있게」·「그냥 KSA_조사DB 폴더에 날짜별로만」): 합친 폴더들을 각자 dests(C:\\KSA_조사DB\\{날짜})로
    옮긴다 — 영상조사DB만 있는 사람도 같은 꼴 {날짜}_{이름}(조사DB). 같은 이름이 이미 있으면(같은 날 다시 요청) 지우지 않고
    그 날짜 폴더의 _이전_{job}로 비켜 둔다. 반환 = iWizard에 넣을 새 경로들."""
    out = []
    for p, dest in zip(paths, dests, strict=True):
        dest.mkdir(parents=True, exist_ok=True)
        target = dest / p.name
        if target.exists():
            (dest / f'_이전_{job}').mkdir(exist_ok=True)
            shutil.move(str(target), str(dest / f'_이전_{job}' / p.name))
        shutil.move(str(p), str(target))
        out.append(target)
    return out


def fetch_merged_etc(broker, drive, job: dict, names: list[str], dest: Path, check, wait_s: float = ETC_WAIT_S,
                     sleep=time.sleep) -> dict[str, Path]:
    """러너에 etc.db 합치기를 맡기고(_result.json이 올 때까지) 합친 파일을 dest로 받는다."""
    nonce = str(uuid.uuid4())
    logging.info('Job %s etc 병합 요청 보내는 중', job['id'])
    broker._post({'action': 'iwizard_etc_merge', 'id': job['id'], 'claim_token': job['claim_token'], 'nonce': nonce})
    logging.info('Job %s etc 병합 요청 보냄 — 러너 결과 기다리는 중(보통 4~5분)', job['id'])
    deadline = time.monotonic() + wait_s
    path = result_dir(job['id'], nonce)
    while True:
        check()
        fid = drive.find_path(path)
        files = drive.children(fid) if fid else {}
        if '_result.json' in files:
            result = json.loads(drive.get_text(files['_result.json']))
            break
        if time.monotonic() >= deadline:
            raise RuntimeError('etc_merge_timeout')
        sleep(20)
    if not result.get('ok'):
        raise RuntimeError(f"etc_merge_failed: {str(result.get('error'))[:200]}")
    dest.mkdir(exist_ok=True)
    out = {}
    for n in result.get('merged') or []:
        if n in names and f'{n}_etc.db' in files:
            out[n] = dest / f'{len(out)}_etc.db'
            drive.download(files[f'{n}_etc.db'], str(out[n]))
    if set(out) != set(names):  # 실행기가 둘 다 받은 이름인데 러너가 못 찾았으면 영상 etc가 빠진다 — 올리지 않는다
        raise RuntimeError('etc_merge_incomplete')
    return out


def fetch_checked(fetch_list, folders: list[str], root: Path, download, check, retries: int = 3, wait_s: int = 60,
                  sleep=time.sleep) -> dict:
    """12-15(사용자 「빠진 파일이나 용량이 누락되면 클라우드랑 맞춰질 때까지 3번 다시 받고 아니면 알려줘」):
    받은 뒤 폴더마다 클라우드 목록과 개수·용량을 맞춰 본다(내용은 download가 md5로 이미 확인). 안 맞으면 wait_s 뒤 목록부터
    다시 — 처음 + retries번. 끝까지 안 맞으면 무엇이 안 맞는지 적어 RuntimeError(요청이 실패로 바뀌어 웹 요청 목록에 보인다).
    root는 이 요청만의 새 폴더라 클라우드와 다른 파일·클라우드에 없는 파일은 지우고 다시 받는다. 반환 = 마지막 받기 결과."""
    prefixes = [f'{fo}/' for fo in folders]
    mine = lambda p: any(p.startswith(x) for x in prefixes)  # noqa: E731
    for attempt in range(retries + 1):
        listing = fetch_list()
        selected = [f for f in listing['files'] if mine(f['path'])]
        gaps = [f'{fo}: 클라우드에 파일 없음' for fo in folders if not any(f['path'].startswith(f'{fo}/') for f in selected)]
        gaps += [f'{p}: 클라우드에 내용이 없거나 받을 수 없는 이름' for p in listing.get('excluded') or [] if mine(p)]
        result = download({**listing, 'files': selected}, str(root), fetch_list, lambda *_: check())
        gaps += [f'{p}: 받기 실패' for p in result['failed']]
        for p in result['conflicts']:
            gaps.append(f'{p}: 받아 둔 파일이 클라우드와 다름')
            (root / p).unlink(missing_ok=True)
        want = {f['path']: int(f['size']) for f in selected}
        bad = set(result['failed']) | set(result['conflicts'])
        for fo in folders:
            base = root / fo
            have = ({f'{fo}/{x.relative_to(base).as_posix()}': x.stat().st_size
                     for x in base.rglob('*') if x.is_file() and not x.name.endswith('.part')} if base.is_dir() else {})
            for p, size in want.items():
                if not p.startswith(f'{fo}/') or p in bad:
                    continue
                if p not in have:
                    gaps.append(f'{p}: 안 받아짐')
                elif have[p] != size:
                    gaps.append(f'{p}: 용량 다름(클라우드 {size:,} / 받은 {have[p]:,})')
                    (root / p).unlink()
            for p in sorted(set(have) - set(want)):
                gaps.append(f'{p}: 클라우드에 없는 파일')
                (root / p).unlink()
        if not gaps:
            logging.info('클라우드와 대조 OK: 폴더 %d개 · 파일 %d개 · %s바이트', len(folders), len(want), f'{sum(want.values()):,}')
            return result
        logging.warning('클라우드와 대조 %d번째 안 맞음 %d건: %s', attempt + 1, len(gaps), ' | '.join(gaps[:5]))
        if attempt < retries:
            for _ in range(max(1, wait_s // 10)):
                check()
                sleep(min(10, wait_s))
    more = f' 외 {len(gaps) - 5}건' if len(gaps) > 5 else ''
    raise RuntimeError(f'download_mismatch({retries}번 다시 받아도 클라우드와 다름): ' + ' | '.join(gaps[:5]) + more)
