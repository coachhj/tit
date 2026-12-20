// Firebase 설정값 (tit-for-tat 프로젝트)
// Realtime Database는 주소(databaseURL)만 있으면 연결됩니다.
// API 키는 넣지 않습니다: 이 게임에는 필요 없고, 넣으면 GitHub가 '비밀키 노출' 경고 메일을 보냅니다.
// 값이 비어 있으면 '로컬 시험 모드'로 동작합니다 (같은 PC의 같은 브라우저 탭끼리만 연결).
window.FIREBASE_CONFIG = {
  databaseURL: "https://tit-for-tat-b796b-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "tit-for-tat-b796b"
};
