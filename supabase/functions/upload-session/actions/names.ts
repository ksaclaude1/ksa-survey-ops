// names 액션(인증 없음): 로그인 화면 드롭다운에 쓸 활성 사용자 이름 목록(이름순). 이름은 공개된다(설계에서 받아들임).
import type { Db } from '../db.ts';

export function names(db: Db): Promise<{ names: string[] }> {
  return db.rpc('app_names', {});
}
