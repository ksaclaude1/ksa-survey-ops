"""105차: 옛 Supabase 프로젝트 public 데이터 → 새 프로젝트로 한 번 복사 (사용자가 직접 실행).

먼저 새 프로젝트에 구조를 만든다:  npx supabase link --project-ref <새ref>  →  npx supabase db push
그다음:  .venv\\Scripts\\python scripts\\copy_db.py
  - 접속 문자열 두 개를 묻는다(화면에 안 보임, 어디에도 안 남김). 대시보드 [Connect] → Session pooler(5432) URI,
    [YOUR-PASSWORD]를 DB 비밀번호로 바꿔 붙여 넣는다.
  - 새 쪽 public 표를 비우고(마이그레이션이 넣은 기본 행 포함) 옛 쪽 행을 그대로 COPY, 시퀀스 맞춤, 표마다 행 수 대조.
  - 트리거·외래키 검사는 복사하는 동안 끈다(session_replication_role = replica) — 값은 옛 DB에서 이미 맞던 것.
"""
from __future__ import annotations

import getpass
import os
import re
import sys

import psycopg
from psycopg import sql

TABLES = """select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public' and c.relkind in ('r', 'p') order by 1"""
COLS = """select a.attname from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relname = %s and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''
          order by a.attnum"""
SEQS = """select s.relname, coalesce(q.last_value, 1), q.last_value is not null from pg_class s
          join pg_namespace n on n.oid = s.relnamespace left join pg_sequences q on q.schemaname = 'public' and q.sequencename = s.relname
          where n.nspname = 'public' and s.relkind = 'S'"""


def ref_of(url: str) -> str:
    """세션 풀러(postgres.<ref>@…) · 직접(@db.<ref>.supabase.co) 둘 다. 못 찾으면 '?'(같은지 비교만 쓴다)."""
    m = re.search(r'postgres\.([a-z0-9]{20})[:@]', url) or re.search(r'@db\.([a-z0-9]{20})\.', url)
    return m.group(1) if m else '?'


def main() -> int:
    # 붙여 넣기가 안 되는 창이면 환경변수로: $env:SRC_DB_URL='...'; $env:DST_DB_URL='...' (끝나면 창을 닫으면 사라짐)
    src_url = (os.environ.get('SRC_DB_URL') or getpass.getpass('옛 프로젝트 접속 문자열(postgresql://...): ')).strip()
    dst_url = (os.environ.get('DST_DB_URL') or getpass.getpass('새 프로젝트 접속 문자열(postgresql://...): ')).strip()
    for label, u in (('옛', src_url), ('새', dst_url)):
        print(f'{label}: 프로젝트={ref_of(u)} · 글자 수={len(u)} · postgresql://로 시작={u.startswith("postgres")}')
    if ref_of(src_url) == '?' or ref_of(dst_url) == '?' or ref_of(src_url) == ref_of(dst_url):
        print('접속 문자열에서 프로젝트를 못 읽었거나 두 쪽이 같습니다 - 멈춤 (글자 수가 0~1이면 붙여 넣기가 안 들어간 것)')
        return 1
    print(f'옛 = {ref_of(src_url)}  →  새 = {ref_of(dst_url)}')
    with psycopg.connect(src_url) as src, psycopg.connect(dst_url) as dst:
        src.read_only = True
        s_tables = [r[0] for r in src.execute(TABLES)]
        d_tables = {r[0] for r in dst.execute(TABLES)}
        missing = [t for t in s_tables if t not in d_tables]
        if missing:
            print('새 쪽에 없는 표(먼저 db push):', ', '.join(missing))
            return 1
        print(f'표 {len(s_tables)}개 복사 시작')
        with dst.transaction():
            dst.execute('set local session_replication_role = replica')
            dst.execute(sql.SQL('truncate {} restart identity cascade').format(
                sql.SQL(', ').join(sql.Identifier('public', t) for t in s_tables)))
            for t in s_tables:
                s_cols = [r[0] for r in src.execute(COLS, (t,))]
                d_cols = {r[0] for r in dst.execute(COLS, (t,))}
                cols = [c for c in s_cols if c in d_cols]
                cl = sql.SQL(', ').join(map(sql.Identifier, cols))
                out_q = sql.SQL('copy (select {} from {}) to stdout').format(cl, sql.Identifier('public', t))
                in_q = sql.SQL('copy {} ({}) from stdin').format(sql.Identifier('public', t), cl)
                with src.cursor().copy(out_q) as cout, dst.cursor().copy(in_q) as cin:
                    for chunk in cout:
                        cin.write(chunk)
            for name, last, called in src.execute(SEQS).fetchall():
                dst.execute('select setval(%s, %s, %s)', (f'public.{name}', last, called))
        bad = 0
        for t in s_tables:
            q = sql.SQL('select count(*) from {}').format(sql.Identifier('public', t))
            a, b = src.execute(q).fetchone()[0], dst.execute(q).fetchone()[0]
            if a != b:
                bad += 1
            print(f'  {"OK " if a == b else "다름"} {t}: {a} → {b}')
        print('끝 - 행 수가 전부 같음' if not bad else f'행 수가 다른 표 {bad}개 - 알려 주세요')
        return 0 if not bad else 2


if __name__ == '__main__':
    sys.exit(main())
