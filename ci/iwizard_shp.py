"""Company laptop: python -m ci.iwizard_shp run YYYY-MM-DD REQUEST_ID."""
import argparse
import hashlib
import logging
import os
import shutil
import tempfile
import time
import urllib.request
import zipfile
from datetime import date
from pathlib import Path

from ci.google import Drive, Google
from ci.iwizard_preview import DEFAULT_EXE, open_wizard
from uploader import config
from uploader.broker import Broker


def popups(window):
    """iWizard 메인 창 말고 떠 있는 창. 12-03(요청 12번): 업로드 완료 팝업을 못 찾아 uploading에서 멈췄다 —
    WPF 메시지 창은 UIA에서 위 수준 창이 아니라 메인 창의 자식(Window)으로 보일 때가 있어 둘 다 본다."""
    found = [w for w in window.app.windows() if w.handle != window.handle]
    try:
        found += [w for w in window.children(control_type='Window') if w not in found]
    except Exception:
        pass
    return found


def dialog_texts(dialog):
    """창 제목 + 안의 글. 제목에만 '완료'가 있는 창도 있다."""
    return [dialog.window_text()] + [t.window_text() for t in dialog.descendants(control_type='Text')]


def ok_buttons(dialog):
    """'확인' · '확인(O)' · '&OK' 같은 단추도 잡는다."""
    return [b for b in dialog.descendants(control_type='Button')
            if b.window_text().replace('&', '').strip().startswith(('확인', 'OK', 'Ok'))]


def open_windows(window):
    """12-17 점검: 지금 떠 있는 팝업들의 글(로그·알림용). 못 읽어도 예외 없이 이유를 글로."""
    try:
        return ' | '.join(' / '.join(dialog_texts(d))[:200] for d in popups(window)) or '(팝업 없음)'
    except Exception as exc:
        return f'(창 목록을 읽지 못함: {type(exc).__name__})'


def close_popup(window, seconds=30):
    """12-01: 로그로 정상 종료를 확인한 뒤 뜨는 완료 팝업을 [확인]으로 닫아야 다음 단계·다음 작업이 진행된다.
    닫았으면 True. 12-03: Enter 대비책은 뺐다 — 시험에서 콤보 목록(차수 1~50)에 Enter가 갔다(엉뚱한 곳을 누를 위험)."""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        for dialog in popups(window):
            buttons = ok_buttons(dialog)
            if buttons:
                logging.info('팝업 닫음: %s', ' / '.join(dialog_texts(dialog))[:300])
                buttons[0].invoke()
                return True
        time.sleep(1)
    # 12-17 점검: 못 닫았으면 그때 떠 있던 창을 남긴다(어디서 멈췄는지 agent.log로 알 수 있게)
    logging.info('확인 단추 있는 팝업을 %s초 안에 못 찾음 — 열린 창: %s', seconds, open_windows(window))
    return False


def close_wizard(window):
    """12-01: 업로드·추출·Drive 올리기가 다 끝나면 iWizard를 닫는다(실패 때는 확인하도록 남겨 둔다).
    12-03(사용자 「작업 완료 팝업 끄고 iwizard도 꺼줘」): 남은 팝업이 있으면 close()가 막혀 예외를 삼키고 iWizard가 남았다 —
    팝업 먼저 닫고, 무엇이 실패해도 15초 안에 안 꺼지면 강제 종료.
    12-17 점검: 꺼졌으면 True, 강제 종료도 안 되면 로그 남기고 False(부르는 쪽이 관리자에게 알린다)."""
    try:
        close_popup(window, seconds=3)
        window.close()
    except Exception:
        logging.warning('iWizard 창 닫기 실패 — 강제 종료로', exc_info=True)
    try:
        deadline = time.monotonic() + 15
        while window.app.is_process_running() and time.monotonic() < deadline:
            for dialog in popups(window):  # '종료하시겠습니까?' 같은 확인 창(메인 창 안에 붙은 것도)
                for b in dialog.descendants(control_type='Button'):
                    if b.window_text().replace('&', '').strip().startswith(('예', 'Yes', '확인', 'OK')):
                        b.invoke()
                        break
            time.sleep(1)
        if window.app.is_process_running():
            window.app.kill()
    except Exception:
        try:
            window.app.kill()
        except Exception:
            logging.warning('iWizard 강제 종료 실패', exc_info=True)  # 이미 닫혔으면 아래에서 True
    try:
        if not window.app.is_process_running():
            return True
    except Exception:
        logging.warning('iWizard가 꺼졌는지 확인 못 함', exc_info=True)
    logging.error('iWizard를 끄지 못함(강제 종료도 실패) — 랩탑에서 직접 닫아야 함')
    return False


