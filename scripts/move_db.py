"""179차: Supabase 프로젝트 사이 public 데이터 옮기기 (psql 없이 `npx supabase db query`만 씀).

  python scripts/move_db.py export --ref <옛 ref> --out <폴더>    # 읽기만 (--read-only)
  python scripts/move_db.py import --ref <새 ref> --dir <폴더>    # 새 쪽 public 표를 비우고 붓는다 (쓰기)
  python scripts/move_db.py verify --ref <새 ref> --dir <폴더>    # 표마다 행 수 비교 (읽기만)

- db query 한 번에 보낼 수 있는 SQL이 2~5 MB 사이에서 413이라, 표를 조각(<= MAX_BYTES)으로 나눈 파일을 차례로 보낸다.
- 조각 = insert ... select from json_populate_recordset(null::표, $tag$[...]$tag$) — 문자열 이스케이프 걱정 없음.
- 순서: 0000 비우기(truncate ... restart identity cascade) → 외래키 순서대로 표 → 9999 시퀀스 맞추기.
- 스키마는 옮기지 않는다: 새 쪽은 먼저 `supabase db push`로 마이그레이션을 같은 판까지 올려 둔다.
- 비밀값은 다루지 않는다(DB 연결은 supabase CLI 로그인을 씀).
"""
from __future__ import annotations

import argparse
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile

REPLICA = 'set session_replication_role = replica;\n'
MAX_BYTES = 1_200_000
PAGE = 4000
NPX = shutil.which('npx.cmd') or shutil.which('npx') or 'npx'
REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def q(ref: str, sql: str | None = None, file: str | None = None, write: bool = False) -> list[dict]:
    # --agent yes -o json: 사람 터미널에서 돌리면 CLI가 표(text)로 내서 rows를 못 읽었다(12-03) — 늘 JSON으로
    cmd = [NPX, 'supabase', 'db', 'query', f'--remote={ref}', '--agent', 'yes', '-o', 'json']
    cmd += ['--yes'] if write else ['--read-only']
    cmd += ['-f', file] if file else [sql]
    p = subprocess.run(cmd, cwd=REPO, capture_output=True, encoding='utf-8', errors='replace')
    out = p.stdout.strip()
    try:
        doc = json.loads(out[out.index('{'):]) if '{' in out else {}
    except ValueError:
        doc = {}
    if p.returncode != 0 or doc.get('_tag') == 'Error' or (not write and 'rows' not in doc):
        raise RuntimeError(f'db query 실패({file or sql[:80]}): {(doc.get("error") or p.stderr[-500:] or out[-500:])}')
    return doc.get('rows', [])


def ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def tables_in_fk_order(ref: str) -> list[str]:
    names = [r['t'] for r in q(ref, "select c.relname t from pg_class c join pg_namespace n on n.oid=c.relnamespace "
                                    "where n.nspname='public' and c.relkind in ('r','p') and not c.relispartition order by 1")]
    if not names:  # 12-03: 한 번 빈 목록이 와서 빈 덤프가 만들어졌다 — 빈 채로 진행하지 않는다
        raise RuntimeError(f'{ref}에서 public 표를 하나도 못 읽었습니다 — 다시 실행하세요')
    deps = {t: set() for t in names}
    for r in q(ref, "select c.relname t, f.relname r from pg_constraint k join pg_class c on c.oid=k.conrelid "
                    "join pg_class f on f.oid=k.confrelid join pg_namespace n on n.oid=c.relnamespace "
                    "where k.contype='f' and n.nspname='public'"):
        if r['t'] != r['r'] and r['r'] in deps:
            deps[r['t']].add(r['r'])
        elif r['t'] == r['r']:
            print(f'주의: {r["t"]}에 자기 참조 외래키가 있음 — 행 순서에 따라 실패할 수 있음', file=sys.stderr)
    order, done = [], set()

    def visit(t, path=()):
        if t in done:
            return
        if t in path:
            raise RuntimeError(f'외래키 순환: {path + (t,)}')
        for d in sorted(deps[t]):
            visit(d, path + (t,))
        done.add(t)
        order.append(t)
    for t in names:
        visit(t)
    return order


