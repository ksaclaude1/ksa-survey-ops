"""12-09 [N1 업로드](관리자 업로더): iWizard 「NAVER x KSA > OCI > OCI 데이터 업로드」로 그날 공사정보(N1_road_control) 폴더를 올린다.
사용자: 「키고 팝업 한번 로그인 하고 팝업 한 번 뜨는 건 기존 거랑 똑같고 … 업로드 PAR, 업로드 경로, 대상 폴더, 업로드명 입력하고 시작」 ·
업로드 경로 /delivery/road_control · 업로드명 {날짜}_1(업로드 중간에 끊긴 뒤 다시는 {날짜}_1_R1, _R2 … — 하나도 안 올라갔으면 같은 이름으로 다시) · PAR는 [설정] → N1 업로드(OCI) PAR(매달 바뀜).
화면 구조(12-09 이 PC iWizard에서 읽음): 업로드 PAR = 이름 없는 Edit 첫째, 업로드 경로 = ComboBox, 대상 폴더 = txtPath, 업로드명 = 이름 없는 Edit 마지막."""
import logging
import re
import shutil
import time
import zipfile
from pathlib import Path

N1_REMOTE = '/delivery/road_control'
TITLE = 'OCI 데이터 업로드'


def n1_dir(root: str, dday: str) -> Path:
    """{받는 곳}/N1_Road_control/N1_road_control_{날}/N1_road_control_{날} — iWizard [대상 폴더]."""
    return Path(root) / 'N1_Road_control' / f'N1_road_control_{dday}' / f'N1_road_control_{dday}'


def upload_name(dday: str, failures: int) -> str:
    return f'{dday}_1' + (f'_R{failures}' if failures > 0 else '')


def extract_n1(zip_path: Path, root: str, dday: str) -> Path:
    """공사정보 zip(N1_road_control_{날}/…geojson · …_SHP/…)을 {받는 곳}/N1_Road_control/N1_road_control_{날}/로 푼다. 폴더 밖 경로는 거절."""
    dest = Path(root) / 'N1_Road_control' / f'N1_road_control_{dday}'
    # 12-17 점검: 임시 폴더에 다 푼 뒤 이름만 바꾼다 — 예전엔 풀다 끊기면 반쯤 푼 폴더를 다음 번이 그대로 믿고 올렸다
    tmp = dest.with_name(dest.name + '.part')
    shutil.rmtree(tmp, ignore_errors=True)
    tmp.mkdir(parents=True)
    try:
        base = tmp.resolve()
        with zipfile.ZipFile(zip_path) as z:
            for m in z.infolist():
                target = (tmp / m.filename).resolve()
                if base not in target.parents and target != base:
                    raise RuntimeError(f'zip 경로가 이상합니다: {m.filename}')
            z.extractall(tmp)
        if not (tmp / f'N1_road_control_{dday}').is_dir():
            raise RuntimeError(f'공사정보 zip 안에 N1_road_control_{dday} 폴더가 없습니다')
        if dest.exists():  # 앞서 반쯤 푼 것(대상 폴더가 없어서 다시 받은 경우) — 새것으로 바꾼다
            shutil.rmtree(dest)
        tmp.rename(dest)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return n1_dir(root, dday)


def _edits(window):
    """이름 없는 Edit들(검색칸·로그·txtPath 빼고) — [업로드 PAR, 업로드명] 순서."""
    return [e for e in window.descendants(control_type='Edit')
            if not e.element_info.automation_id]


def _set(edit, value: str) -> None:
    try:
        edit.iface_value.SetValue(value)
    except Exception:  # noqa: BLE001 — Value 패턴이 없으면 입력으로
        edit.set_edit_text(value)


def fill_form(window, par: str, folder: Path, name: str) -> None:
    """OCI 데이터 업로드 화면으로 가서 네 칸을 넣고 확인한다(시작은 안 누름)."""
    node = window.child_window(auto_id='treeView').wrapper_object()
    for title in ('NAVER x KSA', 'OCI', TITLE):
        node = next(item for item in node.children(control_type='TreeItem')
                    if any(t.window_text() == title for t in item.children(control_type='Text')))
        if title != TITLE:
            node.expand()
    node.select()
    window.child_window(auto_id='functionTitleLabel', title=TITLE).wait('visible', timeout=120)
    edits = _edits(window)
    if len(edits) < 2:
        raise RuntimeError('OCI 데이터 업로드 화면의 입력 칸을 찾지 못했습니다')
    par_edit, name_edit = edits[0], edits[-1]
    _set(par_edit, par)
    combo = window.descendants(control_type='ComboBox')[0]
    combo.select(N1_REMOTE)
    path = window.child_window(auto_id='txtPath', control_type='Edit').wrapper_object()
    path.set_edit_text(str(folder))
    _set(name_edit, name)
    got = (par_edit.get_value(), path.get_value(), name_edit.get_value())
    if got != (par, str(folder), name):
        raise RuntimeError('OCI 업로드 칸 값 확인 실패(PAR·대상 폴더·업로드명)')
    sel = combo.selected_text() if hasattr(combo, 'selected_text') else None
    if sel is not None and sel != N1_REMOTE:
        raise RuntimeError(f'업로드 경로가 {N1_REMOTE}로 안 바뀜({sel})')


RETRIES = 3  # 12-11: 하나도 안 올라간 실패는 _R 없이 같은 이름으로 이만큼까지 다시


