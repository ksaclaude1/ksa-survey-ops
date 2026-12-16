"""Company laptop: python -m ci.iwizard_preview [request-id] (requires pywinauto)."""
import argparse
from datetime import date
import logging
import os
from pathlib import Path
import re
import subprocess
import time
from tempfile import TemporaryDirectory

from ci.iwizard_inputs import checked_name
from uploader import config
from uploader.broker import Broker
from uploader.download import download_day, drive_fetch


DEFAULT_EXE = Path(r'D:\00_KSA_현지조사관련 프로그램\iwizard\iwizard_ksa_local_v2.1.30\iWizard.exe')


def open_wizard(executable):
    from comtypes import COMError
    from pywinauto import Application
    from pywinauto.application import ProcessNotFoundError, process_from_module

    exe = executable.resolve(strict=True)
    try:
        pid = process_from_module(str(exe))
    except ProcessNotFoundError:
        startup = subprocess.STARTUPINFO()
        startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        startup.wShowWindow = 4  # SW_SHOWNOACTIVATE: keep the current application active.
        pid = subprocess.Popen([str(exe)], cwd=exe.parent, startupinfo=startup).pid
    app = Application(backend='uia').connect(process=pid)
    window = app.window(title='iWizard KSA Local')
    deadline = time.monotonic() + 300
    clicked_login = False
    updated_at = None  # [업데이트]를 누른 시각
    relaunched = False
    while time.monotonic() < deadline:
        if not app.is_process_running():
            try:
                try:
                    pid = process_from_module(str(exe))
                except ProcessNotFoundError:
                    if updated_at is None:
                        raise
                    pid = process_from_module(exe.name)  # 업데이트 뒤 다른 폴더에서 다시 켜졌을 수 있다
                app = Application(backend='uia').connect(process=pid)
                window = app.window(title='iWizard KSA Local')
            except ProcessNotFoundError:
                # 업데이트가 끝나고 스스로 다시 켜지지 않으면 한 번 직접 켠다
                if updated_at is not None and not relaunched and time.monotonic() - updated_at > 120:
                    logging.info('iWizard 업데이트 뒤 2분 동안 다시 안 켜짐 — 직접 켬')
                    subprocess.Popen([str(exe)], cwd=exe.parent)
                    relaunched = True
                time.sleep(2)
                continue
        for dialog in app.windows():
            buttons = [b for b in dialog.descendants(control_type='Button')
                       if usable(b)]
            # 12-09(사용자 「켤 때 UpdateConfirmDialog — 업데이트·취소」→ 「업데이트 누르고 기다림」): 업데이트 받고 다시 켜질 때까지 기다린다
            labels = {b.window_text().replace('&', '').strip().casefold(): b for b in buttons}
            update = labels.get('업데이트') or labels.get('update')
            if update and ('취소' in labels or 'cancel' in labels):
                logging.info('iWizard 업데이트 창: %s — [업데이트] 누름', ' / '.join(
                    [dialog.window_text()] + [t.window_text() for t in dialog.descendants(control_type='Text')])[:300])
                update.invoke()
                updated_at = time.monotonic()
                deadline = time.monotonic() + 900  # 업데이트 받기·다시 켜기 15분
                break
            actions = [b for b in buttons if b.window_text().strip().casefold() not in ('닫기', 'close')]
            if (dialog.window_text() != 'iWizard KSA Local' and len(actions) == 1
                    and actions[0].window_text().strip().casefold() in ('확인', 'ok')
                    and not dialog.descendants(control_type='Edit')):
                actions[0].invoke()
                deadline = time.monotonic() + 300
                break
            if not clicked_login:
                providers = [b for b in dialog.descendants(control_type='Hyperlink')
                             if b.window_text().strip().casefold() == 'microsoft entra id'
                             and usable(b)]
                login = providers or [b for b in buttons
                         if b.window_text().strip().casefold() in ('microsoft 로그인', 'microsoft로 로그인', 'microsoft 계정으로 로그인', 'sign in with microsoft', '로그인', 'sign in')
                         and usable(b)]
                if len(login) == 1:
                    try:
                        login[0].invoke()
                    except COMError as exc:
                        # The WebView can disappear while the Microsoft login button is being invoked.
                        if exc.hresult != -2147220992:
                            raise
                    clicked_login = True
                    deadline = time.monotonic() + 300
                    break
        else:
            ready = ready_window(app)
            if ready is not None:
                return ready
        time.sleep(2)
    raise RuntimeError('iWizard 메뉴가 5분 안에 준비되지 않았습니다. 현재 열린 화면을 확인하세요. 열린 창: ' + describe_windows(app))