def columns(ref: str, t: str) -> tuple[list[str], bool]:
    rows = q(ref, "select column_name c, is_identity i, identity_generation g from information_schema.columns "
                  f"where table_schema='public' and table_name='{t}' and is_generated='NEVER' order by ordinal_position")
    return [r['c'] for r in rows], any(r['g'] == 'ALWAYS' for r in rows)


def chunk_sql(t: str, cols: list[str], always: bool, rows: list) -> str:
    body = json.dumps(rows, ensure_ascii=False, separators=(',', ':'))
    tag = 'j'
    while f'${tag}$' in body:
        tag = 'j' + secrets.token_hex(4)
    cl = ', '.join(ident(c) for c in cols)
    ov = ' overriding system value' if always else ''
    return (f'insert into public.{ident(t)} ({cl}){ov} select {cl} from '
            f'json_populate_recordset(null::public.{ident(t)}, ${tag}${body}${tag}$::json);\n')


def split_write(out: str, n: int, t: str, cols, always, rows: list, part: list[int]) -> None:
    sql = chunk_sql(t, cols, always, rows)
    if len(sql.encode('utf-8')) > MAX_BYTES and len(rows) > 1:
        h = len(rows) // 2
        split_write(out, n, t, cols, always, rows[:h], part)
        split_write(out, n, t, cols, always, rows[h:], part)
        return
    part[0] += 1
    with open(os.path.join(out, f'{n:04d}_{t}_{part[0]:03d}.sql'), 'w', encoding='utf-8', newline='\n') as f:
        f.write(sql)


def export(ref: str, out: str) -> None:
    os.makedirs(out, exist_ok=False)  # 옛 조각이 섞이지 않게 늘 새 폴더
    order = tables_in_fk_order(ref)
    manifest, seqs = {}, []
    for n, t in enumerate(order, 1):
        cols, always = columns(ref, t)
        total = int(q(ref, f'select count(*) n from public.{ident(t)}')[0]['n'])
        manifest[t] = total
        part = [0]
        for off in range(0, total, PAGE):
            r = q(ref, f'select coalesce(json_agg(x), \'[]\')::text j from (select * from public.{ident(t)} '
                       f'order by ctid offset {off} limit {PAGE}) x')
            split_write(out, n, t, cols, always, json.loads(r[0]['j']), part)
        print(f'{t}: {total}행, {part[0]}조각')
    for r in q(ref, "select table_name t, column_name c from information_schema.columns where table_schema='public' "
                    "and (is_identity='YES' or column_default like 'nextval%')"):
        t, c = ident(r['t']), ident(r['c'])
        seqs.append(f"select setval(pg_get_serial_sequence('public.{t}', '{r['c']}'), "
                    f"coalesce((select max({c}) from public.{t}), 1), (select max({c}) from public.{t}) is not null);")
    with open(os.path.join(out, '0000_truncate.sql'), 'w', encoding='utf-8', newline='\n') as f:
        f.write('truncate table ' + ', '.join(f'public.{ident(t)}' for t in order) + ' restart identity cascade;\n')
    with open(os.path.join(out, '9999_sequences.sql'), 'w', encoding='utf-8', newline='\n') as f:
        f.write('\n'.join(seqs) + '\n')
    with open(os.path.join(out, 'manifest.json'), 'w', encoding='utf-8') as f:
        json.dump({'from': ref, 'tables': manifest}, f, ensure_ascii=False, indent=1)
    print(f'끝: {len(order)}개 표 → {out}')


