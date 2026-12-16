# etc_merge — ETC 병합 엔진 (사본)

`D:\02_KSA 프로그램\ETCADD\` 의 **ETC_Toolkit v1.13.2** (2026-11-04 빌드) 에서 병합에 필요한 파일만 **그대로(바이트 단위)** 복사했다.
원본 폴더는 건드리지 않는다. 툴이 새 판으로 바뀌면 같은 파일을 다시 복사하고 이 줄의 판 번호를 고친다.

| 파일 | 역할 |
|---|---|
| `run_merge_pipeline.ps1` | 0~3단계: 기준 → 결과 복사, DNG_TYP 넓히기, 각 DB를 JSON으로 추출 (`-ExportOnly`) |
| `merge_core.py` | 4단계: 병합 SQL 만들기 (Python, `build_merge_sql.ps1` 의 바이트 동일 이식) |
| `finish_merge.ps1` | 5~7단계: SQL 실행, DNG_TYP 비우기, 압축(32비트 JRO) |
| `alter_dng_typ.ps1` · `export_db.ps1` · `execute_sql_script.ps1` · `clear_dng_typ.ps1` · `compact_db.ps1` | 위 단계가 부르는 하위 스크립트 |
| `build_merge_sql.ps1` | `run_merge_pipeline.ps1` 이 merge core 없이 돌 때의 예전 구현 (러너는 안 씀, 원본과 같게 두려고 함께 둠) |

러너(`ci/etc_merge.py run_toolkit`)는 GUI의 [병합 실행]과 같은 순서로 하위 스크립트를 직접 부른다(118차 — `run_merge_pipeline.ps1 -ExportOnly`·
`finish_merge.ps1` 이 하던 일): 기준 → 결과 복사 → `alter_dng_typ.ps1` → `export_db.ps1` 을 DB마다 **동시에**(프로세스 하나씩, `src_0_base`·
`src_N_import` 순서 그대로) → 같은 프로세스에서 `merge_core.run` → `execute_sql_script.ps1` → `clear_dng_typ.ps1` → `compact_db.ps1`.
스위치는 GUI 기본값(압축 켬 · DNG_TYP 채우기 끔 · 호환 모드 끔 · 좌표 반경 0). 두 오케스트레이터 스크립트는 원본과 같게 두려고 함께 둔다.

비밀번호는 이 폴더 어디에도 없다 — 러너가 GitHub Secret `ETC_DB_PASSWORD` 를 받아 `-Password` 인자로만 넘긴다.
자세한 흐름은 `docs/etc-merge.md`.
