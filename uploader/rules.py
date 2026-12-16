"""업로드 규칙(upload_rules.json) 로더. exe(PyInstaller)·중개 함수가 같은 JSON을 읽는다."""
from __future__ import annotations

import json
import os
import sys

KIND_ORDER = ['DB', 'GPSLog', 'Log', 'Link', 'rst']

_REPO_RULES_PATH = os.path.join(os.path.dirname(__file__), '..', 'supabase', 'functions', '_shared',
                                 'upload_rules.json')


def load_rules() -> dict:
    if getattr(sys, 'frozen', False):
        path = os.path.join(sys._MEIPASS, 'upload_rules.json')
    else:
        path = _REPO_RULES_PATH
    with open(path, encoding='utf-8') as f:
        return json.load(f)
