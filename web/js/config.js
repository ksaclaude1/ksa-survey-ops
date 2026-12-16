// 배포 때 바꾸는 값은 이 파일에만 둔다. scripts/dev_server.mjs는 이 파일만 API_URL = '/api'로 바꿔 서빙한다.
export const API_URL = 'https://uzyghxjsqrynzbiqjsnw.supabase.co/functions/v1/upload-session';
export const EXE_URL = 'http://127.0.0.1:47615/';
// 업로드 조각 크기(asset_chunk — 서버 상한 4 MiB = 16 × 256 KiB, 256 KiB 배수여야 함). dev_server는 CHUNK_BYTES 환경변수로
// 이 줄을 바꿔 서빙한다(e2e가 작은 조각으로 여러 조각 경로를 타게).
export const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;
// 조각 하나가 네트워크 오류·5xx면 이만큼(ms) 기다렸다 상태 질의부터 다시(호텔 Wi-Fi 등) — 다 써도 실패면 그 파일 '실패'.
// dev_server는 RETRY_MS 환경변수(쉼표 구분)로 이 줄을 바꿔 서빙한다(e2e가 기다리지 않게).
export const UPLOAD_RETRY_MS = [2000, 5000];
// 6차 B 구글 지도 스크립트 주소(키는 settings 'maps_api_key'). dev_server는 이 줄을 가짜 스텁(scripts/fake_gmaps.js)으로 바꿔 서빙한다.
export const GMAPS_URL = 'https://maps.googleapis.com/maps/api/js';