class UploadFailed(RuntimeError):
    """[시작] 뒤 실패. partial = 업로드 중간에 끊김(진행 막대가 움직였거나 못 읽음) → 다음엔 _R{n}.
    12-11 사용자 「업로드 과정에서 실패하면 R … 하나도 안 됐을 때는 R붙히지 말고 재시도」."""

    def __init__(self, message: str, partial: bool):
        super().__init__(message)
        self.partial = partial


def _progress(window):
    """iWizard 진행 막대 값(여럿이면 큰 것). 못 읽으면 None."""
    try:
        bars = window.descendants(control_type='ProgressBar')
        return max(float(b.get_value()) for b in bars) if bars else None
    except Exception:  # noqa: BLE001 — 막대가 없거나 값 패턴이 없으면 '모름'
        return None


def run_upload(window, popups, close_popup, dialog_texts, ok_buttons, timeout=3600, on_log=None) -> None:
    """[시작]을 누르고 끝날 때까지 — 로그 '정상 작업 종료'·완료 팝업 = 성공, [FATAL]·[ERROR]·비정상·오류 팝업 = 실패(UploadFailed).
    실패 때 진행 막대가 한 번이라도 0보다 컸으면 partial. 한 번도 못 읽었으면 올라간 게 있을 수 있어 partial(예전처럼 _R)."""
    seen = []

    def failed(message):
        partial = not seen or max(seen) > 0
        logging.warning('N1 업로드 실패 — 진행 막대 %s → %s', max(seen) if seen else '못 읽음', '_R' if partial else '같은 이름 다시')
        return UploadFailed(message, partial)

    log = window.child_window(auto_id='Log', control_type='Edit')
    previous = log.get_value()
    window.child_window(auto_id='btn_start').invoke()
    deadline = time.monotonic() + timeout
    try:
        while time.monotonic() < deadline and window.app.is_process_running():
            p = _progress(window)
            if p is not None:
                seen.append(p)
            new = log.get_value().removeprefix(previous)
            if on_log:  # 12-16: 업로더 N1 실시간 로그(이번 업로드의 iWizard 로그 창 글)
                on_log(new)
            if any(s in new for s in ('[FATAL]', '[ERROR]', '비정상 작업 종료')):
                tail = ' | '.join(new.strip().splitlines()[-4:])
                raise failed(f'iWizard 업로드 실패: {tail[:300]}')
            if any(s in new for s in ('정상 작업 종료', '작업 정상 종료', '작업 완료')):
                close_popup(window, seconds=10)
                return
            for dialog in popups(window):
                texts = dialog_texts(dialog)
                if any(any(k in t for k in ('실패', '오류', '비정상')) for t in texts):
                    raise failed('iWizard 업로드 오류창: ' + ' / '.join(texts)[:300])
                if any('완료' in t for t in texts):
                    b = ok_buttons(dialog)
                    if b:
                        b[0].invoke()
                    return
            time.sleep(2)
    except UploadFailed:
        raise
    except Exception as e:  # noqa: BLE001 — 업로드 중 iWizard가 죽어 창을 못 읽는 경우
        raise failed(f'iWizard 업로드 중 끊김: {type(e).__name__}') from e
    raise failed('iWizard 업로드가 끝나지 않았습니다(시간 초과 또는 iWizard 종료)')


def n1_upload(exe: str, par: str, folder: Path, name: str, log=logging.info, on_log=None) -> None:
    """iWizard를 켜고(로그인·팝업은 open_wizard가) OCI 업로드까지. pywinauto는 여기서만 읽는다(업로더 다른 기능엔 안 필요).
    하나도 안 올라간 실패는 iWizard를 껐다 켜서 같은 이름으로 RETRIES번까지. 중간에 끊긴 실패는 바로 UploadFailed(partial)."""
    from ci.iwizard_offscreen import OffScreen, hide, reveal, show
    from ci.iwizard_preview import open_wizard
    from ci.iwizard_shp import close_popup, close_wizard, dialog_texts, ok_buttons, popups
    if not re.match(r'^https://', par or ''):
        raise RuntimeError('N1 업로드 PAR가 없습니다 — 웹 [설정] → N1 업로드(OCI) PAR에 링크를 넣어 주세요')
    # 12-16 사용자 「N1도 화면 숨겨줘」: 실행기처럼 켤 때부터 iWizard 창(로그인·팝업 포함)을 화면 밖으로, 실패하면 확인하라고 화면 안으로
    off = OffScreen(Path(exe).name).__enter__()
    window = None
    try:
        for attempt in range(1, RETRIES + 1):
            log('iWizard 켜는 중(화면 밖)')
            window = open_wizard(Path(exe))
            hide(window)
            log('OCI 데이터 업로드 칸 넣는 중')
            fill_form(window, par, folder, name)
            log(f'업로드 시작: {name}' + (f' (다시 {attempt}/{RETRIES})' if attempt > 1 else ''))
            try:
                run_upload(window, popups, close_popup, dialog_texts, ok_buttons, on_log=on_log)
            except UploadFailed as e:
                if e.partial or attempt == RETRIES:
                    raise
                log(f'하나도 안 올라감 — 같은 이름으로 다시 ({attempt + 1}/{RETRIES})')
                close_wizard(window)
                continue
            log('업로드 끝 — iWizard 끄는 중')
            close_wizard(window)  # 12-16 사용자 「n1 업로드는 iwizard가 꺼지지가 않네」: 성공이면 끈다(실패는 확인하라고 남겨 둔다 — 실행기와 같음)
            return
    except BaseException:
        off.__exit__()  # 감시를 먼저 멈춰야 화면 안으로 되돌린 창을 다시 밖으로 안 보낸다
        if window is not None:
            show(window)
        else:
            reveal(exe)
        raise
    finally:
        off.__exit__()