class AgentBroker(Broker):
    """178차: 회사 랩탑 실행기의 중개 함수 호출 — 업로더 판 검사(426)를 받지 않는다(새 업로더를 올려도 실행기가 안 막힘).
    기다리는 시간 3분: 그날 파일 목록(download_list)이 22~27초 걸려 업로더 기본 30초를 넘으면 offline으로 실패했다(요청 6번)."""
    client = 'iwizard-agent'

    def __init__(self, url: str, token: str, timeout: float = 180):
        super().__init__(url, token, timeout=timeout)


class LaptopGoogle(Google):
    def __init__(self, day):
        cfg = config.load(str(Path(os.environ['LOCALAPPDATA']) / 'KSA_Uploader'))
        if not cfg.get('token'):
            raise RuntimeError('이 Windows 계정의 KSA 업로더에서 관리자 로그인이 필요합니다.')
        self.broker = AgentBroker('https://uzyghxjsqrynzbiqjsnw.supabase.co/functions/v1/upload-session', cfg['token'])
        self.day = day
        self._open = urllib.request.urlopen
        self._tok = None

    def _token(self):
        if self._tok is None or time.monotonic() >= self._tok[1]:
            listing = self.broker.download_list(self.day)
            self._tok = (listing['access_token'], time.monotonic() + max(0, listing['expires_in'] - 60))
        return self._tok[0]


def extract(window, day, folder, check=lambda: None):
    node = window.child_window(auto_id='treeView').wrapper_object()
    for title in ('NAVER x KSA', '현장조사', '현장조사 ShapeFile 추출'):
        node = next(item for item in node.children(control_type='TreeItem')
                    if any(t.window_text() == title for t in item.children(control_type='Text')))
        if title != '현장조사 ShapeFile 추출':
            node.expand()
    node.select()
    window.child_window(auto_id='functionTitleLabel', title='현장조사 ShapeFile 추출').wait('visible', timeout=300)
    field = window.child_window(auto_id='PART_TextBox', control_type='Edit').wrapper_object()
    field.parent().iface_value.SetValue(day.isoformat())
    output = window.child_window(auto_id='txtPath', control_type='Edit').wrapper_object()
    output.set_edit_text(str(folder))
    if field.get_value() != day.isoformat() or output.get_value() != str(folder):
        raise RuntimeError('추출 날짜 또는 출력 폴더 확인 실패')
    if not any(e.get_value() == '00:00:00' for e in window.descendants(control_type='Edit')
               if not e.element_info.automation_id):
        raise RuntimeError('기준 시간이 00:00:00인지 확인하세요.')
    log = window.child_window(auto_id='Log', control_type='Edit')
    previous = log.get_value()
    check()
    window.child_window(auto_id='btn_start').invoke()
    while window.app.is_process_running():
        check()
        current = log.get_value()
        new = current.removeprefix(previous)
        if '[FATAL]' in new or '비정상 작업 종료' in new or '[ERROR]' in new:
            raise RuntimeError('iWizard 추출 실패. 작업 로그를 확인하세요.')
        if any(marker in new for marker in ('정상 작업 종료', '작업 완료', '작업 정상 종료', '작업 종료 :')):
            close_popup(window)
            # 12-01: 팝업을 닫아야 추출이 끝난다 — 닫은 뒤 SHP가 생길 때까지 기다렸다가 올린다
            deadline = time.monotonic() + 120
            while not any(folder.rglob('*.shp')) and time.monotonic() < deadline:
                time.sleep(2)
            time.sleep(3)
            return
        for dialog in popups(window):
            messages = dialog_texts(dialog)
            if any(any(k in msg for k in ('실패', '오류', '비정상')) for msg in messages):
                raise RuntimeError('iWizard 추출 오류창을 확인하세요.')
            if any('완료' in msg for msg in messages) and any(folder.rglob('*.shp')):
                confirm = ok_buttons(dialog)
                if confirm:
                    confirm[0].invoke()
                    return
        time.sleep(2)
    raise RuntimeError('추출 완료 전에 iWizard가 종료됐습니다.')


