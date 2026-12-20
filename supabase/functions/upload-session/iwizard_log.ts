// 12-20 사용자 「iwizard 완료 로그 클라우드에 저장 되는 거지?? … 저장 안되면 저장까지 되게」: iWizard 요청이 끝나면(완료·실패·확인 필요)
// 로그를 Drive KSA_조사관리/조사DB/iWizard_로그/{YYYYMMDD}/iwizard_{번호}_{YYYYMMDD}_{결과}.txt 로(같은 이름이면 덮어씀).
// 실패·확인 필요는 오류 + 오류 자세히(오류 창·실행기 기록) + iWizard 로그. 응답 뒤에 돈다(defer) — 실행기 보고를 늦추지 않게.
// 절대 던지지 않는다: Drive에 못 쓰면 문제 기록 + 관리자 텔레그램(로그는 DB·텔레그램 파일에는 그대로 있다).
import type { Db } from './db.ts';
import type { Storage } from './drive.ts';
import { iwizardLogDir } from './paths.ts';
import { cause, report } from './report.ts';

export type IwizardEnd = {
  id: number; day: string; names: string[]; videos: string[]; status: string;
  error: string | null; detail: string | null; log: string | null;
};

const RESULT: Record<string, string> = { done: '완료', failed: '실패', needs_review: '확인필요' };

/** app_iwizard_update가 끝난 단계에서 돌려준 값인지(그 밖엔 {}). */
export function isIwizardEnd(x: unknown): x is IwizardEnd {
  const j = x as IwizardEnd | null;
  return !!j && typeof j === 'object' && typeof j.id === 'number' && typeof j.day === 'string' && typeof j.status === 'string';
}

export function iwizardLogName(j: IwizardEnd): string {
  return `iwizard_${j.id}_${j.day.replaceAll('-', '')}_${RESULT[j.status] ?? j.status}.txt`;
}

export function iwizardLogText(j: IwizardEnd, now: Date): string {
  const who = [...(j.names ?? []), ...(j.videos ?? []).map((v) => `${v}(영상)`)].join(', ') || '-';
  const at = new Date(now.getTime() + 3 * 3600_000).toISOString().slice(0, 16).replace('T', ' '); // 리야드(UTC+3)
  const lines = [`iWizard 요청 ${j.id}번 · ${j.day} · ${who}`, `결과: ${RESULT[j.status] ?? j.status}`, `저장: ${at} (리야드)`];
  if (j.status !== 'done') {
    lines.push('', '[오류]', j.error || '(없음)', '', '[오류 자세히 — 오류 창·실행기 기록]', j.detail || '(없음)');
  }
  lines.push('', '[iWizard 로그]', j.log || '(없음)');
  return lines.join('\n');
}

export async function saveIwizardLog(storage: Storage, db: Db, j: IwizardEnd, now: Date): Promise<void> {
  try {
    const dir = await storage.ensurePath(iwizardLogDir(j.day));
    await storage.putSmall(dir, iwizardLogName(j), iwizardLogText(j, now));
  } catch (e) {
    await report(db, 'iWizard 로그 Drive 저장', `iWizard 요청 ${j.id}번 로그를 Drive에 저장하지 못했습니다 — 로그는 DB·텔레그램 파일에는 그대로 있습니다.`, cause(e));
  }
}