def import_(ref: str, d: str) -> None:
    man = json.load(open(os.path.join(d, 'manifest.json'), encoding='utf-8'))
    if man['from'] == ref:
        raise SystemExit('보낸 쪽과 받는 쪽이 같습니다 — 멈춤')
    if not man['tables']:
        raise SystemExit('덤프에 표가 없습니다 — export를 다시 하세요')
    # 12-03: 보낸 쪽에만 있는 표(손으로 만든 backup_* 등)는 받는 쪽 마이그레이션에 없다 — 건너뛴다
    have = {r['t'] for r in q(ref, "select tablename t from pg_tables where schemaname='public'")}
    skip = sorted(t for t in man['tables'] if t not in have)
    if skip:
        print('받는 쪽에 없어서 건너뜀: ' + ', '.join(skip))
    keep = [t for t in man['tables'] if t in have]
    q(ref, 'truncate table ' + ', '.join(f'public.{ident(t)}' for t in keep) + ' restart identity cascade;', write=True)
    print('비우기 끝')
    files = sorted(f for f in os.listdir(d) if f.endswith('.sql') and f != '0000_truncate.sql'
                   and (f == '9999_sequences.sql' or f[5:-8] in have))
    for i, f in enumerate(files, 1):
        # 12-03: boundaries 트리거(poly_revs 올리기·완료 맞추기 등)가 붓는 동안 돌아 poly_revs 중복·값 바뀜 —
        # 조각마다 같은 요청 안에서 트리거·외래키 검사를 끈다(replica). 옮기는 건 옛 서버에서 이미 트리거를 거친 최종값이다.
        with open(os.path.join(d, f), encoding='utf-8') as src:
            body = src.read()
        fd, tmp = tempfile.mkstemp(suffix='.sql')
        try:
            with os.fdopen(fd, 'w', encoding='utf-8', newline='\n') as out:
                out.write(REPLICA + body)
            q(ref, file=tmp, write=True)
        finally:
            os.unlink(tmp)  # 조각에 PIN 해시가 있을 수 있다
        print(f'[{i}/{len(files)}] {f}')
    verify(ref, d)


def verify(ref: str, d: str) -> None:
    full = json.load(open(os.path.join(d, 'manifest.json'), encoding='utf-8'))
    man, src = full['tables'], full['from']
    have = {r['t'] for r in q(ref, "select tablename t from pg_tables where schemaname='public'")}
    bad = []
    for t, n in man.items():
        if t not in have:
            continue
        got = int(q(ref, f'select count(*) n from public.{ident(t)}')[0]['n'])
        if got != n:
            bad.append(f'{t}: 원본 {n} / 새 쪽 {got}')
        # 12-03: 행 수만으론 트리거가 값을 바꾼 걸 못 잡는다 — 두 서버 내용 지문 비교(옛 서버가 export 뒤 바뀌었어도 여기 나온다)
        elif digest(ref, t) != digest(src, t):
            bad.append(f'{t}: 행 수는 같은데 내용이 다름')
    print('행 수·내용 모두 같음' if not bad else '다름:\n' + '\n'.join(bad))
    if bad:
        raise SystemExit(1)


def digest(ref: str, t: str) -> str:
    return q(ref, f"select md5(coalesce(string_agg(x, E'\\n' order by x), '')) h from "
                  f"(select r::text x from public.{ident(t)} r) s")[0]['h']


def _selfcheck() -> None:
    s = chunk_sql('t', ['id', 'detail'], True, [{'id': 1, 'detail': "a'b\n$j$"}])
    assert 'overriding system value' in s and '$j$' in s and s.count('$j$') == 1  # 본문에 $j$가 있으면 다른 태그
    assert ident('a"b') == '"a""b"'


if __name__ == '__main__':
    _selfcheck()
    ap = argparse.ArgumentParser()
    ap.add_argument('cmd', choices=['export', 'import', 'verify'])
    ap.add_argument('--ref', required=True)
    ap.add_argument('--out')
    ap.add_argument('--dir')
    a = ap.parse_args()
    if a.cmd == 'export':
        export(a.ref, a.out)
    elif a.cmd == 'import':
        import_(a.ref, a.dir)
    else:
        verify(a.ref, a.dir)