def zip_name(stamp):
    """'YYYYMMDD' → 'YYYYMMDD_survey_Data.zip' (서버 shp_list shpZipName과 같다)."""
    return f'{stamp}_survey_Data.zip'


def publish(drive, folder, destination, check=lambda: None):
    """12-17(사용자 「shp 올릴 때 20261217_survey_Data.zip 이 포맷으로 업로드 해서 바로 이 포맷으로 내려받기」):
    추출 폴더를 하위 폴더 구조 그대로 zip 하나({날}_survey_Data.zip)로 묶어 Drive 조사DB/shp/{날}/에 올린다(낱개로 올리지 않음).
    md5로 올라간 것을 확인한 뒤에만 임시 폴더를 지운다."""
    files = sorted(p for p in folder.rglob('*') if p.is_file())
    shapes = [p for p in files if p.suffix.lower() == '.shp']
    if not shapes:
        raise ValueError('추출된 SHP 파일이 없습니다.')
    for shp in shapes:
        for ext in ('.shp', '.shx', '.dbf'):
            if not shp.with_suffix(ext).is_file():
                raise ValueError(f'누락된 구성 파일: {shp.with_suffix(ext).name}')

    name = zip_name(destination[-1])
    archive = folder.parent / name
    with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED) as zf:
        for path in files:
            check()
            zf.write(path, path.relative_to(folder).as_posix())
    digest = hashlib.md5()
    with archive.open('rb') as src:
        for chunk in iter(lambda: src.read(1024 * 1024), b''):
            digest.update(chunk)
    check()
    remote = drive.ensure_path(destination)
    if drive.children(remote).get(name, {}).get('md5') != digest.hexdigest():
        drive.upload(remote, name, str(archive))
    if drive.children(remote).get(name, {}).get('md5') != digest.hexdigest():
        raise RuntimeError('Drive 파일 확인 실패. 임시 폴더를 유지합니다.')
    archive.unlink()
    shutil.rmtree(folder)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['prepare', 'publish', 'run'])
    parser.add_argument('--iwizard-exe', type=Path, default=DEFAULT_EXE)
    parser.add_argument('day', type=date.fromisoformat)
    parser.add_argument('request_id', type=int)
    args = parser.parse_args()
    if args.request_id < 1:
        parser.error('작업 번호는 양수여야 합니다.')
    day = args.day.strftime('%Y%m%d')
    job = str(args.request_id)
    folder = Path(tempfile.gettempdir()) / 'KSA_iWizard' / day / job
    if args.action == 'prepare':
        folder.mkdir(parents=True, exist_ok=False)
        print(folder)
        return
    credentials = [os.environ.get(k) for k in ('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN')]
    drive = Drive(Google(*credentials) if all(credentials) else LaptopGoogle(day))
    if not drive.find_path(['KSA_조사관리', '조사DB']):
        raise RuntimeError('업무 Drive의 KSA_조사관리/조사DB 폴더를 확인하세요.')
    destination = ['KSA_조사관리', '조사DB', 'shp', day]
    if args.action == 'run':
        window = open_wizard(args.iwizard_exe)
        folder.mkdir(parents=True, exist_ok=False)
        print(f'추출 위치: {folder}', flush=True)
        extract(window, args.day, folder)
    publish(drive, folder, destination)
    print('/'.join(destination))


if __name__ == '__main__':
    main()
