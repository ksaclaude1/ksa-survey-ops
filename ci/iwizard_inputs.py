"""Prepare selected survey folders and print the multiline iWizard input."""
import argparse
import os
import tempfile
from contextlib import contextmanager
from datetime import date
from pathlib import Path, PureWindowsPath

from ci.google import Drive, Google


def checked_name(name):
    if (not name or name.endswith((' ', '.')) or PureWindowsPath(name).is_reserved()
            or any(ord(c) < 32 or c in '<>:"/\\|?*' for c in name)):
        raise ValueError(f'Windows에서 사용할 수 없는 이름: {name!r}')
    return name


@contextmanager
def prepare(drive, day, names):
    stamp = day.strftime('%Y%m%d')
    if not names or len({n.casefold() for n in names}) != len(names):
        raise ValueError('조사자를 한 명 이상 중복 없이 선택하세요.')
    inputs = []
    for name in names:
        directory = f'{stamp}_{checked_name(name)}(조사DB)'
        source = drive.find_path(['KSA_조사관리', '조사DB', stamp, directory])
        if not source:
            raise ValueError(f'Drive 폴더 없음: {directory}')
        inputs.append((directory, source))
    with tempfile.TemporaryDirectory(prefix='iWizard-input-') as staging:
        paths = []
        for directory, source in inputs:
            target = Path(staging, directory)
            target.mkdir()
            if not copy_folder(drive, source, target):
                raise ValueError(f'조사DB 파일 없음: {directory}')
            paths.append(target)
        yield '\n'.join(map(str, paths))


def copy_folder(drive, source, target):
    count = 0
    children = drive.children(source)
    if len({n.casefold() for n in children}) != len(children):
        raise ValueError(f'파일명 대소문자 충돌: {target.name}')
    for name, entry in children.items():
        dest = target / checked_name(name)
        if entry['folder']:
            dest.mkdir()
            count += copy_folder(drive, entry['id'], dest)
        elif entry.get('md5'):
            drive.download(entry, str(dest))
            count += 1
    return count


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('day', type=date.fromisoformat)
    parser.add_argument('names', nargs='+')
    args = parser.parse_args()
    drive = Drive(Google(*(os.environ[key] for key in
                           ('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN'))))
    with prepare(drive, args.day, args.names) as paths:
        print(paths)
        input('iWizard 업로드를 마치면 Enter를 눌러 임시 입력 폴더를 정리하세요. ')


if __name__ == '__main__':
    main()