def usable(e) -> bool:
    """12-16 v18: 누를 수 있는 것 = 켜져 있고 크기가 있음. is_visible()은 화면 밖(OffScreen)으로 옮긴 창의 버튼을 '안 보임'으로 읽을 수 있다."""
    try:
        r = e.rectangle()
        return e.is_enabled() and r.width() > 0 and r.height() > 0
    except Exception:
        return False


def ready_window(app):
    """12-16 v18: 메뉴(treeView)가 있는 iWizard 창 — 제목·'보임'으로 찾지 않는다. v12부터 켜기 전부터 화면 밖으로 옮기는데
    (OffScreen) 그 뒤 요청 29·30번이 바로 뜬 메인 창을 못 알아보고 5분 만에 실패했다(창 제목이 바뀌었거나 화면 밖이라 '안 보임'으로
    읽힌 것으로 본다 — 원인 확정 전이라 둘 다 피한다)."""
    for w in app.windows():
        try:
            if not w.is_enabled():
                continue
            spec = app.window(handle=w.handle)
            tree = spec.child_window(auto_id='treeView')
            if tree.exists(timeout=0.3) and tree.is_enabled():
                return spec
        except Exception:  # 창이 그사이 닫힘
            continue
    return None


def describe_windows(app) -> str:
    """5분 안에 준비가 안 됐을 때 그 순간 iWizard 프로세스의 창들(다음에 원인을 바로 알게)."""
    out = []
    try:
        for w in app.windows():
            try:
                r = w.rectangle()
                buttons = [b.window_text() for b in w.descendants(control_type='Button')][:8]
                out.append(f'"{w.window_text()}" class={w.element_info.class_name} 위치=({r.left},{r.top},{r.width()}x{r.height()}) '
                           f'사용={w.is_enabled()} 보임={w.is_visible()} 메뉴={app.window(handle=w.handle).child_window(auto_id="treeView").exists(timeout=0.2)} 버튼={buttons}')
            except Exception as exc:
                out.append(f'(읽기 실패 {type(exc).__name__})')
    except Exception as exc:
        out.append(f'(창 목록 실패 {type(exc).__name__})')
    return ' | '.join(out)[:800] or '없음'


def write_form(window, day, paths):
    tree = window.child_window(auto_id='treeView')
    menu_spec = tree.child_window(title='현장조사 데이터 업로드', control_type='Text')
    if not menu_spec.exists(timeout=1):
        for item in tree.wrapper_object().children(control_type='TreeItem'):
            if any(t.window_text() == '현장조사' for t in item.children(control_type='Text')):
                item.expand()
                break
    menu = menu_spec.wait('visible enabled', timeout=300)
    menu.parent().select()
    window.child_window(auto_id='ctrlPeriod', control_type='ComboBox').wait('visible enabled', timeout=300)
    label = window.child_window(title='업로드 폴더 경로 (Enter로 구분)', control_type='Text', found_index=0).wrapper_object()
    panel = label.parent()
    while panel and not any(box.element_info.automation_id == 'ctrlPeriod'
                            for box in panel.descendants(control_type='ComboBox')):
        panel = panel.parent()
    if not panel:
        raise RuntimeError('업로드 입력 화면을 찾지 못했습니다.')
    edits = [e for e in panel.descendants(control_type='Edit')
             if e.is_visible() and not e.element_info.automation_id]
    if len(edits) != 1:
        raise RuntimeError('업로드 경로 입력란을 식별하지 못했습니다.')
    edits[0].set_edit_text('\r\n'.join(map(str, paths)))
    if edits[0].get_value().splitlines() != list(map(str, paths)):
        raise RuntimeError('입력된 조사DB 경로가 요청과 다릅니다.')
    for ident, value, suffix in [('ctrlPeriod', '정기', ''), ('ctrlYear', str(day.year), '년'),
                                 ('ctrlMonth', str(day.month), '월'), ('ctrlSeq', str(day.day), '차')]:
        box = window.child_window(auto_id=ident, control_type='ComboBox').wrapper_object()
        box.expand()
        pattern = re.compile(r'0*' + value + r'\s*' + suffix + '?') if suffix else re.compile(value)
        choices = [i for i in box.descendants(control_type='ListItem') if pattern.fullmatch(i.window_text().strip())]
        if len(choices) != 1:
            box.collapse()
            raise RuntimeError(f'{ident} 항목 {value}을 식별하지 못했습니다.')
        choices[0].select()
        if not pattern.fullmatch(box.selected_text().strip()):
            raise RuntimeError(f'{ident} 선택값이 요청과 다릅니다.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('request_id', nargs='?', type=int)
    parser.add_argument('--iwizard-exe', type=Path, default=DEFAULT_EXE)
    parser.add_argument('--background', action='store_true')
    args = parser.parse_args()
    state_dir = Path(os.environ['LOCALAPPDATA']) / 'KSA_Uploader'
    token = config.load(str(state_dir)).get('token')
    if not token:
        parser.exit(1, '회사 랩탑의 업로더에서 관리자 계정으로 로그인하세요.\n')
    settings = Path(__file__).resolve().parents[1] / 'web/js/config.js'
    url = re.search(r"export const API_URL = '(https://[^']+)';", settings.read_text(encoding='utf-8'))
    if not url:
        raise RuntimeError('운영 API 주소를 찾지 못했습니다.')
    broker = Broker(url[1], token)
    job = broker.iwizard_preview(args.request_id)
    if not job:
        print('대기 중인 본인 요청이 없습니다.')
        return
    window = open_wizard(args.iwizard_exe)
    day = date.fromisoformat(job['day'])
    stamp = day.strftime('%Y%m%d')
    folders = [f'{stamp}_{checked_name(name)}(조사DB)' for name in job['names']]
    listing = broker.download_list(stamp)
    selected = []
    for folder in folders:
        prefix = f'##조사데이터/{folder}/'
        files = [f for f in listing['files'] if f['path'].startswith(prefix)]
        if not files:
            raise RuntimeError(f'{folder} 다운로드 목록이 비었습니다.')
        selected.extend(files)
    if listing.get('skipped_names'):
        raise RuntimeError('다운로드 목록에서 제외된 경로가 있습니다. 원본 목록을 확인하세요.')
    with TemporaryDirectory(prefix='KSA-iWizard-preview-') as tmp:
        result = download_day({**listing, 'files': selected}, tmp, drive_fetch,
                              lambda: broker.download_list(stamp), lambda *_: None)
        if result['failed'] or result['conflicts']:
            raise RuntimeError('선택한 조사DB 다운로드를 완료하지 못했습니다.')
        paths = [Path(tmp, '##조사데이터', folder) for folder in folders]
        write_form(window, day, paths)
        if args.background:
            print(f"요청 #{job['id']} 미리보기 준비 완료. iWizard를 종료하면 임시 DB를 정리합니다.", flush=True)
            while window.app.is_process_running():
                time.sleep(3)
        else:
            input(f"요청 #{job['id']} 입력 완료. 시작 전 미리보기입니다. 확인 후 Enter를 누르면 임시 DB를 정리합니다. ")


if __name__ == '__main__':
    main()
