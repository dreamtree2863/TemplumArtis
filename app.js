/* Templum Artis Music — PWA 프론트엔드.
   Google Drive의 음악을 스트리밍 재생하고, MP3 태그(USLT)에 심어둔 싱크 가사를
   재생에 맞춰 표시한다. 백엔드 없이 브라우저에서 Drive API를 직접 호출한다. */
"use strict";

/* ───────────────────── 유틸 ───────────────────── */
const APP_VERSION = "v45";  // 화면에 표시 — 폰이 최신 코드인지 눈으로 확인용
const CROSSFADE_MS = 800;   // 곡 전환 시 교차 페이드 길이(데스크톱과 동일)
const FADE_STEP_MS = 40;    // 페이드 갱신 간격
// 사람이 넘길 때(⏭⏮·곡 누름)의 페이드. 예전엔 곡 끝 자동 넘김과 같은 0.8초 교차라, 넘긴 뒤에도
// 앞 곡이 0.8초 더 들렸고(연타하면 계속 '앞 곡이 튼다'), 새 곡이 받는 중이면 앞 곡만 남았다.
// 툭 끊기는 소리만 없앨 만큼 짧게 내린다.
const MANUAL_FADE_MS = 160;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const LS = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  // 저장 공간(약 5MB)이 차면 setItem 이 예외를 던진다. 예전엔 그대로 터져 재생목록 저장 등이
  // 조용히 멈췄다. 이제 실패를 돌려주고 한 번 알린다(커버 캐시는 Cache API 라 여기 포함 안 됨).
  set: (k, v) => {
    try { localStorage.setItem(k, JSON.stringify(v)); return true; }
    catch (e) {
      if (!LS._warned) { LS._warned = true; setTimeout(() => toast("폰 저장 공간(앱 설정 영역)이 가득 찼습니다 — 재생목록 커버 사진을 줄여 주세요."), 0); }
      console.warn("LS.set 실패", k, e); return false;
    }
  },
};
// 음악은 읽기 전용(drive.readonly). 플레이리스트는 음악 폴더의 _playlists.json으로
// PC와 공유하며, 그 파일을 쓰려면 쓰기 권한이 필요하다. 사용자 파일 전체가 아니라
// '이 앱이 만든 파일'만 접근하는 최소 권한(drive.file)을 함께 요청한다 → 폰이 그 파일을
// 만들고 이후 계속 읽고 쓴다. PC는 로컬 마운트로 같은 파일을 본다.
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file";
const AUDIO_EXTS = [".mp3", ".flac", ".m4a", ".aac", ".ogg", ".opus", ".wav", ".wma"];
// 기존 Templum Sapientiae Mobile PWA와 같은 Google Cloud 프로젝트의 OAuth 클라이언트 ID.
// 같은 github.io 계정(=같은 출처)에 올리면 승인된 JS 원본이 이미 등록돼 새 설정이 불필요하다.
// (다른 도메인에 올릴 경우, Cloud 콘솔에서 그 원본만 추가하면 됨.)
const DEFAULT_CLIENT_ID = "113629352800-he0vmc6f2m3f3vn5clr968db12sf6t4u.apps.googleusercontent.com";

function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(sec / 60), s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}
function escapeHtml(s) {
  return String(s || "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
let toastTimer;
function toast(msg) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), 2600);
}

/* ───────────────────── 상태 ───────────────────── */
let CLIENT_ID = LS.get("client_id", "") || DEFAULT_CLIENT_ID;
let tokenClient = null, accessToken = "", tokenExp = 0;
let curCoverUrl = null;
// 저장해 둔 액세스 토큰이 아직 유효하면 메모리로 복원(재진입 시 로그인 화면 생략).
(function restoreToken() {
  const t = LS.get("token", null);
  if (t && t.t && t.exp > Date.now()) { accessToken = t.t; tokenExp = t.exp; }
})();
let library = [];            // [{id, name, title, artist, size, album, year, genre, enriched}]
let filtered = [];
let curIndex = -1;
let curObjectUrl = null;
let shownCoverForId = null;   // 지금 커버가 표시된 곡 id(캐시/태그 중복 표시 방지)
let shuffle = false, repeat = "off";  // off|all|one
let lyrics = null;           // [{t, text}] | {plain}
let curLyricLine = -1;
let playlists = [];          // [{id, name, rel:[상대경로], ts}] — syncPlaylists에서 로드
let plTombs = {};            // {id: ts} 삭제 기록(PC에도 전파)
let selectedPlaylistId = null;   // 상세 뷰로 열어본 플레이리스트(null이면 목록)
/* 재생 대기열 — **곡 id** 로 들고 있는다(라이브러리 번호는 새로고침·정렬 때 바뀐다).
   queue  : 재생을 시작한 맥락(화면에 보이던 목록·앨범·플레이리스트)의 곡 id, 보이던 순서 그대로
   qOrder : queue 위치의 재생 순서. 셔플이면 섞인 순열 → '이전 곡'이 곧 직전에 들은 곡이 된다
   qPos   : qOrder 안 현재 위치
   (예전엔 라이브러리 배열 순서로 다음 곡을 골라, 정렬·검색 화면과 다음 곡이 달랐다) */
let queue = [], qOrder = [], qPos = -1;
let curId = null;            // 지금 재생 중인 곡 id — curIndex 는 여기서 다시 계산한다
let idIndex = new Map();     // 곡 id → library 번호
let playGen = 0;             // 재생 요청 세대 — 늦게 끝난 옛 요청이 새 곡을 덮지 않게
let upNext = LS.get("upnext", []) || [];   // 사용자 지정 재생큐(다음에 재생/큐에 추가) — 곡 id 배열, 앱을 다시 열어도 유지
let pendingCoverPl = null;   // 커버 사진 선택 중인 플레이리스트 id
let pickerPlId = null;       // '곡 추가' 피커가 대상으로 하는 플레이리스트 id
let activeTab = "library";
let appEntered = false;
let sortMode = LS.get("sort_mode", "title");   // title|added|artist|album|year|genre
let viewMode = "list";       // list|album
let selectedAlbum = null;     // 앨범 상세로 열어본 앨범 키(null이면 앨범 그리드)
let resumeTrackId = null, pendingSeek = null, resumeSaveT = 0;   // 이어듣기(마지막 곡·위치)
let sleepTimer = null, sleepTick = null, sleepEndAt = 0, sleepAfterTrack = false;   // 슬립 타이머

// 크로스페이드용 오디오 2개. audio는 항상 '활성' 요소를 가리키고, spare는 대기.
// 곡을 바꿀 때 spare에 새 곡을 올려 서로 볼륨을 교차시킨 뒤 역할을 바꾼다.
let audio = $("#audio");
let spare = document.createElement("audio");
spare.preload = "auto";
document.body.appendChild(spare);
// Web Audio(공간감 효과)로 태우려면 스트림이 CORS로 받아져야 무음이 안 된다.
// SW가 이미 mode:"cors"로 Drive를 받아 정상 재생 중이므로 crossOrigin을 붙여도 안전하다.
audio.crossOrigin = "anonymous";
spare.crossOrigin = "anonymous";
// iOS Safari는 audio.volume이 읽기 전용(하드웨어 볼륨만) → 크로스페이드 불가.
// 값을 넣어보고 반영되는지로 판별하고, 안 되면 즉시 전환으로 폴백한다.
let crossfadeOK = false;
(function detectVolume() {
  try { audio.volume = 0.3; crossfadeOK = Math.abs(audio.volume - 0.3) < 0.01; audio.volume = 1; }
  catch (_) { crossfadeOK = false; }
})();
let fadeTimer = null;
let advancing = false;       // 곡 끝 무렵 다음 곡으로 미리 넘어가는 중(중복 방지)
let enriching = false, enrichStop = false;
let seeking = false, posTick = 0;
const LYRIC_LEAD_MS = 400;   // 가사를 살짝 앞당겨 표시(데스크톱과 동일한 체감)

/* ───────────────────── 앱 설치(홈 화면 추가) ─────────────────────
   자동 설치 배너는 브라우저가 자주 생략하고 iOS엔 아예 없다. 직접 누를 수 있는
   설치 버튼을 띄운다. Android는 네이티브 프롬프트, iOS는 수동 안내. */
let deferredPrompt = null;
function isStandalone() {
  return window.matchMedia && window.matchMedia("(display-mode: standalone)").matches
    || window.navigator.standalone === true;   // iOS 홈 화면 실행 여부
}
function isIOS() { return /iphone|ipad|ipod/i.test(navigator.userAgent); }
function showInstallFab() { const b = $("#install-fab"); if (b && !isStandalone()) b.hidden = false; }
function hideInstallFab() { const b = $("#install-fab"); if (b) b.hidden = true; }
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();       // 브라우저 기본 배너 대신 우리 버튼을 쓴다
  deferredPrompt = e;
  showInstallFab();
});
window.addEventListener("appinstalled", () => { deferredPrompt = null; hideInstallFab(); toast("설치되었습니다"); });

/* ───────────────────── OAuth (GIS) ───────────────────── */
function waitForGIS() {
  return new Promise((res) => {
    const tick = () => (window.google?.accounts?.oauth2 ? res() : setTimeout(tick, 100));
    tick();
  });
}
/* ‼ 토큰은 1시간이면 만료되고 리프레시 토큰은 없다. '조용한' 재발급(prompt:"")도 팝업을 여는데,
     설치형 PWA(안드로이드)는 **터치 없이 연 팝업을 막는다** — 콜백도 안 와서 재진입 때 로그인 화면에
     멈추고, 재생 도중 만료되면 다음 곡에서 끊겼다(2026-10-01). 그래서:
     · 재발급은 **터치 순간에** 한다(만료 10분 전부터 다음 터치에서 미리).
     · 만료 ≠ 로그아웃 — 앱에 그대로 들여보내고 '다시 연결' 띠만 띄운다.
     · login_hint 로 계정 선택 창 없이, error_callback 으로 막힌 팝업을 기다리지 않게. */
const RENEW_AHEAD_MS = 10 * 60 * 1000;
let tokenWaiters = null;   // 진행 중인 요청의 {resolve, reject} — 콜백·error_callback 이 푼다
let renewing = false;
async function initToken() {
  await waitForGIS();
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: CLIENT_ID,
    scope: DRIVE_SCOPE,
    callback: () => {},   // 매 요청마다 갈아끼움
    error_callback: (err) => {   // 팝업 차단·닫힘 — 이게 없으면 Promise 가 영원히 안 끝난다
      renewing = false;
      const w = tokenWaiters; tokenWaiters = null;
      w?.reject(new Error(err?.type || "popup_failed"));
    },
  });
}
function requestToken(interactive) {
  return new Promise((resolve, reject) => {
    if (!tokenClient) return reject(new Error("토큰 클라이언트 미초기화"));
    tokenWaiters = { resolve, reject };
    tokenClient.callback = (resp) => {
      renewing = false;
      const w = tokenWaiters; tokenWaiters = null;
      if (resp.error) return w?.reject(new Error(resp.error));
      accessToken = resp.access_token;
      tokenExp = Date.now() + (resp.expires_in - 60) * 1000;
      LS.set("signed_in", true);
      LS.set("token", { t: accessToken, exp: tokenExp });   // 재진입 시 재사용(만료 전까지)
      sendTokenToSW();   // SW가 <audio> 스트리밍 요청에 인증을 주입할 수 있도록 전달
      hideReconnect();
      if (!LS.get("account_email", "")) rememberEmail(accessToken);
      syncBrokerFromDrive(accessToken);   // 내 Drive 의 templum_broker.json → 중계 자동 설정·키 교체 반영
      if (writePending) { writePending = false; setTimeout(() => refreshPlaylists(true), 300); }   // 밀린 쓰기 마저
      w?.resolve(accessToken);
    };
    const opts = { prompt: interactive ? "consent" : "" };
    const email = LS.get("account_email", "");
    if (email) opts.login_hint = email;
    tokenClient.requestAccessToken(opts);
  });
}
// 계정 주소를 한 번 받아 둔다 → 다음 재발급부터 계정 선택 창 없이.
async function rememberEmail(tok) {
  try {
    const r = await fetch("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)",
      { headers: { Authorization: "Bearer " + tok } });
    const e = r.ok ? (await r.json())?.user?.emailAddress : "";
    if (e) LS.set("account_email", e);
  } catch (_) {}
}
const tokenFresh = () => accessToken && Date.now() < tokenExp;

/* ── 토큰 중계(Google Apps Script, 2026-10-01) — 1시간 제한 해제 ──
   소유자 계정으로 도는 웹 앱이 **읽기 전용** 토큰을 팝업 없이 준다(설정 › 토큰 중계에서 주소·키 입력).
   · 읽기(목록·스트리밍·커버)는 이 토큰을 쓰고, 만료 10분 전에 미리 다시 받는다(호출이 ~5초 걸린다).
   · 백그라운드 재생 중 만료되면 서비스워커가 401 을 받고 직접 중계를 불러 이어 간다.
   · 쓰기(재생목록 저장)는 여전히 앱 로그인(drive.file) — 필요할 때만 터치로 갱신(writePending). */
let brokerTok = "", brokerExp = 0, brokerTimer = null, brokerBusy = null;
let writePending = false;   // 쓰기 토큰이 만료돼 미뤄 둔 쓰기가 있다 → 다음 터치에서 로그인 갱신
let brokerBad = false;      // 중계가 키를 거절(키 교체됨) → 다음 터치에서 로그인 갱신 → Drive 설정 파일에서 새 키
const brokerCfg = () => { const b = LS.get("broker", null); return (b && b.url && b.key) ? b : null; };
const brokerFresh = () => !!brokerTok && Date.now() < brokerExp;
(function restoreBroker() {
  const b = LS.get("broker_tok", null);
  if (b && b.t && b.exp > Date.now() + 60e3) { brokerTok = b.t; brokerExp = b.exp; }
})();
function refreshBroker() {
  const cfg = brokerCfg();
  if (!cfg) return Promise.reject(new Error("토큰 중계 미설정"));
  if (brokerBusy) return brokerBusy;
  brokerBusy = (async () => {
    try {
      const r = await fetch(`${cfg.url}?key=${encodeURIComponent(cfg.key)}&app=music`, { cache: "no-store" });
      const d = await r.json().catch(() => ({}));
      if (!d.token) throw new Error(d.error === "forbidden" ? "키가 맞지 않습니다" : (d.error || "중계 응답 " + r.status));
      brokerTok = d.token;
      brokerExp = Date.now() + (Number(d.expires_in) || 3000) * 1000 - 60e3;
      brokerBad = false;
      LS.set("broker_tok", { t: brokerTok, exp: brokerExp });
      LS.set("broker_err", "");
      sendTokenToSW();
      if (!writePending) hideReconnect();
      scheduleBroker();
      return brokerTok;
    } catch (e) {
      LS.set("broker_err", String(e.message || e));
      if (/키가 맞지 않/.test(e.message || "")) brokerBad = true;
      scheduleBroker(60e3);   // 실패하면 1분 뒤 다시
      throw e;
    } finally { brokerBusy = null; }
  })();
  return brokerBusy;
}
function scheduleBroker(ms) {
  clearTimeout(brokerTimer);
  if (!brokerCfg()) return;
  const wait = ms ?? Math.max(30e3, brokerExp - Date.now() - RENEW_AHEAD_MS);
  brokerTimer = setTimeout(() => refreshBroker().catch(() => {}), wait);
}
// 내 Drive 최상위의 templum_broker.json({url,key}) — Apps Script setup() 이 쓴다.
// 앱 로그인 토큰(drive.readonly)으로 읽어 중계를 스스로 설정한다. 폰에서 입력할 것이 없고,
// 키를 바꾸면 다음 로그인 때 따라온다. 본인 계정으로만 읽히므로 공개 저장소와 무관하다.
const BROKER_FILE = "templum_broker.json";
async function syncBrokerFromDrive(tok) {
  try {
    const q = encodeURIComponent(`name='${BROKER_FILE}' and trashed=false`);
    const r = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=modifiedTime desc&pageSize=1&fields=files(id)`,
      { headers: { Authorization: "Bearer " + tok }, cache: "no-store" });
    const f = r.ok ? ((await r.json()).files || [])[0] : null;
    if (!f) return;
    const r2 = await fetch(`https://www.googleapis.com/drive/v3/files/${f.id}?alt=media`,
      { headers: { Authorization: "Bearer " + tok }, cache: "no-store" });
    const c = r2.ok ? await r2.json().catch(() => null) : null;
    if (!c || !/^https:\/\/script\.google\.com\/macros\/s\/.+\/exec$/.test(c.url || "") || !c.key) return;
    const cur = brokerCfg();
    if (cur && cur.url === c.url && cur.key === c.key && !brokerBad) return;
    LS.set("broker", { url: c.url, key: c.key });
    brokerTok = ""; brokerExp = 0; brokerBad = false;
    await refreshBroker();
    toast(cur ? "토큰 중계 키를 새로 받았습니다." : "토큰 중계를 자동으로 설정했습니다 — 1시간 제한 없이 재생됩니다.");
    if (activeTab === "settings") renderSettings();
  } catch (_) { /* 파일이 없거나 오프라인 — 다음 로그인 때 다시 */ }
}
// 지금 읽기에 쓸 토큰(중계 우선) — 없으면 "".
const readToken = () => brokerFresh() ? brokerTok : (tokenFresh() ? accessToken : "");

// 앱 로그인 갱신이 필요한가: 중계가 있으면 '미뤄 둔 쓰기'가 있을 때만(1시간마다 팝업을 띄우지 않게).
const needsRenew = () => LS.get("signed_in", false)
  && (!accessToken || tokenExp - Date.now() < RENEW_AHEAD_MS)
  && (!brokerCfg() || writePending || brokerBad);
// 터치 순간에만 부른다(팝업 허용). 이미 진행 중이면 그 결과를 함께 기다린다.
function renewOnGesture() {
  if (!tokenClient || renewing || !needsRenew() || !navigator.onLine) return;
  renewing = true;
  requestToken(false).catch(() => { renewing = false; if (!tokenFresh()) showReconnect(); });
}
// 읽기용 토큰. 중계가 있으면 팝업 없이 받아 온다.
async function ensureToken() {
  const t = readToken();
  if (t) return t;
  if (brokerCfg()) { try { return await refreshBroker(); } catch (_) { /* 아래로 */ } }
  // 터치 밖에서는 팝업이 막힌다 → 기다리지 말고 '다시 연결'을 띄우고 실패시킨다.
  showReconnect();
  throw new Error("연결이 만료됐습니다 — 화면을 한 번 누르면 다시 연결됩니다");
}
// 쓰기용 토큰(앱 로그인, drive.file). 만료면 쓰기를 미뤄 두고 다음 터치에서 갱신.
async function ensureWriteToken() {
  if (tokenFresh()) return accessToken;
  writePending = true;
  showReconnect();
  throw new Error("쓰기 연결 만료 — 화면을 한 번 누르면 이어서 저장합니다");
}
// 화면 위 '다시 연결' 띠 — 누르는 것 자체가 터치라 그 순간 renewOnGesture 가 갱신한다.
function showReconnect() {
  if (!LS.get("signed_in", false) || document.getElementById("reconnect-bar")) return;
  if (brokerFresh() && !writePending) return;   // 읽기는 중계로 되고 있다 — 띄울 이유가 없다
  const bar = document.createElement("div");
  bar.id = "reconnect-bar";
  bar.textContent = "🔄 연결이 만료됐습니다 — 눌러서 다시 연결";
  bar.style.cssText = "position:fixed;left:0;right:0;top:0;z-index:9999;padding:10px 14px;" +
    "background:#5d4037;color:#fff;font-weight:700;text-align:center;cursor:pointer;" +
    "padding-top:calc(10px + env(safe-area-inset-top))";
  document.body.appendChild(bar);
}
function hideReconnect() { document.getElementById("reconnect-bar")?.remove(); }
// 액세스 토큰을 서비스워커에 전달(메모리 보관). <audio src>가 Drive URL을 직접
// 요청할 때 SW가 Authorization 헤더를 넣어준다.
function sendTokenToSW() {
  const tok = readToken();   // 스트리밍은 읽기 — 중계 토큰 우선
  if (!("serviceWorker" in navigator) || !tok) return;
  const cfg = brokerCfg();
  // 1) 캐시에 저장 → 백그라운드에서 SW가 종료·재시작돼도 인증 토큰(과 중계 설정)을 읽을 수 있음.
  if (window.caches) caches.open("ta-auth").then((c) => {
    c.put("token", new Response(tok));
    return cfg ? c.put("broker", new Response(JSON.stringify(cfg))) : c.delete("broker");
  }).catch(() => {});
  // 2) 실행 중인 SW에 즉시 전달.
  navigator.serviceWorker.ready.then((reg) => {
    (navigator.serviceWorker.controller || reg.active)?.postMessage({ type: "token", token: tok, broker: cfg });
  }).catch(() => {});
}
let lastTagStatus = 0;   // 마지막 태그 요청의 HTTP 상태 — 요청 제한(403/429)이면 잠시 쉰다
// 태그(메타/커버/USLT)만 파싱하려고 파일 앞부분(ID3v2 영역)만 Range로 받는다.
async function fetchTagBytes(fileId, lastByte = 1048575) {
  const token = await ensureToken();
  const url = `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`;
  const r = await fetch(url, { headers: { Authorization: "Bearer " + token, Range: `bytes=0-${lastByte}` }, cache: "no-store" });
  lastTagStatus = r.status;
  if (!r.ok && r.status !== 206) return null;
  return r.arrayBuffer();
}
// 커버 포함 태그를 받는다. 첫 요청에 256KB를 받아 '대부분의 앨범아트를 한 번의 왕복'에
// 가져온다(모바일에선 왕복 지연이 커서, 16KB→재요청 2왕복보다 256KB 1왕복이 더 빠르다).
// 커버가 256KB보다 크면(고해상도) 그때만 태그 크기만큼 두 번째로 받는다.
async function fetchTagExact(fileId) {
  const head = await fetchTagBytes(fileId, 262143);   // 256KB (한 왕복)
  if (!head) return null;
  const v = new Uint8Array(head);
  if (v.length < 10 || v[0] !== 0x49 || v[1] !== 0x44 || v[2] !== 0x33) return head; // ID3 아님
  const size = ((v[6] & 0x7f) << 21) | ((v[7] & 0x7f) << 14) | ((v[8] & 0x7f) << 7) | (v[9] & 0x7f);
  const end = 10 + size;                              // 태그 전체 끝(APIC 포함)
  if (end <= v.length) return head;                  // 대개 256KB 안에 다 들어옴 → 1왕복 끝
  return fetchTagBytes(fileId, Math.min(end, 4 * 1024 * 1024) - 1);   // 초대형 커버만 재요청
}

/* ── 커버 영구 캐시 (Cache API, 파일ID:크기 키) ──
   한 번 추출한 커버를 로컬에 저장해 재생 시 즉시 표시(재다운로드 없음).
   키에 파일 크기를 넣어, 파일이 바뀌면(재태깅) 자동으로 새로 받는다. LRU로 개수 제한. */
const COVER_CACHE = "ta-covers";
const COVER_KEYS = "cover_keys";
const COVER_MAX = 500;   // 최근 재생·프리페치한 커버 보관 수(대략 40~60MB)
function coverKey(t) { return `cover/${t.id}:${t.size || 0}`; }
// 반환 URL 은 호출부가 직접 revoke 한다(재생 화면처럼 곡이 바뀌면 버리는 곳).
async function getCachedCover(t) {
  try {
    const c = await caches.open(COVER_CACHE);
    const key = coverKey(t);
    const r = await c.match(key);
    if (!r) return null;
    touchCoverKey(key);
    return URL.createObjectURL(await r.blob());
  } catch (_) { return null; }
}
// 목록 썸네일·앨범 상세처럼 revoke 할 곳이 없는 호출부용 — 같은 곡은 같은 URL 을 다시 쓴다.
// (예전엔 목록을 다시 그릴 때마다 커버 URL 을 새로 만들고 버리지 않아 메모리가 계속 늘었다)
const sharedCoverUrls = new Map();   // coverKey → objectURL (최대 150개, 오래된 것부터 revoke)
async function getSharedCover(t) {
  if (!t) return null;
  const key = coverKey(t);
  if (sharedCoverUrls.has(key)) { const u = sharedCoverUrls.get(key); sharedCoverUrls.delete(key); sharedCoverUrls.set(key, u); return u; }
  const u = await getCachedCover(t);
  if (!u) return null;
  if (sharedCoverUrls.has(key)) { URL.revokeObjectURL(u); return sharedCoverUrls.get(key); }
  sharedCoverUrls.set(key, u);
  while (sharedCoverUrls.size > 150) { const [k, old] = sharedCoverUrls.entries().next().value; sharedCoverUrls.delete(k); URL.revokeObjectURL(old); }
  return u;
}
// 커버를 볼 때마다 '최근'으로 올린다 — 예전엔 넣은 순서로만 지워져(FIFO) 자주 듣는 곡 커버도 밀려났다.
let coverKeysMem = null, coverKeysTimer = null;
function touchCoverKey(key) {
  if (!coverKeysMem) coverKeysMem = LS.get(COVER_KEYS, []);
  const i = coverKeysMem.indexOf(key);
  if (i === coverKeysMem.length - 1) return;
  if (i >= 0) coverKeysMem.splice(i, 1);
  coverKeysMem.push(key);
  clearTimeout(coverKeysTimer);
  coverKeysTimer = setTimeout(() => LS.set(COVER_KEYS, coverKeysMem), 2000);
}
async function putCachedCover(t, bytes, mime) {
  try {
    const c = await caches.open(COVER_CACHE);
    const key = coverKey(t);
    await c.put(key, new Response(new Blob([bytes], { type: mime || "image/jpeg" })));
    if (!coverKeysMem) coverKeysMem = LS.get(COVER_KEYS, []);
    const keys = coverKeysMem.filter((k) => k !== key);
    keys.push(key);
    while (keys.length > COVER_MAX) { const old = keys.shift(); c.delete(old).catch(() => {}); }
    coverKeysMem = keys;
    LS.set(COVER_KEYS, keys);
  } catch (_) {}
}
// ── 공유 커버 파일(_covers/) : PC가 512px JPEG로 미리 뽑아둔 걸 바로 받는다 ──
// 곡 파일(200KB±)을 열어 커버를 추출하는 대신, 음악 폴더의 _covers/<rel해시>.jpg
// 작은 파일(≈20~60KB) 하나만 받는다. PC와 같은 rel 해시(SHA-256 앞 16자리, NFC)를 쓴다.
let coverFolderId = null;      // _covers 폴더 id
let indexFileId = null;        // _covers/index.json id (곡해시 → 커버 파일)
let coverMap = null;           // {rel해시: 파일ID}
let coverMapLoading = null;
async function relHash(rel) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode((rel || "").normalize("NFC")));
  return [...new Uint8Array(buf)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function ensureCoverMap() {
  if (coverMap) return coverMap;
  if (coverMapLoading) return coverMapLoading;
  // ‼ 예전엔 음악 폴더를 아직 모르거나(첫 실행)·오프라인이면 빈 결과를 영구히 굳혀,
  //   PC 가 _covers 를 만든 뒤에도 앱을 지우기 전까지 공유 커버를 안 썼다. 이제 성공했을 때만 캐시한다.
  coverMapLoading = (async () => {
    const map = {};
    let ok = false;
    try {
      if (!plParentId) { plParentId = LS.get("pl_parent", null); }
      if (!plParentId) return map;
      const token = await ensureToken();
      const fq = encodeURIComponent(
        `name='_covers' and '${plParentId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`);
      const fr = await fetch(
        `https://www.googleapis.com/drive/v3/files?q=${fq}&fields=files(id)&pageSize=1&spaces=drive`,
        { headers: { Authorization: "Bearer " + token } }).then((r) => (r.ok ? r.json() : null));
      if (!fr) throw new Error("cover folder");
      coverFolderId = fr.files && fr.files[0] ? fr.files[0].id : null;
      if (!coverFolderId) { ok = true; return map; }   // 폴더가 정말 없음 — 이건 확정
      let pageToken = "";
      do {
        const q = encodeURIComponent(`'${coverFolderId}' in parents and trashed=false`);
        const url = `https://www.googleapis.com/drive/v3/files?q=${q}` +
          `&fields=nextPageToken,files(id,name)&pageSize=1000&spaces=drive` +
          (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");
        const data = await fetch(url, { headers: { Authorization: "Bearer " + token } })
          .then((r) => (r.ok ? r.json() : null));
        if (!data) throw new Error("cover list");
        for (const f of data.files || []) {
          const key = (f.name || "").replace(/\.jpg$/i, "");
          if (key) map[key] = f.id;
          if ((f.name || "").toLowerCase() === "index.json") indexFileId = f.id;
        }
        pageToken = data.nextPageToken || "";
      } while (pageToken);
      // 커버 그림은 앨범 단위로 같아 PC가 앨범당 파일 하나만 남긴다.
      // index.json이 '곡 해시 → 실제 커버 파일'을 알려주므로, 자기 이름의
      // 파일이 없는 곡도 앨범 대표 파일을 그대로 받아 쓸 수 있다.
      if (indexFileId) {
        const idx = await fetch(
          `https://www.googleapis.com/drive/v3/files/${indexFileId}?alt=media`,
          { headers: { Authorization: "Bearer " + token } })
          .then((r) => (r.ok ? r.json() : null)).catch(() => null);
        const tracks = idx && idx.tracks;
        if (tracks) {
          for (const [stem, fname] of Object.entries(tracks)) {
            if (map[stem]) continue;                       // 제 파일이 이미 있다
            const id = map[String(fname).replace(/\.jpg$/i, "")];
            if (id) map[stem] = id;
          }
        }
      }
      ok = true;
    } catch (_) {
    } finally {
      if (ok) coverMap = map;
      coverMapLoading = null;
    }
    return map;
  })();
  return coverMapLoading;
}
// 공유 커버 파일 바이트를 받아온다(없으면 null → 임베디드 폴백).
async function storeCoverBytes(t) {
  if (!t || !t.rel) return null;
  try {
    const map = await ensureCoverMap();
    const id = map[await relHash(t.rel)];
    if (!id) return null;
    const token = await ensureToken();
    const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`,
      { headers: { Authorization: "Bearer " + token } });
    if (!r.ok) return null;
    return { data: new Uint8Array(await r.arrayBuffer()), mime: "image/jpeg" };
  } catch (_) { return null; }
}

// ── 커버 로딩 자가 진단(임시): 공유 커버 파일 vs 임베디드 어느 쪽으로 받는지 보고 ──
let coverDiag = { store: 0, storeBytes: 0, embed: 0, done: 0, reported: false };
function coverDiagNote(kind, bytes) {
  if (coverDiag.reported) return;
  if (kind === "store") { coverDiag.store++; coverDiag.storeBytes += bytes || 0; }
  else { coverDiag.embed++; }
  if (++coverDiag.done < 5) return;
  coverDiag.reported = true;
  const avg = coverDiag.store ? Math.round(coverDiag.storeBytes / coverDiag.store / 1024) : 0;
  const msg = coverDiag.store
    ? `커버: 공유 파일 ${coverDiag.store}/${coverDiag.done} · 평균 ${avg}KB ✓`
    : `커버: 공유 파일 없음 → 임베디드 폴백 (PC가 아직 생성 중일 수 있음)`;
  console.log("[coverDiag]", msg, coverDiag);   // 예전엔 앱을 열 때마다 알림으로 떴다 — 이제 콘솔만
}

// 진단: _covers 폴더에 공유 커버가 몇 개 있는지 한 번 알린다(PC 생성 여부 확인용).
let coverStoreProbed = false;
async function probeCoverStore() {
  if (coverStoreProbed || !library.length) return;
  coverStoreProbed = true;
  try {
    const map = await ensureCoverMap();
    const n = Object.keys(map).length;
    console.log("[coverProbe] _covers files:", n, "folderId:", coverFolderId);
  } catch (e) { console.warn("[coverProbe]", e); }
}

// 한 곡 커버를 백그라운드로 미리 받아 캐시. 먼저 공유 커버 파일(작고 빠름),
// 없으면 곡 파일의 임베디드 커버로 폴백.
async function prefetchCover(t) {
  if (!t || !t.id) return;
  try {
    const c = await caches.open(COVER_CACHE);
    if (await c.match(coverKey(t))) return;   // 이미 캐시됨
    const store = await storeCoverBytes(t);
    if (store) { putCachedCover(t, store.data, store.mime); coverDiagNote("store", store.data.length); return; }
    const buf = await fetchTagExact(t.id);     // 폴백: 임베디드 커버
    if (!buf) return;
    const m = parseID3(buf);
    if (m && m.cover) { putCachedCover(t, m.cover.data, m.cover.mime); coverDiagNote("embed"); }
  } catch (_) {}
}
// 현재 곡 다음 N곡의 커버를 순서대로 미리 받는다(스킵/자동재생 시 즉시 표시).
// 한꺼번에 몰아 받지 않고 하나씩 이어 받아 재생 스트림 대역폭을 덜 뺏는다.
let prefetchGen = 0;
async function prefetchCoversAhead(_fromIndex, n) {
  const gen = ++prefetchGen;               // 곡이 바뀌면 이전 프리페치는 중단
  // 실제로 다음에 나올 곡들(재생큐 → 대기열 순서, 셔플 포함) — 라이브러리 배열 순서가 아니다
  const ids = upNext.slice(0, n);
  for (let p = qPos; ids.length < n;) {
    p = queueStep(p, +1, repeat === "all");
    if (p < 0 || p === qPos) break;
    ids.push(queue[qOrder[p]]);
  }
  for (const id of ids) {
    if (gen !== prefetchGen) return;
    await prefetchCover(library[libIdx(id)]);
  }
}

/* ───────────────────── Drive API ───────────────────── */
async function driveFetch(url, asBlob) {
  const token = await ensureToken();
  const r = await fetch(url, { headers: { Authorization: "Bearer " + token } });
  if (r.status === 401) {
    // 만료된 쪽만 버린다 — 중계 토큰이었으면 중계를, 앱 로그인 토큰이었으면 그것을
    if (token === brokerTok) { brokerTok = ""; brokerExp = 0; } else { accessToken = ""; }
    const t2 = await ensureToken();
    const r2 = await fetch(url, { headers: { Authorization: "Bearer " + t2 } });
    if (!r2.ok) throw new Error("Drive " + r2.status); return asBlob ? r2.arrayBuffer() : r2.json();
  }
  if (!r.ok) throw new Error("Drive " + r.status);
  return asBlob ? r.arrayBuffer() : r.json();
}
function escQ(s) { return String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'"); }
function isAudioFile(f) {
  if ((f.mimeType || "").startsWith("audio/")) return true;
  return AUDIO_EXTS.some((e) => f.name.toLowerCase().endsWith(e));
}
function toTrack(f, rel) {
  const stem = f.name.replace(/\.[^.]+$/, "");
  const dash = stem.indexOf(" - ");
  // 파일 태그를 읽기 전의 '임시 추정'일 뿐이다. 실제 표시는 태그(TIT2/TPE1)를 우선하며,
  // 태그가 없을 때만 이 값이 남는다. 파일명 규칙은 "아티스트 - 제목"(데스크톱 저장 형식).
  // rel = 음악 폴더 기준 상대경로(예: "26.07.16/나무.mp3") — PC와 공유하는 곡 식별 열쇠.
  return { id: f.id, name: f.name, size: +f.size || 0, rel: rel || f.name,
    artist: dash > 0 ? stem.slice(0, dash) : "",
    title: dash > 0 ? stem.slice(dash + 3) : stem,
    guessed: true };   // 아직 태그 미확인(추정값)
}
// 저장된 음악 폴더 경로 목록(My Drive 기준). 기본은 데스크톱 라이브러리 폴더.
function getFolderPaths() {
  const v = LS.get("folder_paths", null);
  return (Array.isArray(v) && v.length) ? v : ["Junho's Data/취미/음악"];
}
function setFolderPaths(arr) { LS.set("folder_paths", arr); }

// "A/B/C" 경로를 폴더 ID로 변환(My Drive 루트부터). 못 찾으면 null.
async function resolveFolderPath(path) {
  let parent = "root";
  for (const seg of path.split("/").map((s) => s.trim()).filter(Boolean)) {
    const q = encodeURIComponent(
      `name='${escQ(seg)}' and '${parent}' in parents and ` +
      `mimeType='application/vnd.google-apps.folder' and trashed=false`);
    const url = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=2&spaces=drive`;
    const data = await driveFetch(url, false);
    if (!data.files || !data.files.length) return null;
    parent = data.files[0].id;
  }
  return parent;
}
// 지정 폴더들의 오디오 파일만 하위 폴더까지 재귀로 수집(드라이브 전체 아님).
// 각 곡에 음악 폴더 기준 상대경로(rel)를 붙인다 — PC와 공유하는 곡 식별 열쇠.
async function listFolderAudio(rootIds, onProgress) {
  // 폴더마다 순서대로 하나씩 물으면 날짜 폴더가 수백 개일 때 수백 번 왕복을 기다렸다.
  // 이제 폴더를 4개씩 동시에 훑는다(Drive 동시 요청 한도 안쪽).
  const out = [], seen = new Set();
  const queue = rootIds.map((id) => ({ id, prefix: "" }));   // 루트는 prefix 없음
  async function listOne({ id: parent, prefix }) {
    let pageToken = "";
    do {
      const q = encodeURIComponent(`'${parent}' in parents and trashed=false`);
      const url = `https://www.googleapis.com/drive/v3/files?q=${q}` +
        `&fields=nextPageToken,files(id,name,size,mimeType,createdTime)&pageSize=1000&orderBy=name&spaces=drive` +
        (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");
      const data = await driveFetch(url, false);
      for (const f of data.files || []) {
        if (f.mimeType === "application/vnd.google-apps.folder") {
          queue.push({ id: f.id, prefix: prefix + f.name + "/" });
          continue;
        }
        if (isAudioFile(f) && !seen.has(f.id)) {
          seen.add(f.id);
          const t = toTrack(f, prefix + f.name);
          const at = Date.parse(f.createdTime || "");
          if (at) t.added = Math.floor(at / 1000);   // 드라이브에 올린 때(초) — '최근 추가순'
          out.push(t);
        }
      }
      pageToken = data.nextPageToken || "";
      onProgress && onProgress(out.length);
    } while (pageToken);
  }
  let active = 0, failed = null;
  await new Promise((resolve) => {
    const pump = () => {
      if (failed) { if (!active) resolve(); return; }
      while (active < 4 && queue.length) {
        active++;
        listOne(queue.shift()).catch((e) => { failed = e; }).finally(() => { active--; pump(); });
      }
      if (!active && !queue.length) resolve();
    };
    pump();
  });
  if (failed) throw failed;   // 일부만 받은 목록으로 라이브러리를 바꾸지 않는다
  out.sort((a, b) => collator.compare(a.title, b.title));
  return out;
}

/* ───────────────────── ID3v2 파서 ─────────────────────
   mutagen이 쓴 태그를 읽어 제목/아티스트/앨범/커버/USLT(싱크가사)를 추출. */
function synchsafe(b0, b1, b2, b3) { return (b0 << 21) | (b1 << 14) | (b2 << 7) | b3; }
function decodeText(bytes, enc) {
  try {
    if (enc === 0) return new TextDecoder("iso-8859-1").decode(bytes);
    if (enc === 1) return new TextDecoder("utf-16").decode(bytes);      // BOM 포함
    if (enc === 2) return new TextDecoder("utf-16be").decode(bytes);
    return new TextDecoder("utf-8").decode(bytes);                       // enc===3
  } catch { return ""; }
}
function parseID3(buf) {
  const v = new Uint8Array(buf);
  const meta = { title: "", artist: "", album: "", year: "", genre: "", track: 0, albumArtist: "", cover: null, uslt: "", tagSize: 0 };
  if (v.length < 10 || v[0] !== 0x49 || v[1] !== 0x44 || v[2] !== 0x33) return meta; // "ID3"
  const ver = v[3];
  const size = synchsafe(v[6], v[7], v[8], v[9]);
  meta.tagSize = 10 + size;   // 받은 바이트보다 크면 태그가 잘린 것(앞쪽에 큰 커버) — 호출부가 다시 받는다
  let pos = 10;
  const end = Math.min(10 + size, v.length);
  const idOf = (p) => String.fromCharCode(v[p], v[p + 1], v[p + 2], v[p + 3]);
  const nullLen = (enc) => (enc === 1 || enc === 2) ? 2 : 1;  // UTF-16이면 널이 2바이트

  while (pos + 10 <= end) {
    const id = idOf(pos);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    let fsize;
    if (ver === 4) fsize = synchsafe(v[pos + 4], v[pos + 5], v[pos + 6], v[pos + 7]);
    else fsize = (v[pos + 4] << 24) | (v[pos + 5] << 16) | (v[pos + 6] << 8) | v[pos + 7];
    const dstart = pos + 10;
    if (fsize <= 0 || dstart + fsize > end) break;
    const body = v.subarray(dstart, dstart + fsize);

    if (id[0] === "T") {                       // 텍스트 프레임
      const txt = decodeText(body.subarray(1), body[0]).replace(/\0+$/, "");
      if (id === "TIT2") meta.title = txt;
      else if (id === "TPE1") meta.artist = txt;
      else if (id === "TALB") meta.album = txt;
      else if (id === "TCON") meta.genre = txt;
      else if (id === "TYER" || id === "TDRC") meta.year = txt.slice(0, 4);
      else if (id === "TRCK") meta.track = parseInt(txt) || 0;      // "3/12" → 3
      else if (id === "TPE2") meta.albumArtist = txt;
    } else if (id === "APIC") {                // 앨범아트
      let p = 1;
      const enc = body[0];
      while (p < body.length && body[p] !== 0) p++;   // MIME (latin1 null-term)
      const mime = decodeText(body.subarray(1, p), 0);
      p += 1; p += 1;                                 // null + picture type
      const nl = nullLen(enc);                        // description null-term
      while (p + nl <= body.length && !(body[p] === 0 && (nl === 1 || body[p + 1] === 0))) p += nl;
      p += nl;
      if (p < body.length) meta.cover = { mime: mime || "image/jpeg", data: body.subarray(p).slice() };
    } else if (id === "USLT") {                // 가사(우리가 LRC 텍스트를 심어둠)
      const enc = body[0];
      let p = 4;                                      // enc(1) + lang(3)
      const nl = nullLen(enc);
      while (p + nl <= body.length && !(body[p] === 0 && (nl === 1 || body[p + 1] === 0))) p += nl;
      p += nl;                                        // descriptor 건너뜀
      meta.uslt = decodeText(body.subarray(p), enc).replace(/\0+$/, "");
    }
    pos = dstart + fsize;
  }
  return meta;
}

/* ───────────────────── LRC 파서 ───────────────────── */
function parseLRC(text) {
  const out = [];
  for (const line of (text || "").split(/\r?\n/)) {
    const tags = [...line.matchAll(/\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g)];
    if (!tags.length) continue;
    const body = line.replace(/\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]/g, "").trim();
    for (const m of tags) {
      const cs = m[3] ? parseInt((m[3] + "00").slice(0, 3)) : 0;
      const t = (+m[1]) * 60000 + (+m[2]) * 1000 + cs;
      out.push({ t, text: body });
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

/* ───────────────────── 라이브러리 렌더 ───────────────────── */
// 정렬 키를 뽑는다. 값이 없으면(예: 아직 태그를 안 읽은 곡의 앨범) 맨 뒤로 보낸다.
const _SORT_TAIL = "￿";
function sortKey(t) {
  if (sortMode === "artist") return (t.artist || _SORT_TAIL);
  if (sortMode === "album") return (t.album || _SORT_TAIL);
  if (sortMode === "year") return (t.year || _SORT_TAIL);
  if (sortMode === "genre") return (t.genre || _SORT_TAIL);
  return t.title || _SORT_TAIL;
}
// Collator 하나를 재사용 — localeCompare(…, "ko") 는 비교할 때마다 새로 만들어 2,200곡 정렬이 느렸다
const collator = new Intl.Collator("ko", { numeric: true });
function sortTracks(arr) {
  // 최근 추가순: 새 곡이 위로. 추가한 때를 모르는 곡은 맨 뒤, 같은 때면 제목순.
  if (sortMode === "added")
    return arr.sort((a, b) => (b.added || 0) - (a.added || 0) || collator.compare(a.title || "", b.title || ""));
  return arr.sort((a, b) => collator.compare(sortKey(a), sortKey(b)) || collator.compare(a.title || "", b.title || ""));
}
// 검색 정규화: 소문자 + NFC + 공백/괄호/기호 제거. '여자친구 (GFRIEND)'가 '여자친구',
// 'gfriend', '여자친구(gfriend)' 어느 걸로 쳐도 잡히고, 띄어쓰기·대소문자 차이를 무시한다.
function normSearch(s) {
  return (s || "").normalize("NFC").toLowerCase().replace(/[\s()[\]{}.\-_/&·,'"!?~]+/g, "");
}
function applySearch() {
  const raw = $("#search").value.trim();
  const q = normSearch(raw);
  // 곡마다 정규화한 검색 문자열을 한 번만 만들어 둔다(태그가 바뀌면 다시). 필드 사이에 구분자를
  // 넣어 '제목 끝 + 가수 앞'이 붙어 엉뚱하게 걸리던 것도 막는다.
  filtered = q
    ? library.filter((t) => {
        const src = t.title + "|" + t.artist + "|" + (t.album || "") + "|" + t.name;
        if (t._sk !== src) { t._sk = src; t._sn = src.split("|").map(normSearch).join("\u0001"); }
        return t._sn.includes(q);
      })
    : library.slice();
  sortTracks(filtered);
  render();
  updateEnrichBtn();
}
function render() {
  if (viewMode === "album") renderAlbums();
  else renderList();
}
// 재생 표시/태그 갱신만 반영(스크롤 유지). 전체 재렌더(render)는 innerHTML을 갈아
// 스크롤이 맨 위로 튀므로, 곡을 누를 때는 이걸 쓴다.
function refresh() {
  if (viewMode === "list") renderWindow(true);   // 현재 창만 제자리 갱신
  // 앨범 보기는 곡별 표시가 없어 다시 그릴 필요 없음
}

/* ── 목록(가상화) ──
   2200곡을 전부 DOM에 넣으면 폰 메모리·스크롤이 무겁다. 보이는 구간만 실제로 그린다. */
const V_ROW = 62;      // 행 높이(px, .track 기준). 첫 렌더 후 실측값으로 보정.
const V_BUFFER = 6;    // 화면 위아래로 미리 그려둘 행 수
let vRowH = V_ROW, vStart = -1, vEnd = -1;
function rowHtml(t) {
  const playing = t.id === curId ? " playing" : "";
  return `<div class="track${playing}" data-id="${t.id}">
      <div class="track-thumb">♪</div>
      <div class="track-body">
        <div class="track-title">${escapeHtml(t.title)}</div>
        <div class="track-artist">${escapeHtml(t.artist || "알 수 없는 아티스트")}</div>
      </div>
      <button class="track-add" data-add="${t.id}" aria-label="플레이리스트에 담기">＋</button>
    </div>`;
}
function renderList() {
  const box = $("#track-list");
  box.classList.remove("album-mode");
  if (!filtered.length) {
    box.innerHTML = `<div class="entries-empty">${library.length ? "검색 결과가 없습니다." : "곡이 없습니다."}</div>`;
    return;
  }
  box.innerHTML = `<div class="vlist"><div class="vlist-inner"></div></div>`;
  vStart = vEnd = -1;
  renderWindow(true);
}
function renderWindow(force) {
  if (viewMode !== "list") return;
  const box = $("#track-list");
  const vlist = box.querySelector(".vlist");
  const inner = box.querySelector(".vlist-inner");
  if (!vlist || !inner) return;
  vlist.style.height = filtered.length * vRowH + "px";
  const top = box.scrollTop;
  const viewH = box.clientHeight || 500;
  const start = Math.max(0, Math.floor(top / vRowH) - V_BUFFER);
  const end = Math.min(filtered.length, Math.ceil((top + viewH) / vRowH) + V_BUFFER);
  if (!force && start === vStart && end === vEnd) return;
  inner.style.transform = `translateY(${start * vRowH}px)`;
  inner.innerHTML = filtered.slice(start, end).map(rowHtml).join("");
  vStart = start; vEnd = end;
  // 보이는 곡의 실제 태그를 읽어 채운다(태그 우선, 없으면 파일명 추정 유지).
  for (const t of filtered.slice(start, end)) queueEnrich(t, true);
  // 실제 행 높이를 한 번 재서 보정(폰 글꼴/배율에 따라 달라짐).
  if (force) {
    const first = inner.querySelector(".track");
    if (first) {
      const h = first.getBoundingClientRect().height;
      if (h > 10 && Math.abs(h - vRowH) > 0.5) { vRowH = h; renderWindow(true); }
    }
  }
}

/* ── 앨범 그리드 ──
   앨범 태그로 묶는다. 아직 태그를 안 읽은 곡은 앨범이 비어 "(앨범 미확인)"에 모인다.
   상단 '곡 정보 읽기'로 채울 수 있다(아래 enrichAll). */
function renderAlbums() {
  const box = $("#track-list");
  box.classList.add("album-mode");
  if (!filtered.length) {
    box.innerHTML = `<div class="entries-empty">${library.length ? "검색 결과가 없습니다." : "곡이 없습니다."}</div>`;
    return;
  }
  // 앨범 이름 + 폴더로 묶는다 — 이름만 보면 서로 다른 가수의 "Greatest Hits"·"Best" 가 한 앨범이 됐다.
  // 한 앨범은 보통 한 폴더에 있으니 폴더를 함께 보면 갈리고, 여러 가수가 모인 컴필레이션은 그대로 한 묶음.
  const groups = new Map();
  for (const t of filtered) {
    const key = albumKey(t);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  // 앨범을 골라 열어둔 상태면 그 앨범의 곡 목록(상세)을 보여준다.
  if (selectedAlbum && groups.has(selectedAlbum)) { renderAlbumDetail(selectedAlbum, groups.get(selectedAlbum)); return; }
  selectedAlbum = null;
  const cards = [...groups.entries()].map(([key, ts]) => {
    const ids = ts.map((t) => t.id).join(",");
    return `<div class="album-card" data-ids="${ids}" data-album="${escapeHtml(key)}">
      <div class="album-art">♪</div>
      <div class="album-cap">
        <div class="album-name">${escapeHtml(ts[0].album || "(앨범 미확인)")}</div>
        <div class="album-artist">${escapeHtml(albumArtistOf(ts))} · ${ts.length}곡</div>
      </div>
    </div>`;
  }).join("");
  box.innerHTML = `<div class="album-grid">${cards}</div>`;
}
function albumKey(t) {
  if (!t.album) return "(앨범 미확인)";
  const rel = t.rel || "", slash = rel.lastIndexOf("/");
  return t.album + " |:| " + (slash > 0 ? rel.slice(0, slash) : "");
}
// 앨범 대표 가수: 앨범 아티스트(TPE2) → 모든 곡이 같은 가수면 그 가수 → 아니면 '여러 아티스트'
function albumArtistOf(ts) {
  const aa = ts.find((t) => t.albumArtist)?.albumArtist;
  if (aa) return aa;
  const set = new Set(ts.map((t) => t.artist).filter(Boolean));
  return set.size === 1 ? [...set][0] : set.size ? "여러 아티스트" : "";
}
// 앨범 상세: 헤더(커버·정보·전체/셔플 재생) + 곡 목록. PC 앨범 상세와 결을 맞춤.
function renderAlbumDetail(albumKeyStr, ts) {
  const box = $("#track-list");
  const album = ts[0].album || "(앨범 미확인)";
  // 트랙 번호(TRCK) 순 — 번호가 없는 곡(예전에 읽은 캐시)은 뒤에 제목순
  const tracks = ts.slice().sort((a, b) => ((a.track || 9999) - (b.track || 9999)) || collator.compare(a.title || "", b.title || ""));
  const artist = albumArtistOf(tracks);
  const years = [...new Set(tracks.map((t) => t.year).filter(Boolean))].sort();
  const rows = tracks.map((t) => `
    <div class="track" data-id="${t.id}">
      <div class="track-thumb">♪</div>
      <div class="track-body">
        <div class="track-title">${escapeHtml(t.title)}</div>
        <div class="track-artist">${escapeHtml(t.artist || "")}</div>
      </div>
      <button class="track-add" data-add="${t.id}">＋</button>
    </div>`).join("");
  box.innerHTML = `<div class="albumdetail">
      <div class="ad-head">
        <button class="pld-back" id="ad-back">‹</button>
        <div class="ad-art" id="ad-art">♪</div>
        <div class="ad-info">
          <div class="ad-name">${escapeHtml(album)}</div>
          <div class="ad-sub">${escapeHtml(artist)} · ${tracks.length}곡${years.length ? " · " + escapeHtml(years.join("/")) : ""}</div>
          <div class="ad-actions">
            <button class="ad-play" id="ad-playall">▶ 전체재생</button>
            <button class="ad-play alt" id="ad-shuffle">🔀 셔플</button>
          </div>
        </div>
      </div>
      <div class="ad-tracks">${rows}</div>
    </div>`;
  const first = tracks[0];
  // 커버가 늦게 와도 다른 앨범 화면에 붙지 않게 — 받는 동안 지금 열린 앨범이 그대로인지 확인
  const still = () => selectedAlbum === albumKeyStr;
  getSharedCover(first).then(async (url) => {
    if (url) return still() && setAdArt(url);
    await prefetchCover(first);
    const u = await getSharedCover(first);
    if (u && still()) setAdArt(u);
  });
}
function setAdArt(url) {
  const el = $("#ad-art"); if (!el || !url) return;
  el.innerHTML = `<img src="${url}" alt="">`; el.classList.add("has");
}
// 현재 앨범 상세의 곡들을 큐로 만들어 재생(전체/셔플, 또는 특정 곡부터).
function albumQueueIds() {
  return [...$("#track-list").querySelectorAll(".ad-tracks .track")].map((r) => r.dataset.id);
}
function albumPlay(shuffleIt) {
  const first = setQueue(albumQueueIds(), null, shuffleIt || undefined);
  if (!first) return toast("재생할 수 있는 곡이 없습니다.");
  playId(first); openPlayer();
}
function albumPlayFrom(id) {
  const first = setQueue(albumQueueIds(), id);
  if (first) { playId(first); openPlayer(); }
}

/* ───────────────────── 재생 대기열 ───────────────────── */
function rebuildIdIndex() {
  idIndex = new Map();
  library.forEach((t, i) => idIndex.set(t.id, i));
  curIndex = curId != null && idIndex.has(curId) ? idIndex.get(curId) : -1;
}
const libIdx = (id) => (id != null && idIndex.has(id)) ? idIndex.get(id) : -1;
// 0..n-1 을 섞는다. first(>=0) 는 맨 앞에 둔다(지금 고른 곡부터 셔플).
function shuffledRange(n, first) {
  const a = [];
  for (let i = 0; i < n; i++) if (i !== first) a.push(i);
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  if (first >= 0) a.unshift(first);
  return a;
}
// 대기열을 새로 세운다. startId 가 있으면 그 곡부터. 반환: 첫 곡 id(없으면 null).
// forceShuffle: 앨범 '셔플' 버튼처럼 전역 셔플과 무관하게 이번만 섞을 때.
function setQueue(ids, startId, forceShuffle) {
  queue = (ids || []).filter((id) => idIndex.has(id));
  if (!queue.length) { qOrder = []; qPos = -1; return null; }
  const start = startId != null ? queue.indexOf(startId) : -1;
  const sh = forceShuffle ?? shuffle;
  qOrder = sh ? shuffledRange(queue.length, start) : queue.map((_, i) => i);
  qPos = sh ? 0 : Math.max(0, start);
  return queue[qOrder[qPos]];
}
// 지금 보이는 목록을 대기열로(맥락 없이 재생을 시작할 때 — ▶, 이어듣기).
function queueFromView(startId) { return setQueue(filtered.map((t) => t.id), startId); }
// 셔플을 켜고 끌 때: 지금 곡은 그대로 두고 나머지 순서만 바꾼다.
function reorderQueue() {
  if (!queue.length) return;
  const ci = qOrder[qPos] ?? queue.indexOf(curId);
  qOrder = shuffle ? shuffledRange(queue.length, ci) : queue.map((_, i) => i);
  qPos = shuffle ? 0 : Math.max(0, ci);
}
// qOrder 에서 from 다음(dir=±1)의, 라이브러리에 아직 있는 곡 위치. 없으면 -1.
function queueStep(from, dir, wrap) {
  const n = qOrder.length;
  let p = from;
  for (let k = 0; k < n; k++) {
    p += dir;
    if (p >= n) { if (!wrap) return -1; p = 0; }
    if (p < 0) { if (!wrap) return -1; p = n - 1; }
    if (libIdx(queue[qOrder[p]]) >= 0) return p;
  }
  return -1;
}
function playId(id, opts) { const i = libIdx(id); if (i >= 0) playByLibIndex(i, opts); }
function saveUpNext() { LS.set("upnext", upNext.slice(0, 200)); }

/* ───────────────────── 재생 ───────────────────── */
function driveUrl(id) { return `https://www.googleapis.com/drive/v3/files/${id}?alt=media&supportsAllDrives=true`; }
function clearFade() { if (fadeTimer) { clearInterval(fadeTimer); fadeTimer = null; } }

// 새 곡을 재생한다. crossfade=true이고 현재 곡이 재생 중이면 대기 요소에 새 곡을
// 올려 볼륨을 교차시키고, 끝나면 역할을 바꾼다. iOS(볼륨 읽기전용) 등에서는 즉시 전환.
function startPlayback(url, fadeMs) {
  // ‼ 페이드 도중에 또 넘기면(연타) 물러나던 요소가 그 볼륨 그대로 계속 울렸다 — 먼저 멈춘다.
  if (fadeTimer) { clearFade(); try { spare.pause(); spare.volume = 1; } catch (_) {} }
  // 미리 받아 둔 요소가 실제로 재생할 만큼 찼을 때만 쓴다. 앱이 뒤에 있을 때 덜 찬 요소(준비 1)를 틀면
  // 소리가 나기 전에 시스템이 멈춰 버렸다(폰 진단 기록) → 그때는 바로 넘길 때처럼 새로 받는다.
  const spareReady = spare.src === url && (document.visibilityState !== "hidden" || spare.readyState >= 3);
  lastSwitch = spare.src === url ? `미리 받음(준비 ${spare.readyState})` : "새로 받음";
  const canCross = fadeMs > 0 && crossfadeOK && !audio.paused && audio.currentTime > 0
    && audio.src && audio.src !== url;
  if (canCross) {
    const outgoing = audio, incoming = spare;
    const v0 = outgoing.volume;   // 지금 볼륨에서부터 내린다(1로 튀었다 내려가지 않게)
    try { incoming.volume = 0; } catch (_) {}
    // spare에 이 곡을 미리 버퍼링해 뒀으면(preloadNext) src를 다시 설정하지 않는다.
    // 다시 넣으면 버퍼가 버려져 미리 받은 의미가 사라진다.
    if (!spareReady) incoming.src = url;
    // 이미 0초면 건드리지 않는다 — 탐색이 걸리면 받아 둔 준비 상태가 풀린다
    try { if (incoming.currentTime > 0) incoming.currentTime = 0; } catch (_) {}
    audio = incoming; spare = outgoing;   // 새 요소를 '활성'으로 → 이벤트가 새 곡에 귀속
    safePlay(incoming);
    let t = 0; const fadeAt = Date.now();
    fadeTimer = setInterval(() => {
      t += FADE_STEP_MS;
      const r = Math.min(1, t / fadeMs);
      try { incoming.volume = r; } catch (_) {}
      try { outgoing.volume = v0 * (1 - r); } catch (_) {}
      if (r >= 1) {
        // 앱이 뒤에 있으면 새 곡의 소리가 날 때까지 옛 곡을 음량 0 으로 붙들어 둔다(최대 20초).
        // 먼저 멈추면 재생 중인 것이 없다고 보고 시스템이 새 곡까지 멈출 수 있다.
        if (document.visibilityState === "hidden" && t < 20000 && Date.now() - fadeAt < 20000
            && !(incoming.readyState >= 3 && incoming.currentTime > 0)) return;
        clearFade();
        outgoing.pause();
        try { outgoing.currentTime = 0; outgoing.volume = 1; } catch (_) {}
        outgoing.removeAttribute("src"); try { outgoing.load(); } catch (_) {}
        schedulePreloadNext();   // 이제 spare가 비었으니 다음 곡을 미리 버퍼
      }
    }, FADE_STEP_MS);
  } else if (spareReady && audio.src !== url && !spare.error) {   // 미리 받다 실패한 요소는 쓰지 않는다
    // 다음 곡을 대기 요소에 미리 받아 뒀다 → 그 요소로 갈아탄다(버퍼 재사용 = 곡 사이 무음 없음).
    // 예전엔 대기 요소를 비우고 활성 요소에 처음부터 다시 받아, 크로스페이드를 끄면 곡마다 1~2초 끊겼다.
    const outgoing = audio;
    audio = spare; spare = outgoing;
    try { outgoing.pause(); outgoing.removeAttribute("src"); outgoing.load(); outgoing.volume = 1; } catch (_) {}
    try { audio.volume = 1; if (audio.currentTime > 0) audio.currentTime = 0; } catch (_) {}
    safePlay(audio);
    schedulePreloadNext();
  } else {
    try { spare.pause(); if (spare.src !== url) spare.removeAttribute("src"); } catch (_) {}
    try { audio.volume = 1; } catch (_) {}
    if (audio.src !== url) audio.src = url;
    safePlay(audio);
    schedulePreloadNext();
  }
}
/* ── 소리 남 기다리기 · 재생 진단 · 무음 감시 ─────────────────────────── */
let playStartAt = 0;
/* ── 백그라운드 자리 지킴 ──
   안드로이드 크롬은 '실제로 재생 중인 미디어'가 있는 동안만 미디어 알림과 백그라운드 실행을 유지한다.
   ▶ 를 누르고 첫 소리가 나기 전(토큰·Drive 응답 대기)에 앱을 나가거나, 알림에서 ⏭ 를 눌러 옛 곡이
   먼저 멈추면 그 사이 재생 중인 것이 하나도 없어 알림이 사라지고 새 곡도 못 이어졌다.
   → 들리지 않는 로컬 소리(20Hz·-60dB)를 **재생하는 내내** 함께 틀고, 멈출 때만 같이 멈춘다.
   ‼ v41 은 곡을 바꿀 때만 틀었는데 폰에서는 여전히 알림이 사라졌다. 크롬은 재생 중인 것이 0.5초만 없어도
     알림을 내리고, 안드로이드 12+ 는 백그라운드에서 그 알림(포그라운드 서비스)을 다시 못 띄우게 한다.
   ‼ 5초 이하 소리는 크롬이 '효과음'으로 봐 알림을 안 띄운다 → 10초짜리를 반복한다. */
const HOLD_OK = /Android/i.test(navigator.userAgent);
const HOLD_MAX_MS = 60000;
let holdEl = null, holdTimer = null;
function makeHoldUrl() {
  const rate = 8000, n = rate * 10, v = new DataView(new ArrayBuffer(44 + n * 2));
  const str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVEfmt "); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(33 * Math.sin(2 * Math.PI * 20 * i / rate)), true);
  return URL.createObjectURL(new Blob([v.buffer], { type: "audio/wav" }));
}
function holdSession() {
  if (!HOLD_OK) return;
  clearTimeout(holdTimer); holdTimer = setTimeout(releaseSession, HOLD_MAX_MS);   // 끝내 못 틀어도 영원히 잡지 않는다
  if (!holdEl) { holdEl = new Audio(makeHoldUrl()); holdEl.loop = true; }
  if (holdEl.paused) holdEl.play().catch((e) => { if (e && e.name !== "AbortError") playDiag("자리 지킴 실패", e.name); });
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
}
function releaseSession() {
  clearTimeout(holdTimer); holdTimer = null;
  if (holdEl && !holdEl.paused) holdEl.pause();
}
// 곡이 끝나 멈춘 것이고 이어질 곡이 있는가 — 그때 자리를 놓으면 곡 사이에 알림이 사라진다.
let userPause = false, lastSwitch = "", pauseRetry = { gen: -1, n: 0 };
// 사용자가 멈춘 것(버튼·알림·타이머) — 시스템이 멈춘 것과 구분한다.
function pauseByUser() { userPause = true; stopFade(); audio.pause(); releaseSession(); }
// 페이드 중이면 끝내고 물러나던 요소를 비운다.
function stopFade() {
  if (!fadeTimer) return;
  clearFade();
  try { spare.pause(); spare.removeAttribute("src"); audio.volume = 1; } catch (_) {}
}
// 곡을 넘긴 뒤 첫 소리도 나기 전에 시스템이 멈춘 경우만 세 번까지 다시 튼다.
// 이미 듣던 곡이 멈춘 것(전화·다른 앱·이어폰 뽑힘)은 되살리지 않는다.
function recoverPause(el) {
  if (userPause || !playStartAt || el.ended || el.src !== driveUrl(curId)) return false;
  if (pauseRetry.gen !== playGen) pauseRetry = { gen: playGen, n: 0 };
  const n = ++pauseRetry.n, gen = playGen;
  playDiag("넘기다 멈춤", `${((performance.now() - playStartAt) / 1000).toFixed(1)}초에 시스템이 멈춤 · ${lastSwitch} · 준비 ${el.readyState} · 자리 ${holding() ? "유지" : "없음"} · ${n > 3 ? "포기" : "다시 틂 " + n}`);
  if (n > 3) return false;
  holdSession(); setPlayIcons("wait");
  setTimeout(() => { if (gen === playGen && !userPause && audio.paused) safePlay(audio); }, n === 1 ? 0 : 700 * n);
  return true;
}
function endedWithNext(el) {
  return el.ended && !sleepAfterTrack
    && (repeat === "one" || el.src !== driveUrl(curId) || peekNextIndex() >= 0);
}
// 앱이 화면에 없을 때의 곡 넘김을 진단에 남긴다(폰에서만 생기는 알림 사라짐 추적용).
function diagHidden(how) {
  if (document.visibilityState !== "hidden") return;
  const t0 = Date.now(), gen = playGen;
  setTimeout(() => {
    if (gen !== playGen) return;
    playDiag("뒤에서 넘김", `${how} · ${lastSwitch} · ${((Date.now() - t0) / 1000).toFixed(1)}초 뒤 · 곡 ${audio.paused ? "멈춤" : "재생"} ${audio.currentTime.toFixed(1)}초 · 준비 ${audio.readyState} · 자리 ${holding() ? "유지" : "없음"}`);
  }, 3000);
}
const holding = () => !!holdEl && !holdEl.paused;
// 지금 곡이 실제로 소리를 내기 시작하면(playing) 풀린다. 최대 maxMs. 그새 곡이 바뀌어도 풀린다.
function whenAudible(gen, maxMs) {
  return new Promise((resolve) => {
    if (gen !== playGen) return resolve(false);
    if (!audio.paused && audio.readyState >= 3 && audio.currentTime > 0) return resolve(true);
    const el = audio;
    const done = (v) => { clearTimeout(t); el.removeEventListener("playing", on); resolve(v); };
    const on = () => done(true);
    const t = setTimeout(() => done(false), maxMs);
    el.addEventListener("playing", on);
  });
}
// 재생 진단 기록(설정 › 재생 진단) — 폰에서만 생기는 문제를 나중에 확인하려고 남긴다.
function playDiag(kind, detail) {
  const t = curIndex >= 0 ? library[curIndex] : null;
  const log = LS.get("play_diag", []);
  log.unshift({ ts: Date.now(), kind, detail: detail || "", track: t ? (t.title || t.name || "").slice(0, 40) : "" });
  LS.set("play_diag", log.slice(0, 40));
  if (activeTab === "settings") renderSettings();
}
// 무음 감시 — 재생 중인데 소리가 안 나는 세 가지 경우를 1초마다 확인해 스스로 고친다.
//  ① 볼륨이 0에 머묾(크로스페이드 페이드가 끝나지 못함) — 예전엔 일시정지→재생을 눌러야 1로 돌아왔다
//  ② 효과 그래프(EQ·공간감·평준화)가 멈춤 — 재생 표시인데 무음
//  ③ 스트림이 멈춤(6초 넘게 위치가 그대로) — 같은 위치에서 다시 받는다
let fadingOut = false, wdLastPos = -1, wdStuckSince = 0, wdTimer = null;
function watchdog() {
  if (audio.paused || !audio.src) { wdStuckSince = 0; wdLastPos = -1; return; }
  if (!fadeTimer && !fadingOut && crossfadeOK && audio.volume < 0.05) {
    try { audio.volume = 1; } catch (_) {}
    playDiag("볼륨 0 복구", "페이드가 끝나지 않은 채 멈춰 있었음");
  }
  if (actx && spaceReady && actx.state !== "running" && actx.state !== "closed") {
    resumeAudioGraph();
    playDiag("효과 그래프 재개", "상태: " + actx.state);
  }
  const pos = audio.currentTime;
  if (Math.abs(pos - wdLastPos) > 0.05) { wdLastPos = pos; wdStuckSince = 0; return; }
  if (!wdStuckSince) { wdStuckSince = Date.now(); return; }
  if (Date.now() - wdStuckSince > 6000 && navigator.onLine) {
    wdStuckSince = 0;
    playDiag("스트림 멈춤", `${pos.toFixed(1)}초에서 6초 넘게 멈춤 · 준비상태 ${audio.readyState} · 다시 받음`);
    onStreamError();
  }
}
function startWatchdog() { if (!wdTimer) wdTimer = setInterval(watchdog, 1000); }

// play() 거절 처리 — 자동재생 차단(NotAllowedError)이면 ▶ 로 되돌려 사용자가 누르게 한다.
// AbortError(그새 src 가 바뀜)는 정상. 스트림 오류는 'error' 이벤트(onStreamError)가 맡는다.
function safePlay(el) {
  if (el === audio) { userPause = false; holdSession(); }   // 소리가 날 때까지 자리를 지킨다(끝내 안 나면 60초 뒤 놓음)
  const p = el.play();
  if (p && p.catch) p.catch((e) => {
    if (e && e.name === "NotAllowedError" && el === audio) { setPlayIcons(false); playDiag("재생 거절", "브라우저가 자동재생을 막음 — ▶ 를 눌러야 함"); }
  });
  startWatchdog();
  return p;
}
function setPlayIcons(state) {   // true=재생 중, false=멈춤, "wait"=불러오는 중
  if (state === false) releaseSession();
  const s = state === "wait" ? "…" : state ? "❚❚" : "▶";
  $("#mini-play").textContent = s; $("#btn-play").textContent = s;
}

// ── 다음 곡 미리 버퍼링(순차 재생일 때만) ──────────────────────────────
// 재생 중 곡을 넘기거나 자동으로 다음 곡으로 갈 때, 그때부터 스트림을 새로 열면
// Drive 첫 바이트 지연이 보인다. 다음 곡을 대기(spare) 요소에 미리 올려 브라우저가
// 앞부분을 버퍼링해 두면, 넘길 때 곧바로 소리가 난다. 셔플·마지막 곡(반복 아님)이면
// 예측이 안 되거나 다음이 없어 건너뛴다. 데이터는 다음 1곡분만 더 쓴다.
// 셔플도 순서(qOrder)가 미리 정해져 있어 예측된다 → 셔플에서도 미리 받는다(예전엔 셔플이면 곡마다 끊김).
function peekNextIndex() {
  for (const id of upNext) { const i = libIdx(id); if (i >= 0) return i; }
  if (repeat === "one") return -1;
  const p = queueStep(qPos, +1, repeat === "all");
  return p < 0 ? -1 : libIdx(queue[qOrder[p]]);
}
let preloadTimer = null;
function schedulePreloadNext() {
  clearTimeout(preloadTimer);
  // 현재 곡의 초반 버퍼링과 대역폭 경쟁을 피해 잠깐 뒤에 시작한다.
  preloadTimer = setTimeout(preloadNext, 2500);
}
function preloadNext() {
  if (fadeTimer || audio.paused) return;        // 페이드 중(spare 사용 중)·정지 중엔 안 함
  const ni = peekNextIndex();
  if (ni < 0) return;
  const t = library[ni];
  if (!t || !t.id) return;
  const url = driveUrl(t.id);
  if (spare.src === url) return;                 // 이미 이 곡을 물려둠
  try {
    spare.pause();
    spare.preload = "auto";
    spare.src = url;                             // 브라우저가 앞부분을 미리 버퍼(재생 안 함)
  } catch (_) {}
  prefetchCover(t);                              // 다음 곡 커버도 미리(공유 파일)
}

/* ───────────────────── 공간감/울림 효과 (Web Audio) ─────────────────────
   갤럭시 내장 Dolby Atmos는 OS가 출력 전체에 거는 것이라 앱이 못 켠다. 이건 그와
   별개로, 앱이 <audio> 출력을 Web Audio 그래프에 태워 리버브(울림)+스테레오 확장을
   직접 거는 효과다. 두 오디오 요소(크로스페이드용) 모두 한 그래프에 물린다.
   기본 꺼짐. 켤 때만 그래프를 만든다(안 켜면 기존 재생 경로를 전혀 안 건드림). */
// 그래프: source → spComp(음량 평준화 컴프) → spMakeup → [spDry(통과) + spPre→spConv→spWet(리버브)] → 출력
// 공간감(리버브)과 음량 평준화(컴프레션)를 한 체인에서 각각 켜고 끈다. 둘 다 꺼져 있으면
// 그래프를 아예 만들지 않아 기존 재생 경로를 안 건드린다.
let actx = null, spDry = null, spWet = null, spConv = null, spPre = null, spComp = null, spMakeup = null, spLimit = null;
let spaceReady = false, spaceApplied = false, normApplied = false;
let curSpaceMode = "off";   // 현재 공간감 모드 — 일시정지 때 잔향을 껐다가 재생 때 되살리기 위함
const spaceSources = new WeakMap();
const SPACE_PRESETS = {
  off:  { dry: 1.0, wet: 0.0, pre: 0.0, ir: null },
  soft: { dry: 0.92, wet: 0.16, pre: 0.02, ir: [2.0, 2.4] },
  wide: { dry: 0.85, wet: 0.32, pre: 0.03, ir: [2.6, 1.8] },
};
function makeIR(seconds, decay) {
  const rate = actx.sampleRate, len = Math.max(1, (seconds * rate) | 0);
  const buf = actx.createBuffer(2, len, rate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
  }
  return buf;
}
// 컴프레서를 '투명'(압축 안 함)으로 — 음량 평준화 끔 상태.
function setCompTransparent() {
  if (!spComp) return;
  spComp.threshold.value = 0; spComp.knee.value = 0; spComp.ratio.value = 1;
  spComp.attack.value = 0.003; spComp.release.value = 0.25;
  if (spMakeup) spMakeup.gain.value = 1;
}
function routeSpace(el) {
  if (!actx || spaceSources.has(el)) return;
  try {
    const s = actx.createMediaElementSource(el);
    s.connect(spComp);            // 모든 소리는 컴프레서를 먼저 지난다(투명이면 무변화)
    spaceSources.set(el, s);
  } catch (_) { /* 이미 연결됐거나 실패 — 무시 */ }
}
function ensureSpaceGraph() {
  if (spaceReady) return true;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    actx = new AC();
    spComp = actx.createDynamicsCompressor(); setCompTransparent();
    spMakeup = actx.createGain(); spMakeup.gain.value = 1;
    spDry = actx.createGain(); spWet = actx.createGain();
    spConv = actx.createConvolver(); spPre = actx.createDelay(0.2);
    spConv.buffer = makeIR(2.2, 2.0);
    buildEqNodes();               // 10밴드 EQ 노드(프리앰프 + 밴드) 생성
    spComp.connect(spMakeup);
    // 컴프 → 메이크업 → [프리앰프 → 밴드0..9] → 여기서 dry/reverb로 분기.
    // EQ는 dry·wet(리버브) 양쪽에 모두 걸린다. 모든 이득 0dB면 사실상 무변화라 항상 물려둬도 안전.
    spMakeup.connect(eqPreamp);
    let prev = eqPreamp;
    for (const b of eqBands) { prev.connect(b); prev = b; }
    prev.connect(spDry); prev.connect(spPre);
    spPre.connect(spConv); spConv.connect(spWet);
    // 마지막에 리미터 — EQ 를 크게 올려도 0dBFS 를 넘겨 찢어지지 않게(평소엔 거의 손대지 않음)
    spLimit = actx.createDynamicsCompressor();
    updateLimiter();   // 소리를 키우는 설정이 있을 때만 동작 — 평소엔 투명(원음 그대로)
    spDry.connect(spLimit); spWet.connect(spLimit); spLimit.connect(actx.destination);
    // 전화·알림·블루투스 전환으로 그래프가 멈추면(재생 표시인데 무음) 재생 중일 때 바로 되살린다
    actx.onstatechange = () => { if (actx.state !== "running" && !audio.paused) resumeAudioGraph(); };
    routeSpace(audio); routeSpace(spare);
    spaceReady = true;
    applyEq();                    // 저장된 EQ 설정을 실제 노드에 반영
    return true;
  } catch (_) { spaceReady = false; return false; }
}
// 리미터는 '소리를 키우는' 설정(EQ 부스트·프리앰프 +, 음량 평준화)이 있을 때만 건다.
// ‼ v36 에선 늘 걸려 있어, 0dBFS 가까이 꽉 찬 요즘 마스터링을 EQ 를 꺼 둬도 미세하게 눌렀다(음질 손해).
//   그래프가 한 번 생기면 해제할 수 없으므로(createMediaElementSource) 끄는 대신 '투명'으로 둔다.
function updateLimiter() {
  if (!spLimit) return;
  const boost = (eqEnabled && (eqPreampDb > 0 || eqGains.some((g) => g > 0))) || !!LS.get("norm_fx", "");
  // ‼ -1dB·어택 2ms 로는 크롬 컴프레서(자동 메이크업 게인 포함)가 피크를 못 잡아 0dBFS 를 넘겨 찢어졌다
  //   (v38 실측: 평준화 켜면 Believer 11초에 3,970샘플 클리핑). -3dB·1ms 로 잡으면 피크 0.98 이하·클리핑 0.
  if (boost) {
    spLimit.threshold.value = -3; spLimit.knee.value = 0; spLimit.ratio.value = 20;
    spLimit.attack.value = 0.001; spLimit.release.value = 0.1;
  } else {
    spLimit.threshold.value = 0; spLimit.knee.value = 0; spLimit.ratio.value = 1;   // 통과
  }
}
function resumeAudioGraph() {
  if (actx && actx.state !== "running" && actx.state !== "closed") actx.resume().catch(() => {});
}
function reflectSpaceUI(mode) {
  // 공간감 버튼(off/soft/wide)만 토글한다. 같은 줄의 '평준화'(#fx-norm)는
  // 별도 상태(reflectNormUI)라 건드리면 안 된다.
  document.querySelectorAll("#fxrow .fx-btn[data-fx]").forEach((b) =>
    b.classList.toggle("active", b.dataset.fx === mode));
}
function applySpace(mode, save) {
  if (!SPACE_PRESETS[mode]) mode = "off";
  curSpaceMode = mode;
  if (save !== false) LS.set("space_fx", mode);
  reflectSpaceUI(mode);
  if (mode === "off") {
    if (spaceReady) { spDry.gain.value = 1; spWet.gain.value = 0; }   // 그래프는 둔 채 통과만
    return;
  }
  if (!ensureSpaceGraph()) { toast("이 기기에선 공간감 효과를 쓸 수 없어요."); LS.set("space_fx", "off"); reflectSpaceUI("off"); return; }
  if (actx.state === "suspended") actx.resume().catch(() => {});
  const p = SPACE_PRESETS[mode];
  if (p.ir) spConv.buffer = makeIR(p.ir[0], p.ir[1]);
  spPre.delayTime.value = p.pre;
  spDry.gain.value = p.dry; spWet.gain.value = p.wet;
}
// 일시정지/정지 때 리버브(울림) 잔향을 즉시 끊는다. 안 그러면 소리를 멈춰도
// 컨볼버 꼬리(~2초)가 계속 울린다. 재생을 다시 켜면 restoreReverb로 되살린다.
function killReverbTail() {
  if (spaceReady && spWet) { try { spWet.gain.value = 0; } catch (_) {} }
}
function restoreReverb() {
  if (spaceReady && spWet && curSpaceMode !== "off" && SPACE_PRESETS[curSpaceMode]) {
    try { spWet.gain.value = SPACE_PRESETS[curSpaceMode].wet; } catch (_) {}
  }
}
// 음량 평준화: 완만한 컴프레션 + 메이크업 게인으로 곡 간 볼륨 차를 줄인다(PC normvol과 결 맞춤).
function reflectNormUI(on) { const b = $("#fx-norm"); if (b) b.classList.toggle("active", !!on); }
function applyNormalize(on, save) {
  on = !!on;
  if (save !== false) LS.set("norm_fx", on ? "1" : "");
  reflectNormUI(on);
  if (!on) { if (spaceReady) { setCompTransparent(); updateLimiter(); } return; }
  if (!ensureSpaceGraph()) { toast("이 기기에선 음량 평준화를 쓸 수 없어요."); LS.set("norm_fx", ""); reflectNormUI(false); return; }
  if (actx.state === "suspended") actx.resume().catch(() => {});
  spComp.threshold.value = -24; spComp.knee.value = 30; spComp.ratio.value = 3;
  spComp.attack.value = 0.01; spComp.release.value = 0.3;
  // 눌린 큰음을 보상해 조용한 곡을 끌어올림. 크롬 컴프레서가 자체 메이크업 게인을 이미 더하므로
  // 1.6(+4dB)이면 큰 곡까지 키워 클리핑됐다. 1.25 면 곡 간 차이 축소는 같고(14.7→9.5dB) 클리핑은 없다.
  spMakeup.gain.value = 1.25;
  updateLimiter();
}

/* ───────────────────── 이퀄라이저 (10밴드 그래픽 EQ) ─────────────────────
   PC(VLC 10밴드 EQ)와 같은 대역으로, 폰에선 Web Audio BiquadFilter 체인으로 구현.
   양끝은 shelf, 가운데는 peaking 필터. 모든 이득 0dB면 소리가 그대로 통과(무변화)라
   그래프에 항상 물려도 안전하다. 켜야만 사용자가 준 이득값을 실제로 건다. */
const EQ_FREQS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const EQ_PRESETS = {
  "플랫":   [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  "팝":     [-1, 0, 2, 4, 4, 2, 0, -1, -1, -1],
  "록":     [4, 3, 1, -1, -1, 1, 3, 4, 4, 4],
  "재즈":   [3, 2, 1, 2, -1, -1, 0, 1, 2, 3],
  "클래식": [4, 3, 2, 0, -1, -1, 0, 2, 3, 4],
  "저음 강화": [6, 5, 4, 2, 0, -1, -1, -1, -1, -1],
  "고음 강화": [-2, -2, -1, 0, 1, 2, 3, 4, 5, 5],
  "보컬":   [-2, -1, 0, 2, 4, 4, 3, 1, 0, -1],
};
let eqEnabled = false, eqPreampDb = 0, eqGains = EQ_FREQS.map(() => 0);
let eqPreamp = null, eqBands = null, eqApplied = false;
const dbToGain = (db) => Math.pow(10, (db || 0) / 20);
function buildEqNodes() {
  eqPreamp = actx.createGain();
  eqBands = EQ_FREQS.map((f, i) => {
    const b = actx.createBiquadFilter();
    b.type = i === 0 ? "lowshelf" : i === EQ_FREQS.length - 1 ? "highshelf" : "peaking";
    b.frequency.value = f;
    if (b.type === "peaking") b.Q.value = 1.1;
    b.gain.value = 0;
    return b;
  });
}
function applyEq() {
  if (!eqPreamp || !eqBands) return;
  eqPreamp.gain.value = eqEnabled ? dbToGain(eqPreampDb) : 1;
  eqBands.forEach((b, i) => { try { b.gain.value = eqEnabled ? (eqGains[i] || 0) : 0; } catch (_) {} });
  updateLimiter();
}
function loadEqState() {
  eqEnabled = !!LS.get("eq_on", "");
  eqPreampDb = +LS.get("eq_pre", 0) || 0;
  const g = LS.get("eq_gains", null);
  if (Array.isArray(g) && g.length === EQ_FREQS.length) eqGains = g.map((v) => +v || 0);
}
function saveEqState() {
  LS.set("eq_on", eqEnabled ? "1" : "");
  LS.set("eq_pre", eqPreampDb);
  LS.set("eq_gains", eqGains);
}
function reflectEqBtn() { const b = $("#fx-eq"); if (b) b.classList.toggle("active", eqEnabled); }
function setEqEnabled(on) {
  eqEnabled = !!on;
  if (eqEnabled) {
    if (!ensureSpaceGraph()) { toast("이 기기에선 EQ를 쓸 수 없어요."); eqEnabled = false; saveEqState(); reflectEqBtn(); return; }
    if (actx.state === "suspended") actx.resume().catch(() => {});
  }
  saveEqState(); applyEq(); reflectEqBtn(); syncEqSheet();
}
function setEqBand(i, db) {
  eqGains[i] = +db || 0; saveEqState();
  if (eqEnabled && eqBands && eqBands[i]) { try { eqBands[i].gain.value = eqGains[i]; } catch (_) {} }
  updateLimiter();
}
function setEqPreamp(db) {
  eqPreampDb = +db || 0; saveEqState();
  if (eqEnabled && eqPreamp) { try { eqPreamp.gain.value = dbToGain(eqPreampDb); } catch (_) {} }
  updateLimiter();
}
function applyEqPreset(name) {
  const p = EQ_PRESETS[name]; if (!p) return;
  eqGains = p.slice();
  if (!eqEnabled) { eqEnabled = true; if (!ensureSpaceGraph()) { eqEnabled = false; } else if (actx.state === "suspended") actx.resume().catch(() => {}); }
  saveEqState(); applyEq(); reflectEqBtn(); syncEqSheet();
}
// EQ 바텀시트: 켜기 스위치 + 프리셋 칩 + 프리앰프/10밴드 슬라이더.
function renderEqSheet() {
  const chips = Object.keys(EQ_PRESETS).map((n) =>
    `<button class="eq-chip" data-eqpreset="${escapeHtml(n)}">${escapeHtml(n)}</button>`).join("");
  const freqLabel = (f) => (f >= 1000 ? (f / 1000) + "k" : "" + f);
  const bands = EQ_FREQS.map((f, i) =>
    `<div class="eq-band">
       <input class="eq-slider" type="range" min="-12" max="12" step="1" value="${eqGains[i] || 0}" data-eqband="${i}" orient="vertical">
       <div class="eq-band-val" data-eqval="${i}">${eqGains[i] > 0 ? "+" : ""}${eqGains[i] || 0}</div>
       <div class="eq-band-freq">${freqLabel(f)}</div>
     </div>`).join("");
  $("#eq-body").innerHTML =
    `<div class="eq-toprow">
       <button class="eq-toggle${eqEnabled ? " on" : ""}" id="eq-toggle">${eqEnabled ? "켜짐" : "꺼짐"}</button>
       <div class="eq-preamp">
         <span>프리앰프</span>
         <input id="eq-preamp" type="range" min="-12" max="12" step="1" value="${eqPreampDb}">
         <span id="eq-preamp-val">${eqPreampDb > 0 ? "+" : ""}${eqPreampDb}dB</span>
       </div>
     </div>
     <div class="eq-chips">${chips}</div>
     <div class="eq-bands">${bands}</div>`;
}
function syncEqSheet() {
  const s = $("#eq-sheet"); if (!s || s.hidden) return;
  const tg = $("#eq-toggle"); if (tg) { tg.classList.toggle("on", eqEnabled); tg.textContent = eqEnabled ? "켜짐" : "꺼짐"; }
  EQ_FREQS.forEach((f, i) => {
    const sl = $(`[data-eqband="${i}"]`), v = $(`[data-eqval="${i}"]`);
    if (sl) sl.value = eqGains[i] || 0;
    if (v) v.textContent = (eqGains[i] > 0 ? "+" : "") + (eqGains[i] || 0);
  });
  const pa = $("#eq-preamp"), pav = $("#eq-preamp-val");
  if (pa) pa.value = eqPreampDb;
  if (pav) pav.textContent = (eqPreampDb > 0 ? "+" : "") + eqPreampDb + "dB";
}
function openEqSheet() {
  renderEqSheet();
  const s = $("#eq-sheet"); s.hidden = false;
  requestAnimationFrame(() => s.classList.add("open"));
  try { history.pushState({ taEq: 1 }, ""); } catch (_) {}
}
function closeEqSheet() {
  const s = $("#eq-sheet"); s.classList.remove("open");
  setTimeout(() => { s.hidden = true; }, 200);
}

/* ───────────────────── 슬립 타이머 ─────────────────────
   일정 시간(또는 '이 곡 끝나면') 뒤에 자동으로 재생을 멈춘다. 잠들기 전 음악용. */
function setSleep(min) {
  clearTimeout(sleepTimer); clearInterval(sleepTick);
  sleepTimer = null; sleepTick = null; sleepAfterTrack = false; sleepEndAt = 0;
  if (min === "track") { sleepAfterTrack = true; reflectSleep(); toast("이 곡이 끝나면 정지합니다."); closeSleepSheet(); return; }
  if (!min) { reflectSleep(); toast("타이머를 껐습니다."); closeSleepSheet(); return; }
  sleepEndAt = Date.now() + min * 60000;
  sleepTimer = setTimeout(sleepFire, min * 60000);
  sleepTick = setInterval(reflectSleep, 15000);
  reflectSleep(); toast(`${min}분 후 정지합니다.`); closeSleepSheet();
}
function sleepFire() {
  clearInterval(sleepTick); sleepTick = null; sleepTimer = null; sleepEndAt = 0;
  fadeOutAndPause(); reflectSleep(); toast("타이머로 정지했습니다.");
}
// 부드럽게 볼륨을 줄이며 멈춘다(볼륨 조절 불가 기기는 즉시 정지).
function fadeOutAndPause() {
  if (!crossfadeOK) { pauseByUser(); return; }
  let v = audio.volume;
  fadingOut = true;   // 슬립 타이머 페이드아웃 중엔 무음 감시가 볼륨을 되돌리지 않게
  const iv = setInterval(() => {
    v -= 0.05; try { audio.volume = Math.max(0, v); } catch (_) {}
    if (v <= 0) { clearInterval(iv); pauseByUser(); try { audio.volume = 1; } catch (_) {} fadingOut = false; }
  }, 80);
}
function reflectSleep() {
  const b = $("#fx-sleep"); if (!b) return;
  if (sleepAfterTrack) { b.classList.add("active"); b.textContent = "🌙곡"; return; }
  if (sleepEndAt) { const m = Math.max(0, Math.ceil((sleepEndAt - Date.now()) / 60000)); b.classList.add("active"); b.textContent = "🌙" + m; return; }
  b.classList.remove("active"); b.textContent = "🌙";
}
function openSleepSheet() {
  const s = $("#sleep-sheet"); s.hidden = false;
  requestAnimationFrame(() => s.classList.add("open"));
  try { history.pushState({ taSleep: 1 }, ""); } catch (_) {}
}
function closeSleepSheet() {
  const s = $("#sleep-sheet"); if (!s) return; s.classList.remove("open");
  setTimeout(() => { s.hidden = true; }, 200);
}

/* ───────────────────── 이어듣기(마지막 곡·재생 위치) ─────────────────────
   PC의 '마지막 곡 이어재생'처럼, 앱을 다시 열면 마지막 곡을 위치까지 복원한다.
   자동재생은 브라우저가 막으므로 미니바에 곡을 올려두고, 재생을 누르면 그 위치부터. */
function saveResume(force) {
  if (curIndex < 0) return;
  const now = Date.now();
  if (!force && now - resumeSaveT < 4000) return;
  resumeSaveT = now;
  const t = library[curIndex]; if (!t) return;
  LS.set("resume", { rel: t.rel, pos: audio.currentTime || 0 });
}
function restoreResume() {
  if (curIndex >= 0) return;                 // 이미 재생/복원됨
  const r = LS.get("resume", null); if (!r || !r.rel) return;
  const t = trackByRel(r.rel); if (!t) return;
  const idx = libIdx(t.id); if (idx < 0) return;
  curIndex = idx; curId = t.id; resumeTrackId = t.id; pendingSeek = r.pos || 0;
  queueFromView(t.id);                       // 이어서 ⏭ 하면 보이는 목록의 다음 곡
  $("#mini").hidden = false;
  setNowPlaying({ title: t.title, artist: t.artist, album: t.album || "", year: t.year, genre: t.genre, cover: null });
  setPlayIcons(false);
  updateMediaSession(t.title, t.artist, t.album || "", null);
  getCachedCover(t).then((url) => {
    if (!url || curIndex !== idx) { url && URL.revokeObjectURL(url); return; }
    curCoverUrl = url; shownCoverForId = t.id;
    setCoverImg("#cover", url); setCoverImg("#mini-art", url);
  });
}

/* ───────────────────── 통계 ─────────────────────
   라이브러리 태그로 아티스트·장르·연대 분포를 막대그래프로 보여준다(PC 통계와 결 맞춤). */
function barChart(title, entries) {
  if (!entries.length) return "";
  const max = Math.max(...entries.map((e) => e[1]));
  const rows = entries.map(([k, v]) => `
    <div class="stat-row">
      <div class="stat-key">${escapeHtml(k)}</div>
      <div class="stat-bar"><span style="width:${Math.max(3, Math.round(v / max * 100))}%"></span></div>
      <div class="stat-val">${v}</div>
    </div>`).join("");
  return `<div class="stat-block"><h3>${escapeHtml(title)}</h3>${rows}</div>`;
}
function renderStats() {
  const box = $("#stats-body"); if (!box) return;
  const enr = library.filter((t) => t.enriched);
  if (!enr.length) {
    box.innerHTML = `<div class="entries-empty">아직 곡 정보를 읽는 중입니다.<br>잠시 후 다시 열어보세요.<br>(곡 탭의 '곡 정보 읽기'로 앞당길 수 있어요)</div>`;
    return;
  }
  const tally = (fn) => { const m = new Map(); for (const t of enr) { const v = fn(t); if (!v) continue; m.set(v, (m.get(v) || 0) + 1); } return m; };
  const byCount = (m) => [...m.entries()].sort((a, b) => b[1] - a[1]);
  const artists = byCount(tally((t) => t.artist)).slice(0, 12);
  const genres = byCount(tally((t) => t.genre)).slice(0, 10);
  const decMap = tally((t) => { const y = parseInt(t.year); return y ? `${Math.floor(y / 10) * 10}` : ""; });
  const decades = [...decMap.entries()].sort((a, b) => parseInt(a[0]) - parseInt(b[0])).map(([k, v]) => [k + "년대", v]);
  box.innerHTML =
    `<div class="stat-summary">${library.length}곡 · 아티스트 ${tally((t) => t.artist).size} · 앨범 ${tally((t) => t.album).size} · 장르 ${tally((t) => t.genre).size}</div>`
    + barChart("아티스트 TOP", artists)
    + barChart("장르", genres)
    + barChart("연대", decades)
    + (enr.length < library.length ? `<div class="stat-note">${library.length - enr.length}곡은 아직 정보를 읽는 중이라 통계에서 빠졌습니다.</div>` : "");
}

async function playByLibIndex(i, opts = {}) {
  if (!(i >= 0 && i < library.length)) return;   // undefined·NaN 도 걸러낸다
  // ‼ advancing(곡 끝 자동 넘김 중)은 여기서 풀지 않는다 — 토큰을 받는 동안(최대 수 초) 옛 곡의
  //   timeupdate·ended 가 다음 곡을 또 불러 여러 곡을 건너뛰었다. 새 곡이 실제로 붙은 뒤에 푼다.
  const gen = ++playGen;
  holdSession();   // 터치 순간 바로 — 아래 토큰 대기 중에 앱을 나가도 끊기지 않게
  // 이어듣기: 복원된 그 곡을 시작할 때만 저장 위치로 시크한다. 다른 곡을 고르면 시크 취소.
  if (resumeTrackId) { if (!(library[i] && library[i].id === resumeTrackId)) pendingSeek = null; resumeTrackId = null; }
  curIndex = i;
  curId = library[i].id;
  // 대기열 밖에서 고른 곡(재생큐 등)이 아니면 대기열 위치를 이 곡에 맞춘다.
  if (queue.length && queue[qOrder[qPos]] !== curId) {
    const qi = queue.indexOf(curId), op = qi >= 0 ? qOrder.indexOf(qi) : -1;
    if (op >= 0) qPos = op;
  }
  // 저장된 공간감·음량 평준화 설정을 첫 재생(=사용자 제스처) 때 한 번 실제로 건다.
  if (!spaceApplied) { spaceApplied = true; const m = LS.get("space_fx", "off"); if (m !== "off") applySpace(m, false); }
  if (!normApplied) { normApplied = true; if (LS.get("norm_fx", "")) applyNormalize(true, false); }
  if (!eqApplied) { eqApplied = true; if (eqEnabled) ensureSpaceGraph(); }   // 저장된 EQ를 첫 재생 때 그래프에 반영
  const track = library[i];
  $("#mini").hidden = false;
  // 정보는 태그에서 온 것만 보여준다. 아직 태그를 안 읽은 곡이면 추정값(파일명)을
  // 띄우지 않고 '불러오는 중'으로 두었다가, 아래에서 태그를 읽어 채운다.
  // (목록에서 보이던 곡은 이미 태그를 읽어둬서 known=true → 즉시 정확히 표시)
  const known = !!track.enriched;
  if (curCoverUrl) { URL.revokeObjectURL(curCoverUrl); curCoverUrl = null; }
  shownCoverForId = null;
  setNowPlaying({
    title: known ? track.title : "불러오는 중…",
    artist: known ? track.artist : "",
    album: known ? (track.album || "") : "",
    year: known ? track.year : "", genre: known ? track.genre : "",
    cover: null,
  });
  updateMediaSession(known ? track.title : (track.title || ""),
                     known ? track.artist : "", known ? (track.album || "") : "", null);
  setPlayIcons("wait");
  lyrics = null; curLyricLine = -1;
  refresh();
  $("#lyrics").innerHTML = `<div class="spinner"></div>`;

  playStartAt = performance.now();   // 누른 순간 → 실제 소리까지 걸린 시간을 진단 기록에 남긴다
  // 캐시된 커버가 있으면 다운로드를 기다리지 않고 즉시 표시(가장 큰 체감 개선).
  const cachedCover = getCachedCover(track).then((url) => {
    if (!url) return false;
    if (i !== curIndex || shownCoverForId === track.id) { URL.revokeObjectURL(url); return true; }
    if (curCoverUrl) URL.revokeObjectURL(curCoverUrl);
    curCoverUrl = url; shownCoverForId = track.id;
    setCoverImg("#cover", url); setCoverImg("#mini-art", url);
    return true;
  });
  // 캐시에 없으면 공유 커버 파일을 받는다 — 단, **소리가 난 뒤에**(최대 1.5초 대기).
  // 예전엔 누르자마자 커버·태그(256KB)를 음악 스트림과 동시에 받아, 첫 소리가 그만큼 늦었다.
  cachedCover.then((has) => has ? null : whenAudible(gen, 1500).then(() => gen === playGen ? storeCoverBytes(track) : null)).then((cov) => {
    if (!cov || i !== curIndex || shownCoverForId === track.id) { cov && coverDiagNote("store", cov.data.length); return; }
    putCachedCover(track, cov.data, cov.mime);
    const u = URL.createObjectURL(new Blob([cov.data], { type: cov.mime }));
    if (curCoverUrl) URL.revokeObjectURL(curCoverUrl);
    curCoverUrl = u; shownCoverForId = track.id;
    setCoverImg("#cover", u); setCoverImg("#mini-art", u);
    coverDiagNote("store", cov.data.length);
  });

  try {
    await ensureToken();
    if (gen !== playGen) return;   // 토큰을 받는 사이 다른 곡이 골라졌다 — 옛 요청은 붙이지 않는다
    sendTokenToSW();   // <audio> 요청 전에 SW가 토큰을 갖고 있도록
    // 스트리밍 재생 — SW가 Authorization을 주입하므로 Drive URL을 직접 <audio>에.
    if (curObjectUrl) { URL.revokeObjectURL(curObjectUrl); curObjectUrl = null; }
    // 곡 끝 자동 넘김은 긴 교차(설정), 사람이 넘기거나 고른 곡은 짧은 페이드
    startPlayback(driveUrl(track.id), opts.fade != null ? opts.fade : (opts.crossfade === false ? 0 : MANUAL_FADE_MS));
    advancing = false;             // 새 곡이 붙었다 — 이제 다음 곡 끝에서 다시 넘길 수 있다
    // 메타/커버/가사 — 태그만 '딱 필요한 만큼' 받아 파싱(1MB 고정 아님).
    // 첫 소리를 먼저 — 소리가 나거나 4초가 지난 뒤에 받는다(제목은 목록에서 읽어 둔 값이 이미 떠 있다)
    await whenAudible(gen, 4000);
    if (gen !== playGen) return;
    const buf = await fetchTagExact(track.id);
    if (gen !== playGen) return;   // 그새 다른 곡으로 넘어갔으면 무시
    if (buf) {
      const m = parseID3(buf);
      const title = m.title || track.title, artist = m.artist || track.artist;
      track.title = title; track.artist = artist;
      track.album = m.album || ""; track.year = m.year || ""; track.genre = m.genre || "";
      track.track = m.track || 0; track.albumArtist = m.albumArtist || "";
      track.enriched = true;
      persistLibrary();               // 읽은 태그를 캐시에 저장(다음엔 앨범/정렬에 바로 반영)
      // Drive 썸네일이 이미 커버를 띄웠으면 임베디드는 건드리지 않는다(썸네일 유지·중복 방지).
      // 썸네일이 없거나 늦으면(그새 안 떴으면) 임베디드 커버로 폴백 표시.
      if (m.cover && shownCoverForId !== track.id) {
        putCachedCover(track, m.cover.data, m.cover.mime);
        if (curCoverUrl) URL.revokeObjectURL(curCoverUrl);
        curCoverUrl = URL.createObjectURL(new Blob([m.cover.data], { type: m.cover.mime }));
        shownCoverForId = track.id;
      }
      setNowPlaying({ title, artist, album: m.album, year: m.year, genre: m.genre, cover: curCoverUrl });
      setLyrics(m.uslt);
      updateMediaSession(title, artist, m.album, curCoverUrl);
      refresh();
      // 순차 재생이면 '다음 여러 곡' 커버를 미리 받아둔다(스킵 시 즉시 표시). 셔플은 예측 불가라 생략.
      prefetchCoversAhead(i, 4);
    }
  } catch (e) {
    if (gen !== playGen) return;
    advancing = false;
    toast("재생 실패: " + e.message);
    setPlayIcons(false);
  }
}
function setNowPlaying({ title, artist, album, year, genre, cover }) {
  $("#mini-title").textContent = title || "—";
  $("#mini-artist").textContent = artist || "";
  $("#np-title").textContent = title || "—";
  $("#np-artist").textContent = artist || "";
  $("#np-album").textContent = album || "";
  $("#np-extra").textContent = [year, genre].filter(Boolean).join(" · ");
  setCoverImg("#cover", cover);
  setCoverImg("#mini-art", cover);
}
// 커버 <img> 설정. 커버가 없으면 src=""를 넣지 않는다 — 빈 src는 '깨진 이미지'
// 아이콘을 띄우기 때문이다. 대신 src 속성을 지워 CSS 플레이스홀더(♪)가 보이게 한다.
function setCoverImg(sel, url) {
  const img = $(sel);
  if (!img) return;
  img.onload = img.onerror = null;
  if (url) {
    // 로드 '성공'했을 때만 보이게 한다(has-art). 그 전엔 투명(=♪ 플레이스홀더가 보임)이라
    // 로딩 중이거나 실패해도 '깨진 이미지' 아이콘이 절대 안 뜬다.
    img.classList.remove("has-art");
    img.onload = () => img.classList.add("has-art");
    img.onerror = () => { img.removeAttribute("src"); img.classList.remove("has-art"); };
    img.src = url;
  } else {
    img.removeAttribute("src");
    img.classList.remove("has-art");
  }
}
function setLyrics(uslt) {
  const box = $("#lyrics");
  if (!uslt || !uslt.trim()) { lyrics = { plain: "" }; box.innerHTML = `<div class="ly-empty">가사가 없습니다.<br>(연주곡이거나 태그에 가사가 없어요)</div>`; return; }
  const synced = parseLRC(uslt);
  if (synced.length) {
    lyrics = synced;
    box.innerHTML = synced.map((l, i) => `<div class="ly-line" data-i="${i}">${escapeHtml(l.text || "♪")}</div>`).join("")
      + `<div class="ly-src">USLT · 동기화</div>`;
  } else {
    lyrics = { plain: uslt };
    box.innerHTML = `<div class="ly-plain">${escapeHtml(uslt)}</div>`;
  }
  curLyricLine = -1;
}
function syncLyrics() {
  if (!Array.isArray(lyrics)) return;
  const at = audio.currentTime * 1000 + LYRIC_LEAD_MS;   // 살짝 앞당김
  let idx = -1;
  for (let i = 0; i < lyrics.length; i++) { if (lyrics[i].t <= at) idx = i; else break; }
  if (idx === curLyricLine) return;
  const box = $("#lyrics");
  const lines = box.querySelectorAll(".ly-line");
  if (curLyricLine >= 0 && lines[curLyricLine]) lines[curLyricLine].classList.remove("active");
  curLyricLine = idx;
  if (idx >= 0 && lines[idx]) {
    lines[idx].classList.add("active");
    if (!$("#player").hidden && activePPanel() === "lyrics")
      lines[idx].scrollIntoView({ block: "center", behavior: "smooth" });
  }
}
function nextTrack(auto) {
  // 슬립 타이머 '이 곡 끝나면': 자동 넘김 시점에 다음 곡으로 가지 않고 정지한다.
  if (auto && sleepAfterTrack) { sleepAfterTrack = false; reflectSleep(); stopPlayback(); return; }
  if (repeat === "one" && auto) { audio.currentTime = 0; safePlay(audio); return; }
  // 사용자 지정 재생큐(다음에 재생/큐에 추가)를 가장 먼저 소비한다. 대기열 위치(qPos)는
  // 그대로 두므로, 재생큐가 비면 원래 목록·플레이리스트가 이어진다.
  const fade = auto ? { fade: CROSSFADE_MS } : undefined;
  while (upNext.length) {
    const id = upNext.shift();
    if (libIdx(id) >= 0) { saveUpNext(); reflectUpNext(); playId(id, fade); return; }
  }
  saveUpNext(); reflectUpNext();
  if (!queue.length) { const first = queueFromView(curId); if (!first) return; }
  // 자동 넘김은 반복이 꺼져 있으면 끝에서 멈추고, 버튼(⏭)은 처음으로 돈다.
  const p = queueStep(qPos, +1, repeat === "all" || !auto);
  if (p < 0) return;
  qPos = p; playId(queue[qOrder[p]], fade);
}
// 이전 곡: qOrder 한 칸 뒤 = 셔플이어도 '직전에 들은 곡'(예전엔 라이브러리 배열의 앞 곡).
function prevTrack() {
  if (audio.currentTime > 3) { audio.currentTime = 0; return; }
  if (!queue.length && !queueFromView(curId)) return;
  const p = queueStep(qPos, -1, true);
  if (p < 0) return;
  qPos = p; playId(queue[qOrder[p]]);
}
function togglePlay() {
  // 재생 중인 스트림이 있으면 그것만 켜고 끈다(곡이 목록에서 사라졌어도).
  if (!audio.src) {
    // 이어듣기로 곡만 복원된 상태(아직 스트림을 안 붙임) → 저장 위치부터 실제 재생 시작.
    if (curIndex >= 0) { if (!queue.length) queueFromView(curId); playByLibIndex(curIndex); return; }
    const first = queueFromView(null);
    if (first) playId(first);
    return;
  }
  if (audio.paused) { resumeAudioGraph(); safePlay(audio); return; }
  // 페이드 도중 일시정지: 페이드를 즉시 끝내고(활성 요소만 남김) 멈춘다.
  pauseByUser();
}
// 완전 정지(미디어 알림을 밀어 없앨 때 호출됨) — 재생 멈추고 잠금화면 세션 제거.
function stopPlayback() {
  clearFade();
  userPause = true;
  releaseSession();
  audio.pause();
  try { spare.pause(); spare.removeAttribute("src"); audio.volume = 1; } catch (_) {}
  try { audio.currentTime = 0; } catch (_) {}
  if ("mediaSession" in navigator) {
    navigator.mediaSession.playbackState = "none";
    try { navigator.mediaSession.metadata = null; } catch (_) {}
  }
}

/* 미디어세션(잠금화면/알림/헤드셋 컨트롤) — 앱을 나가도(백그라운드/잠금) OS가
   재생을 이어가고 컨트롤을 띄우게 한다. */
function updateMediaSession(title, artist, album, cover) {
  if (!("mediaSession" in navigator)) return;
  const artwork = cover
    ? [96, 128, 192, 256, 384, 512].map((s) => ({ src: cover, sizes: `${s}x${s}`, type: "image/jpeg" }))
    : [{ src: "./icon-512.png", sizes: "512x512", type: "image/png" }];
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: title || "", artist: artist || "", album: album || "", artwork,
    });
  } catch (_) {}
  const set = (a, fn) => { try { navigator.mediaSession.setActionHandler(a, fn); } catch (_) {} };
  set("play", () => { if (!audio.src) togglePlay(); else { resumeAudioGraph(); safePlay(audio); } });
  set("pause", pauseByUser);
  set("previoustrack", prevTrack);
  set("nexttrack", () => { nextTrack(false); diagHidden("알림 ⏭"); });
  set("stop", () => { playDiag("알림 정지", "시스템이 정지를 보냄"); stopPlayback(); });   // 미디어 알림을 밀어 없애면 재생 중단
  set("seekbackward", (d) => { audio.currentTime = Math.max(0, audio.currentTime - (d.seekOffset || 10)); });
  set("seekforward", (d) => { audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + (d.seekOffset || 10)); });
  set("seekto", (d) => {
    if (d.seekTime == null || !audio.duration) return;
    if (d.fastSeek && audio.fastSeek) audio.fastSeek(d.seekTime); else audio.currentTime = d.seekTime;
  });
}
// 잠금화면 진행바용 위치 상태(간헐 갱신). duration이 유효할 때만.
function updatePositionState() {
  const ms = navigator.mediaSession;
  if (!ms || !ms.setPositionState) return;
  const d = audio.duration;
  if (!d || !isFinite(d)) return;
  try { ms.setPositionState({ duration: d, playbackRate: audio.playbackRate || 1, position: Math.min(audio.currentTime, d) }); }
  catch (_) {}
}

/* ───────────────────── 플레이리스트 (PC와 양방향 동기화) ─────────────────────
   곡을 '음악 폴더 기준 상대경로(rel)'로 저장해 PC와 공유한다(폰=Drive 파일ID, PC=로컬
   경로라 공통 열쇠가 필요). 공용 파일은 음악 폴더의 _playlists.json 하나. 폰은 그 파일을
   drive.file 권한으로 만들고 읽고 쓰며, PC는 로컬 마운트로 같은 파일을 본다.
   형식: { v:1, items:[ {id,name,rel:[...],ts} | {id,deleted:true,ts} ] } (playlist_sync와 동일). */
const PL_FILE = "_playlists.json";
let plFileId = null;          // 공용 파일 id 캐시
let plParentId = null;        // 공용 파일을 둘 음악 루트 폴더 id (loadLibrary에서 설정)
let plSaveTimer = null;
let relToId = new Map();      // 상대경로 → Drive 파일 id (재생용)
let idToRel = new Map();      // Drive 파일 id → 상대경로 (구 플레이리스트 이관용)
const TOMB_TTL = 30 * 24 * 3600 * 1000;

function buildRelMap() {
  relToId = new Map(); idToRel = new Map();
  for (const t of library) { relToId.set(t.rel, t.id); idToRel.set(t.id, t.rel); }
}

// items ↔ 상태(playlists + plTombs) 변환
function plItems() {
  const items = playlists.map((p) => ({ id: p.id, name: p.name, rel: p.rel.slice(), ts: p.ts || 0 }));
  for (const [id, ts] of Object.entries(plTombs)) items.push({ id, deleted: true, ts });
  return items;
}
function plFromItems(items) {
  const pls = [], tombs = {};
  for (const it of items || []) {
    if (!it || !it.id) continue;
    if (it.deleted) tombs[it.id] = it.ts || 0;
    else pls.push({ id: it.id, name: it.name || "", rel: Array.isArray(it.rel) ? it.rel : [], ts: it.ts || 0 });
  }
  playlists = pls; plTombs = tombs;
}
// playlist_sync.merge 의 JS 판(동일 규칙): id별 최신 ts 우선 + 오래된 tombstone 제거.
function mergeItems(local, remote, now) {
  const by = {};
  for (const it of [...(local || []), ...(remote || [])]) {
    if (!it || !it.id) continue;
    if (!(it.id in by) || (it.ts || 0) > (by[it.id].ts || 0)) by[it.id] = it;
  }
  return Object.values(by).filter((it) => !(it.deleted && now - (it.ts || 0) > TOMB_TTL));
}

// 공용 파일 id 찾기(음악 루트 폴더 안에서). 없으면 null.
async function findPlaylistFile() {
  if (plFileId) return plFileId;
  if (!plParentId) return null;
  const token = await ensureToken();
  const q = encodeURIComponent(`name='${PL_FILE}' and '${plParentId}' in parents and trashed=false`);
  const url = `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&pageSize=1&spaces=drive`;
  const r = await fetch(url, { headers: { Authorization: "Bearer " + token } });
  if (!r.ok) throw new Error("Drive " + r.status);
  const data = await r.json();
  plFileId = (data.files && data.files[0]) ? data.files[0].id : null;
  return plFileId;
}
// ‼ 예전엔 모든 오류를 [] 로 삼켜서, 네트워크가 끊겨도 "이미 최신입니다"라고 답했다.
//   이제 '파일 없음'만 [] 이고 나머지 실패는 던진다 → 호출부가 noteSync 로 기록한다.
async function readSharedItems() {
  const id = await findPlaylistFile();
  if (!id) return [];
  const token = await ensureToken();
  const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`,
    { headers: { Authorization: "Bearer " + token }, cache: "no-store" });
  if (r.status === 404) { plFileId = null; return []; }
  if (!r.ok) throw new Error("Drive " + r.status);
  const doc = await r.json().catch(() => null);
  return (doc && Array.isArray(doc.items)) ? doc.items : [];
}
// 두 목록이 내용상 같은가(순서 무관) — 같으면 쓰지 않는다(쓰기는 앱 로그인이 필요해 아낀다).
function sameItems(a, b) {
  const norm = (xs) => JSON.stringify((xs || []).map((i) => i.deleted
    ? { id: i.id, d: 1, ts: i.ts || 0 } : { id: i.id, n: i.name, r: i.rel, ts: i.ts || 0 })
    .sort((x, y) => (x.id < y.id ? -1 : 1)));
  return norm(a) === norm(b);
}
// 공용 파일 저장(있으면 PATCH, 없으면 음악 폴더에 생성). 권한 없으면 한 번 동의받고 재시도.
// remote 를 주면(방금 읽은 공용 내용) 같을 때 쓰기를 건너뛰고 false 를 돌려준다.
async function writeSharedItems(items, remote) {
  if (remote && plFileId && sameItems(items, remote)) return false;
  const body = JSON.stringify({ v: 1, items });
  async function write() {
    const token = await ensureWriteToken();
    const id = await findPlaylistFile();
    if (id) {
      const r = await fetch(`https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=media`, {
        method: "PATCH", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body });
      if (!r.ok) throw new Error("Drive " + r.status);
    } else {
      if (!plParentId) throw new Error("no-parent");
      const meta = { name: PL_FILE, parents: [plParentId] };
      const boundary = "ta" + Date.now().toString(36);
      const multipart =
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
        `--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
      const r = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": `multipart/related; boundary=${boundary}` },
        body: multipart });
      if (!r.ok) throw new Error("Drive " + r.status);
      const j = await r.json().catch(() => null);
      if (j && j.id) plFileId = j.id;
    }
  }
  try { await write(); }
  catch (e) {
    if (/40[13]/.test(e.message)) {   // 아직 쓰기 권한 동의 전 → 한 번 받고 재시도
      await requestToken(true); await write();
    } else throw e;
  }
  return true;
}

// 라이브러리 로드 후 호출: 로컬+공용 병합 → 반영 → 공용 저장. 구(파일ID) 플레이리스트도 이관.
let plSynced = false;
async function syncPlaylists() {
  buildRelMap();
  // 공용 파일을 둘 음악 루트 폴더 id 확보(캐시 로드 땐 폴더 해석을 안 하므로 여기서 보강).
  if (!plParentId) {
    plParentId = LS.get("pl_parent", null);
    if (!plParentId) {
      try { plParentId = await resolveFolderPath(getFolderPaths()[0]); LS.set("pl_parent", plParentId); }
      catch (_) {}
    }
  }
  // 로컬 상태 로드(신형식 items)
  plFromItems(LS.get("pl_items", []));
  // 구형식(파일ID 기반 배열) 1회 이관 → rel
  const legacy = LS.get("playlists", null);
  if (Array.isArray(legacy) && legacy.length) {
    const now = Date.now();
    for (const old of legacy) {
      const rel = (old.ids || []).map((fid) => idToRel.get(fid)).filter(Boolean);
      if (!playlists.some((p) => p.id === old.id))
        playlists.push({ id: old.id, name: old.name || "새 목록", rel, ts: now });
    }
    LS.set("playlists", []);   // 이관 완료 표시
    LS.set("pl_items", plItems());
  }
  // 공용 파일과 병합
  try {
    const remote = await readSharedItems();
    const merged = mergeItems(plItems(), remote, Date.now());
    plFromItems(merged);
    LS.set("pl_items", plItems());
    await writeSharedItems(plItems(), remote);   // 폰이 파일을 만들거나 갱신(양쪽 수렴)
    plSynced = true;
    noteSync(true, `시작 동기화 · 목록 ${playlists.length}개`);
  } catch (e) { noteSync(false, "", navigator.onLine ? e : "오프라인 — 폰에 저장된 목록만 사용"); }
  if (activeTab === "playlists") renderPlaylists();
  refetchForMissing(false);
  prefetchPlaylistCovers();   // 각 플레이리스트 첫 곡 커버를 미리 받아 목록 탭이 즉시 채워지게
}

// 플레이리스트 목록 커버(첫 곡 앨범커버)를 시작 시 미리 캐시. 커스텀 커버가 있는
// 목록은 로컬에 이미 있으니 건너뛴다. 대역폭 보호를 위해 하나씩 순차로 받는다.
let plCoverPrefetchGen = 0;
async function prefetchPlaylistCovers() {
  const gen = ++plCoverPrefetchGen;
  for (const p of playlists) {
    if (gen !== plCoverPrefetchGen) return;   // 목록이 다시 동기화되면 중단
    if (!p.rel || !p.rel.length || plGetCustomCover(p.id)) continue;
    const first = trackByRel(p.rel[0]);
    if (first) await prefetchCover(first);
  }
}

// 새로고침 버튼: 공용 파일(_playlists.json)만 다시 읽어 PC 변경을 즉시 반영.
// 라이브러리는 다시 안 읽으므로 빠르다(rel 매핑은 이미 있음). 단, 목록에 모르는 곡이 있으면
// (PC 에서 새 곡을 받아 넣은 경우) 곡 목록도 뒤에서 다시 읽는다 — 예전엔 곡 탭의 ⟳ 를 따로 누르기
// 전까지 새 곡이 전부 "라이브러리에 없음"으로 나왔다.
let missSig = "", missAt = 0;
function refetchForMissing(force) {
  if (!navigator.onLine || !library.length) return false;
  const miss = [...new Set(playlists.flatMap((p) => p.rel || []).filter((r) => !relToId.has(r)))];
  if (!miss.length) { missSig = ""; return false; }
  const sig = miss.sort().join("|");
  // 다시 읽어도 여전히 없는 곡(지운 파일·업로드 중)이면 10분 동안은 되풀이하지 않는다. ⟳ 를 누르면 바로.
  if (sig === missSig && Date.now() - missAt < (force ? 5000 : 600000)) return false;
  missSig = sig; missAt = Date.now();
  loadLibrary(true, { silent: true });   // 끝나면 syncPlaylists 가 목록 화면을 다시 그린다
  return true;
}
let plRefreshing = false;
async function refreshPlaylists(silent) {
  silent = silent === true;   // 클릭 핸들러로 붙으면 이벤트 객체가 들어온다
  if (plRefreshing) return;
  plRefreshing = true;
  document.querySelectorAll("#btn-pl-refresh, #pl-refresh-btn").forEach((b) => b.classList.add("spinning"));
  try {
    const before = JSON.stringify(plItems());
    const remote = await readSharedItems();
    const merged = mergeItems(plItems(), remote, Date.now());
    plFromItems(merged);
    LS.set("pl_items", plItems());
    await writeSharedItems(plItems(), remote);   // 양쪽 수렴(폰 로컬 변경도 함께 반영)
    if (activeTab === "playlists") renderPlaylists();
    const same = JSON.stringify(plItems()) === before;
    noteSync(true, same ? "변경 없음" : "PC 변경 반영");
    const more = refetchForMissing(!silent);
    if (!silent) toast(more ? "새 곡을 찾는 중입니다 — 잠시 뒤 목록에 나타납니다." : same ? "이미 최신입니다." : "PC 변경 내용을 불러왔어요.");
  } catch (e) {
    noteSync(false, "", e);
    if (!silent) toast("동기화하지 못했습니다 — 설정 › PC 동기화에서 원인을 볼 수 있어요.");
  } finally {
    plRefreshing = false;
    document.querySelectorAll("#btn-pl-refresh, #pl-refresh-btn").forEach((b) => b.classList.remove("spinning"));
  }
}

function savePlaylists() {
  LS.set("pl_items", plItems());
  // 공용 저장은 약간 미뤄 묶는다. 저장 전 공용과 병합해 다른 기기 변경을 지키지 않도록.
  clearTimeout(plSaveTimer);
  plSaveTimer = setTimeout(async () => {
    try {
      const remote = await readSharedItems();
      const merged = mergeItems(plItems(), remote, Date.now());
      plFromItems(merged); LS.set("pl_items", plItems());
      await writeSharedItems(plItems(), remote);
      if (activeTab === "playlists") renderPlaylists();
      noteSync(true, "폰 변경 저장");
    } catch (e) { noteSync(false, "", e); }
  }, 800);
}

/* ───────────────────── 동기화 상태 · 설정 화면 ─────────────────────
   학습 앱(Templum Sapientiae) 설정 화면을 본떴다: 장식이 아니라 **조용한 실패를 드러내는 곳**.
   행은 [이름, 값, 톤(good|warn|off)] 으로 그리고, 동기화는 성공·실패를 모두 기록한다. */
const SYNC_KEY = "sync_state";   // {lastTry, lastOk, lastResult, lastError}
const SYNC_LOG = "sync_log";     // 최근 30건 [{ts, ok, msg}]
const AUTO_SYNC_GAP = 5 * 60 * 1000;
function noteSync(ok, what, err) {
  const s = LS.get(SYNC_KEY, {}), now = Date.now();
  s.lastTry = now;
  if (ok) { s.lastOk = now; s.lastResult = what; s.lastError = ""; }
  else s.lastError = String((err && err.message) || err || "실패");
  LS.set(SYNC_KEY, s);
  const log = LS.get(SYNC_LOG, []);
  log.unshift({ ts: now, ok, msg: ok ? what : s.lastError });
  LS.set(SYNC_LOG, log.slice(0, 30));
  if (activeTab === "settings") renderSettings();
}
// 앱을 다시 볼 때·연결이 돌아올 때 조용히 동기화(학습 앱 wireUplink 와 같은 취지). 5분 간격 이내.
function autoSync() {
  if (!plSynced || !navigator.onLine || !readToken()) return;
  if (Date.now() - (LS.get(SYNC_KEY, {}).lastOk || 0) < AUTO_SYNC_GAP) return;
  refreshPlaylists(true);
}
function when(ts) {
  if (!ts) return "없음";
  const d = Date.now() - ts;
  if (d < 60e3) return "방금";
  if (d < 3600e3) return `${Math.floor(d / 60e3)}분 전`;
  if (d < 86400e3) return `${Math.floor(d / 3600e3)}시간 전`;
  return `${Math.floor(d / 86400e3)}일 전`;
}
const setRows = (rows) => rows.map(([k, v, tone]) =>
  `<div class="set-row"><span class="k">${escapeHtml(k)}</span><span class="v ${tone || ""}">${escapeHtml(v)}</span></div>`).join("");
const setBtn = (act, label) => `<button class="btn-mini" data-act="${act}">${escapeHtml(label)}</button>`;
const setCard = (title, body) => `<section class="set-card"><h3>${escapeHtml(title)}</h3>${body}</section>`;
let crossfadeOn = LS.get("crossfade", true);

async function renderSettings() {
  const box = $("#settings-body"); if (!box) return;
  let storage = "알 수 없음";
  try {
    const e = await navigator.storage?.estimate?.();
    if (e) storage = `${(e.usage / 1048576).toFixed(0)}MB / ${(e.quota / 1073741824).toFixed(1)}GB`;
  } catch (_) {}
  const s = LS.get(SYNC_KEY, {});
  const signed = LS.get("signed_in", false);
  const email = LS.get("account_email", "");
  const left = tokenExp - Date.now();
  const enriched = library.filter((t) => t.enriched).length;
  const tombs = Object.keys(plTombs).length;
  const log = LS.get(SYNC_LOG, []).slice(0, 8);
  const okAge = s.lastOk ? Date.now() - s.lastOk : Infinity;
  const bcfg = brokerCfg();
  const keepFolders = document.activeElement?.id === "set-folders";   // 입력 중이면 덮어쓰지 않는다
  const folderText = keepFolders ? $("#set-folders").value : getFolderPaths().join("\n");
  box.innerHTML =
    setCard("연결", setRows([
      ["네트워크", navigator.onLine ? "온라인" : "오프라인", navigator.onLine ? "good" : "off"],
      ["계정", email || "확인 전", email ? "good" : ""],
      ["인증", tokenFresh() ? `유효 · ${Math.max(1, Math.round(left / 60e3))}분 남음`
        : signed ? "만료 — 화면을 누르면 갱신" : "로그인 안 됨",
        tokenFresh() ? "good" : signed ? "warn" : "off"],
    ]) + `<div class="set-actions">${setBtn("renew", "다시 연결")}${setBtn("signout", "로그아웃")}</div>`)
    + setCard("토큰 중계 (1시간 제한 해제)", setRows([
      ["상태", !bcfg ? "설정 안 됨 — 1시간마다 터치로 갱신" : brokerFresh()
        ? `연결됨 · ${Math.max(1, Math.round((brokerExp - Date.now()) / 60e3))}분 남음(자동 갱신)` : "토큰 받는 중 / 실패",
        !bcfg ? "off" : brokerFresh() ? "good" : "warn"],
      ["마지막 오류", LS.get("broker_err", "") || "없음", LS.get("broker_err", "") ? "warn" : ""],
      ["쓰기 대기", writePending ? "있음 — 화면을 누르면 저장" : "없음", writePending ? "warn" : ""],
    ]) + `<input id="set-broker-url" class="set-text" placeholder="웹 앱 URL (…/exec)" value="${escapeHtml(bcfg?.url || "")}" autocomplete="off">`
      + `<input id="set-broker-key" class="set-text" type="password" placeholder="비밀 키" value="${escapeHtml(bcfg?.key || "")}" autocomplete="off">`
      + `<p class="set-note">Apps Script 중계가 <b>읽기 전용</b> 토큰을 팝업 없이 받아 와, 화면을 꺼 두고 들어도 끊기지 않습니다. 재생목록 저장(쓰기)만 앱 로그인을 씁니다.</p>`
      + `<div class="set-actions">${setBtn("broker-save", "저장하고 시험")}${bcfg ? setBtn("broker-clear", "해제") : ""}</div>`)
    + setCard("PC 동기화 (재생목록)", setRows([
      ["마지막 성공", s.lastOk ? `${when(s.lastOk)} · ${s.lastResult || ""}` : "없음",
        okAge < 86400e3 ? "good" : s.lastOk ? "warn" : "off"],
      ["마지막 오류", s.lastError ? `${when(s.lastTry)} · ${s.lastError}` : "없음", s.lastError ? "warn" : "good"],
      ["공유 파일", plFileId ? `${PL_FILE} 있음` : plSynced ? "아직 없음(첫 저장 때 생성)" : "확인 전", plFileId ? "good" : ""],
      ["재생목록", `${playlists.length}개 · 삭제 기록 ${tombs}건`, ""],
    ]) + `<div class="set-actions">${setBtn("sync", "지금 동기화")}${setBtn("probe", "연결 점검")}</div>`
      + `<div id="set-probe">${setRows(probeRows)}</div>`
      + (log.length ? `<div class="set-log">${log.map((l) =>
        `<div class="${l.ok ? "" : "bad"}">${when(l.ts)} · ${escapeHtml(l.msg || "")}</div>`).join("")}</div>` : "")
      + `<p class="set-note">PC와는 음악 폴더의 <b>${PL_FILE}</b> 하나로 주고받습니다. 앱을 다시 열거나 인터넷이 돌아오면 자동으로 맞춥니다.</p>`)
    + setCard("음악 폴더", setRows([
      ["곡", `${library.length.toLocaleString()}곡 · 정보 읽음 ${enriched.toLocaleString()}`, library.length ? "good" : "warn"],
    ]) + `<textarea id="set-folders" class="set-text" rows="3" spellcheck="false">${escapeHtml(folderText)}</textarea>`
      + `<p class="set-note">한 줄에 하나. 재생목록 공유 파일은 <b>첫 번째 폴더</b>에 둡니다.</p>`
      + `<div class="set-actions">${setBtn("folders", "저장하고 다시 읽기")}${setBtn("rescan", "곡 목록 다시 읽기")}</div>`)
    + setCard("재생", `
      <label class="set-toggle"><span>곡 전환 크로스페이드</span>
        <input type="checkbox" data-opt="crossfade" ${crossfadeOn && crossfadeOK ? "checked" : ""} ${crossfadeOK ? "" : "disabled"}></label>
      ${crossfadeOK ? "" : `<p class="set-note">이 기기는 음량 조절을 지원하지 않아 크로스페이드를 쓸 수 없습니다.</p>`}
      <label class="set-toggle"><span>음량 평준화</span>
        <input type="checkbox" data-opt="norm" ${LS.get("norm_fx", "") ? "checked" : ""}></label>
      <div class="set-actions">${setBtn("eq", "이퀄라이저 열기")}</div>`)
    + setCard("저장공간", setRows([
      ["사용량", storage, ""],
      ["커버 캐시", `${LS.get(COVER_KEYS, []).length}개`, ""],
    ]) + `<div class="set-actions">${setBtn("clear-covers", "커버 캐시 비우기")}</div>`)
    + setCard("재생 진단", (() => {
      const lat = LS.get("play_lat", []);
      const med = lat.length ? lat.slice().sort((a, b) => a - b)[Math.floor(lat.length / 2)] : 0;
      const d = LS.get("play_diag", []).slice(0, 10);
      return setRows([
        [`누른 뒤 첫 소리(최근 ${lat.length}곡 중앙값)`, lat.length ? `${(med / 1000).toFixed(1)}초 · 최장 ${(Math.max(...lat) / 1000).toFixed(1)}초` : "기록 없음",
          !lat.length ? "" : med < 2500 ? "good" : "warn"],
      ]) + (d.length ? `<div class="set-log">${d.map((x) =>
          `<div class="bad">${when(x.ts)} · ${escapeHtml(x.kind)} — ${escapeHtml(x.detail)}${x.track ? " · " + escapeHtml(x.track) : ""}</div>`).join("")}</div>`
        : `<p class="set-note">자동으로 고친 재생 문제가 없습니다.</p>`)
        + `<p class="set-note">소리가 안 나거나 늦을 때 앱이 스스로 고친 내용이 여기 남습니다. 같은 증상이 계속되면 이 기록으로 원인을 확인합니다.</p>`
        + `<div class="set-actions">${setBtn("diag-clear", "기록 지우기")}</div>`;
    })())
    + setCard("앱 정보", setRows([
      ["버전", APP_VERSION, "good"],
      ["Client ID", CLIENT_ID ? CLIENT_ID.slice(0, 14) + "…" : "없음", CLIENT_ID ? "" : "warn"],
    ]) + `<div class="set-actions">${setBtn("update", "업데이트 확인")}${setBtn("client", "Client ID 변경")}</div>`);
  if (keepFolders) $("#set-folders")?.focus();
}

// 단계별 연결 점검 — 어디서 막히는지 한 줄씩(학습 앱 probe 와 같은 방식).
let probeRows = [];   // 마지막 점검 결과 — 화면을 다시 그려도 남게 모듈에 둔다
async function probeSync() {
  const out = $("#set-probe"); if (!out) return;
  const rows = probeRows = [];
  const show = () => { const o = $("#set-probe"); if (o) o.innerHTML = setRows(rows); };
  const step = async (name, fn) => {
    try { const v = await fn(); rows.push([name, v || "OK", "good"]); show(); return true; }
    catch (e) { rows.push([name, String(e.message || e), "warn"]); show(); return false; }
  };
  if (!await step("① 인터넷", async () => { if (!navigator.onLine) throw new Error("오프라인"); })) return;
  if (!await step("② 로그인", async () => { if (!tokenFresh()) await requestToken(false); return LS.get("account_email", "") || "OK"; })) return;
  if (!await step("③ 음악 폴더", async () => {
    const path = getFolderPaths()[0];
    const id = await resolveFolderPath(path);
    if (!id) throw new Error("첫 번째 폴더를 찾지 못함: " + path);
    plParentId = id; LS.set("pl_parent", id); return path;
  })) return;
  if (!await step("④ 공유 파일 읽기", async () => {
    const items = await readSharedItems();
    return plFileId ? `${items.filter((i) => !i.deleted).length}개 목록` : "아직 없음(쓰기 때 생성)";
  })) return;
  await step("⑤ 쓰기", async () => {
    plFromItems(mergeItems(plItems(), await readSharedItems(), Date.now()));
    LS.set("pl_items", plItems());
    await writeSharedItems(plItems());
    return "OK";
  });
  if (rows.every((r) => r[2] === "good")) noteSync(true, "연결 점검 통과");
  show();
}

async function onSettingsAction(act) {
  if (act === "renew") {
    if (tokenFresh()) toast("이미 연결돼 있습니다.");
    else { try { await requestToken(false); toast("다시 연결했습니다."); } catch (e) { toast("연결 실패: " + e.message); } }
  } else if (act === "signout") {
    if (confirm("로그아웃할까요? 폰에 저장된 목록은 그대로 남습니다.")) signOut();
    return;
  } else if (act === "broker-save") {
    const url = ($("#set-broker-url").value || "").trim(), key = ($("#set-broker-key").value || "").trim();
    if (!/^https:\/\/script\.google\.com\/macros\/s\/.+\/exec$/.test(url)) return toast("웹 앱 URL 형식이 아닙니다(…/exec 로 끝나야 함).");
    if (!key) return toast("비밀 키를 입력하세요.");
    LS.set("broker", { url, key }); brokerTok = ""; brokerExp = 0;
    toast("중계를 시험하는 중…(5초쯤)");
    try { await refreshBroker(); toast("토큰 중계 연결됨 — 이제 1시간 제한 없이 재생됩니다."); }
    catch (e) { toast("중계 실패: " + e.message); }
  } else if (act === "broker-clear") {
    if (!confirm("토큰 중계를 해제할까요? 다시 1시간마다 터치로 갱신합니다.")) return;
    LS.set("broker", null); LS.set("broker_tok", null); brokerTok = ""; brokerExp = 0;
    clearTimeout(brokerTimer); sendTokenToSW();
    try { (await caches.open("ta-auth")).delete("broker"); } catch (_) {}
    toast("해제했습니다.");
  } else if (act === "sync") {
    await refreshPlaylists(false);
  } else if (act === "probe") {
    await probeSync(); return;
  } else if (act === "folders") {
    const fp = ($("#set-folders").value || "").split("\n").map((x) => x.trim()).filter(Boolean);
    if (!fp.length) return toast("폴더를 한 줄 이상 적어 주세요.");
    setFolderPaths(fp);
    plParentId = null; plFileId = null; LS.set("pl_parent", null);   // 첫 폴더가 바뀌면 공유 파일 위치도 바뀐다
    coverMap = null; coverFolderId = null; indexFileId = null;        // 공유 커버(_covers)도 새 폴더 기준으로
    $("#set-folders").blur();
    toast("폴더를 저장했습니다. 곡 목록을 다시 읽습니다.");
    loadLibrary(true);
  } else if (act === "rescan") {
    loadLibrary(true); toast("곡 목록을 다시 읽습니다.");
  } else if (act === "eq") {
    openEqSheet(); return;
  } else if (act === "clear-covers") {
    try { await caches.delete(COVER_CACHE); } catch (_) {}
    LS.set(COVER_KEYS, []); toast("커버 캐시를 비웠습니다.");
  } else if (act === "diag-clear") {
    LS.set("play_diag", []); LS.set("play_lat", []);
  } else if (act === "update") {
    try { const reg = await navigator.serviceWorker?.getRegistration(); await reg?.update(); } catch (_) {}
    toast("확인했습니다 — 새 버전이 있으면 자동으로 다시 열립니다.");
  } else if (act === "client") {
    const v = prompt("Google OAuth Client ID", CLIENT_ID);
    if (v && v.trim() && v.trim() !== CLIENT_ID) { LS.set("client_id", v.trim()); location.reload(); }
    return;
  }
  renderSettings();
}
function bindSettings() {
  const box = $("#settings-body"); if (!box) return;
  box.addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]"); if (b) onSettingsAction(b.dataset.act);
  });
  box.addEventListener("change", (e) => {
    const o = e.target.dataset?.opt;
    if (o === "crossfade") { crossfadeOn = e.target.checked; LS.set("crossfade", crossfadeOn); }
    if (o === "norm") applyNormalize(e.target.checked);
  });
}
/* ── 커버(커스텀=로컬 저장, 없으면 첫 곡 앨범커버) ── */
function plCustomCovers() { return LS.get("pl_covers", {}); }
function plGetCustomCover(id) { return plCustomCovers()[id] || null; }
function plSetCustomCover(id, dataUrl) {
  const m = plCustomCovers();
  if (dataUrl) m[id] = dataUrl; else delete m[id];
  LS.set("pl_covers", m);
}
function trackByRel(rel) { const id = relToId.get(rel); return id ? library.find((t) => t.id === id) : null; }
// 썸네일 img에 url을 걸되, 로드 성공 시에만 보이게(깨진 아이콘 방지 → 뒤의 ♪가 보임).
function setThumb(img, url) {
  if (!img) return;
  img.onload = img.onerror = null;
  if (url) {
    img.classList.remove("has-art");
    img.onload = () => img.classList.add("has-art");
    img.onerror = () => { img.removeAttribute("src"); img.classList.remove("has-art"); };
    img.src = url;
  } else { img.removeAttribute("src"); img.classList.remove("has-art"); }
}
// 플레이리스트 커버 URL을 콜백으로 전달: 커스텀 > 첫 곡 앨범커버 > null(=♪).
function plCoverUrl(pl, cb) {
  const custom = plGetCustomCover(pl.id);
  if (custom) return cb(custom);
  const first = pl.rel.length ? trackByRel(pl.rel[0]) : null;
  if (!first) return cb(null);
  getSharedCover(first).then((url) => {
    if (url) return cb(url);
    prefetchCover(first).then(() => getSharedCover(first).then((u) => cb(u || null)));   // 없으면 받아 캐시 후 갱신
  });
}

let plRenderPending = false;
function renderPlaylists() {
  // 끌어서 순서를 바꾸는 중에 동기화가 목록을 다시 그리면, 놓을 때 엉뚱한 순서로 들어갔다 — 놓은 뒤로 미룬다
  if (pldDrag) { plRenderPending = true; return; }
  const box = $("#pl-list");
  const head = $(".pl-head");
  if (selectedPlaylistId) { if (head) head.hidden = true; box.classList.add("detail"); return renderPlaylistDetail(box); }
  if (head) head.hidden = false;
  box.classList.remove("detail");
  if (!playlists.length) { box.innerHTML = `<div class="pl-empty">플레이리스트가 없습니다.<br>+새로 만들어 곡을 담아보세요.</div>`; return; }
  box.innerHTML = playlists.map((p) => `
    <div class="pl-item" data-plopen="${p.id}">
      <div class="pl-thumb"><img class="pl-cover" data-plc="${p.id}" alt=""></div>
      <div class="pl-item-body">
        <div class="pl-item-name">${escapeHtml(p.name)}</div>
        <div class="pl-item-sub">${p.rel.length}곡</div>
      </div>
      <button class="pl-play-btn" data-plplay="${p.id}">▶</button>
    </div>`).join("");
  for (const p of playlists) {
    const img = box.querySelector(`.pl-cover[data-plc="${p.id}"]`);
    if (img) plCoverUrl(p, (url) => setThumb(img, url));
  }
}
function renderPlaylistDetail(box) {
  const pl = playlists.find((p) => p.id === selectedPlaylistId);
  if (!pl) { selectedPlaylistId = null; return renderPlaylists(); }
  const rows = pl.rel.map((rel, i) => {
    const t = trackByRel(rel);
    if (t && !t.enriched) queueEnrich(t);   // 태그 미확인 곡은 우선 읽어 실제 제목/아티스트로 갱신
    const title = t ? t.title : (rel.split("/").pop() || rel);
    const artist = t ? (t.artist || "알 수 없는 아티스트") : "라이브러리에 없음";
    return `<div class="pld-track${t ? "" : " missing"}" data-pos="${i}"${t ? ` data-id="${t.id}"` : ""}>
        <span class="pld-grip" data-grip="${i}" title="끌어서 순서 변경">⠿</span>
        <div class="track-body">
          <div class="track-title">${escapeHtml(title)}</div>
          <div class="track-artist">${escapeHtml(artist)}</div>
        </div>
        <button class="pld-remove" data-rm="${i}" title="목록에서 빼기">×</button>
      </div>`;
  }).join("") || `<div class="pl-empty">담긴 곡이 없습니다.<br>‘＋ 곡’으로 담아보세요.</div>`;
  box.innerHTML = `
    <div class="pld-head">
      <button class="pld-back" id="pl-back">‹</button>
      <div class="pld-name">${escapeHtml(pl.name)} <span class="pld-cnt">${pl.rel.length}곡</span></div>
      <button class="pld-icon" id="pl-refresh-btn" title="PC 변경 내용 불러오기">⟳</button>
      <button class="pld-icon" id="pl-cover-btn" title="커버 사진 설정">🖼</button>
      <button class="pld-icon" id="pl-del-btn" title="플레이리스트 삭제">🗑</button>
      <button class="pld-add" id="pl-add-btn">＋ 곡</button>
    </div>
    <div class="pld-list">${rows}</div>`;
}
// 새 곡을 특정 플레이리스트에 담는다(curIndex 안 건드림).
function addRelToPlaylist(pl, rel) {
  if (!rel) return false;
  if (pl.rel.includes(rel)) return false;
  pl.rel.push(rel); pl.ts = Date.now();
  savePlaylists();
  return true;
}
function removeFromPlaylistAt(pl, pos) {
  if (pos < 0 || pos >= pl.rel.length) return;
  pl.rel.splice(pos, 1); pl.ts = Date.now();
  savePlaylists(); renderPlaylists();
}

/* ── 곡 순서 바꾸기(손잡이 ⠿ 를 끌어서) ─────────────────────────────
   포인터 이벤트로 터치·마우스 모두 지원. 끄는 행은 손가락을 따라 이동하고,
   지나치는 행들은 자리를 비켜준다. 놓으면 새 순서를 rel에 반영·저장. */
let pldDrag = null;
function pldGripDown(e) {
  const grip = e.target.closest(".pld-grip");
  if (!grip) return;
  const row = grip.closest(".pld-track");
  const list = row && row.parentElement;
  if (!row || !list) return;
  e.preventDefault();
  const rows = Array.from(list.querySelectorAll(".pld-track"));
  const from = rows.indexOf(row);
  pldDrag = { row, rows, startY: e.clientY, height: row.getBoundingClientRect().height, from, cur: from };
  row.classList.add("dragging");
  row.setPointerCapture && row.setPointerCapture(e.pointerId);
  document.addEventListener("pointermove", pldGripMove);
  document.addEventListener("pointerup", pldGripUp);
  document.addEventListener("pointercancel", pldGripUp);
}
function pldGripMove(e) {
  const d = pldDrag; if (!d) return;
  const dy = e.clientY - d.startY;
  d.row.style.transform = `translateY(${dy}px)`;
  let target = d.from + Math.round(dy / d.height);
  target = Math.max(0, Math.min(d.rows.length - 1, target));
  if (target !== d.cur) {
    d.cur = target;
    d.rows.forEach((r, i) => {
      if (r === d.row) return;
      let shift = 0;
      if (d.from < target && i > d.from && i <= target) shift = -d.height;
      else if (d.from > target && i >= target && i < d.from) shift = d.height;
      r.style.transform = shift ? `translateY(${shift}px)` : "";
    });
  }
}
function pldGripUp() {
  const d = pldDrag; if (!d) return;
  pldDrag = null;
  if (plRenderPending) { plRenderPending = false; setTimeout(renderPlaylists, 0); }
  document.removeEventListener("pointermove", pldGripMove);
  document.removeEventListener("pointerup", pldGripUp);
  document.removeEventListener("pointercancel", pldGripUp);
  const pl = playlists.find((p) => p.id === selectedPlaylistId);
  if (pl && d.from !== d.cur) {
    const [moved] = pl.rel.splice(d.from, 1);
    pl.rel.splice(d.cur, 0, moved);
    pl.ts = Date.now();
    savePlaylists();
  }
  renderPlaylists();   // 트랜스폼 초기화 겸 새 순서로 다시 그림
}
// 현재 재생 곡을 플레이리스트에 담기(기존 진입점 유지 — 재생화면 ＋ 버튼용).
function addCurrentToPlaylist() {
  if (curIndex < 0) return toast("재생 중인 곡이 없습니다.");
  addTrackToPlaylist(library[curIndex]);
}
// 임의의 트랙을 담기: 번호 입력 대신 플레이리스트 목록을 바텀시트로 띄워 터치로 고른다.
let chooseTrack = null;
function addTrackToPlaylist(track) {
  if (!track) return;
  chooseTrack = track;
  renderChooserList();
  const s = $("#pl-choose");
  s.hidden = false;
  requestAnimationFrame(() => s.classList.add("open"));
  try { history.pushState({ taChoose: 1 }, ""); } catch (_) {}
}
function renderChooserList() {
  const box = $("#pl-choose-list");
  if (!playlists.length) {
    box.innerHTML = `<div class="sheet-empty">플레이리스트가 없습니다.<br>아래에서 새로 만들어 담아보세요.</div>`;
    return;
  }
  box.innerHTML = playlists.map((p) => {
    const has = chooseTrack && p.rel.includes(chooseTrack.rel);
    return `<button class="sheet-row${has ? " has" : ""}" data-plchoose="${p.id}">
        <span class="sheet-row-name">${escapeHtml(p.name)}</span>
        <span class="sheet-row-cnt">${p.rel.length}곡${has ? " · 담김 ✓" : ""}</span>
      </button>`;
  }).join("");
}
function closePlaylistChooser() {
  const s = $("#pl-choose");
  s.classList.remove("open");
  setTimeout(() => { s.hidden = true; }, 200);
  chooseTrack = null;
}
function chooseAddToPlaylist(plId) {
  const pl = playlists.find((p) => p.id === plId);
  if (!pl || !chooseTrack) return;
  const added = addRelToPlaylist(pl, chooseTrack.rel);
  renderPlaylists();
  toast(added ? `'${pl.name}'에 담았어요.` : `이미 '${pl.name}'에 있어요.`);
  if (history.state && history.state.taChoose) history.back(); else closePlaylistChooser();
}
function chooseNewPlaylist() {
  const name = prompt("새 플레이리스트 이름");
  if (name == null) return;
  const pl = { id: Date.now().toString(36), name: name.trim() || "새 목록", rel: [], ts: Date.now() };
  playlists.push(pl);
  chooseAddToPlaylist(pl.id);
}

/* ── 사용자 재생큐(다음에 재생 / 큐에 추가) — 세션 한정, 동기화 안 함 ── */
function queueAddTrack(track, front) {
  if (!track || !track.id) return;
  const i = upNext.indexOf(track.id);
  if (i >= 0) upNext.splice(i, 1);            // 중복 제거
  if (front) upNext.unshift(track.id); else upNext.push(track.id);
  saveUpNext(); schedulePreloadNext();
  reflectUpNext();
  toast(front ? "다음에 재생합니다." : "큐에 추가했어요.");
}
function removeUpNextAt(pos) {
  if (pos < 0 || pos >= upNext.length) return;
  upNext.splice(pos, 1); saveUpNext();
  reflectUpNext(); renderUpNext();
}
function clearUpNext() { upNext = []; saveUpNext(); reflectUpNext(); renderUpNext(); }
// 플레이어의 '다음 곡 N' 칩 표시 갱신.
function reflectUpNext() {
  const chip = $("#upnext-chip");
  if (!chip) return;
  chip.hidden = upNext.length === 0;
  const c = $("#upnext-count");
  if (c) c.textContent = upNext.length;
}
// 재생큐 목록 바텀시트
function renderUpNext() {
  const box = $("#upnext-list");
  if (!box) return;
  if (!upNext.length) { box.innerHTML = `<div class="sheet-empty">재생큐가 비어 있습니다.<br>곡의 ＋에서 '다음에 재생 / 큐에 추가'.</div>`; return; }
  box.innerHTML = upNext.map((id, pos) => {
    const t = library.find((x) => x.id === id);
    const title = t ? t.title : id;
    const artist = t ? (t.artist || "알 수 없는 아티스트") : "";
    return `<div class="sheet-row" data-uppos="${pos}">
        <div class="sheet-row-name" style="flex:1;min-width:0">${escapeHtml(title)}<br>
          <span class="sheet-row-cnt" style="font-weight:400">${escapeHtml(artist)}</span></div>
        <button class="upnext-rm" data-uprm="${pos}" title="제거">×</button>
      </div>`;
  }).join("");
}
function openUpNext() {
  renderUpNext();
  const s = $("#upnext-sheet"); s.hidden = false;
  requestAnimationFrame(() => s.classList.add("open"));
  try { history.pushState({ taUpNext: 1 }, ""); } catch (_) {}
}
function closeUpNext() {
  const s = $("#upnext-sheet"); s.classList.remove("open");
  setTimeout(() => { s.hidden = true; }, 200);
}

/* ── 재생 큐(플레이리스트를 순서대로) ── */
function playlistIndices(pl) {
  const out = [];
  for (const rel of pl.rel) {
    const id = relToId.get(rel);
    const idx = id ? library.findIndex((t) => t.id === id) : -1;
    if (idx >= 0) out.push(idx);
  }
  return out;
}
function playPlaylistFrom(pl, startRelPos) {
  const ids = pl.rel.map((rel) => relToId.get(rel)).filter((id) => id && idIndex.has(id));
  if (!ids.length) return toast("재생할 수 있는 곡이 없습니다(라이브러리 새로고침 필요).");
  // 누른 줄(rel 위치)부터 — 그 곡이 라이브러리에 없으면 다음 줄의 곡부터
  let startId = null;
  if (startRelPos != null) {
    for (let i = startRelPos; i < pl.rel.length && !startId; i++) {
      const id = relToId.get(pl.rel[i]); if (id && idIndex.has(id)) startId = id;
    }
  }
  const first = setQueue(ids, startId);
  if (first) playId(first);
}
function playPlaylist(id) {
  const pl = playlists.find((p) => p.id === id);
  if (!pl || !pl.rel.length) return toast("빈 목록입니다.");
  playPlaylistFrom(pl, 0);
}
function deleteSelectedPlaylist() {
  const pl = playlists.find((p) => p.id === selectedPlaylistId);
  if (!pl) return;
  if (!confirm(`'${pl.name}' 플레이리스트를 삭제할까요?`)) return;
  playlists = playlists.filter((p) => p.id !== pl.id);
  plTombs[pl.id] = Date.now();          // 삭제 기록(PC에도 전파)
  plSetCustomCover(pl.id, null);
  selectedPlaylistId = null;
  savePlaylists(); renderPlaylists();
  toast("삭제했습니다.");
}
// 이미지를 정사각형으로 center-crop 후 size px로 줄여 data URL(JPEG)로 만든다.
function fileToCoverDataUrl(file, size, cb) {
  const r = new FileReader();
  r.onload = () => {
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement("canvas"); c.width = size; c.height = size;
        const ctx = c.getContext("2d");
        const s = Math.min(img.width, img.height);
        ctx.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size);
        cb(c.toDataURL("image/jpeg", 0.85));
      } catch (_) { cb(null); }
    };
    img.onerror = () => cb(null);
    img.src = r.result;
  };
  r.onerror = () => cb(null);
  r.readAsDataURL(file);
}

/* ── '곡 추가' 피커(전체화면 오버레이) ── */
function openAddPicker() {
  if (!selectedPlaylistId) return;
  pickerPlId = selectedPlaylistId;
  const pl = playlists.find((p) => p.id === pickerPlId);
  $("#plp-name").textContent = pl ? pl.name : "";
  $("#plp-search").value = "";
  $("#pl-picker").hidden = false;
  renderPickerList("");
  try { history.pushState({ taPicker: 1 }, ""); } catch (_) {}
  $("#plp-search").focus();
}
function closeAddPicker() {
  const p = $("#pl-picker");
  if (p.hidden) return;
  p.hidden = true; pickerPlId = null;
  renderPlaylists();   // 담은 결과 반영
}
function renderPickerList(q) {
  const box = $("#plp-list");
  const pl = playlists.find((p) => p.id === pickerPlId);
  const has = new Set(pl ? pl.rel : []);
  q = normSearch(q || "");
  let list = library;
  if (q) list = library.filter((t) => normSearch((t.title || "") + (t.artist || "")).includes(q));
  const CAP = 200;
  const shown = list.slice(0, CAP);
  box.innerHTML = shown.map((t) => {
    const inp = has.has(t.rel);
    return `<div class="track" data-pick="${t.id}">
        <div class="track-body">
          <div class="track-title">${escapeHtml(t.title)}</div>
          <div class="track-artist">${escapeHtml(t.artist || "알 수 없는 아티스트")}</div>
        </div>
        <button class="track-add${inp ? " added" : ""}" data-pickadd="${t.id}">${inp ? "✓" : "＋"}</button>
      </div>`;
  }).join("") + (list.length > CAP ? `<div class="pl-empty">…외 ${list.length - CAP}곡. 검색으로 좁혀주세요.</div>` : "")
    || `<div class="pl-empty">검색 결과가 없습니다.</div>`;
}

/* ───────────────────── 화면 전환 ───────────────────── */
function openPlayer() {
  const p = $("#player");
  if (!p.hidden) return;
  // 히스토리 상태를 하나 쌓아, 안드로이드 '이전' 버튼이 앱을 나가는 대신
  // 이 상태를 되돌리며(popstate) 재생화면만 닫게 한다 → 앱 유지 → 재생 지속.
  try { history.pushState({ taPlayer: 1 }, ""); } catch (_) {}
  p.hidden = false;
  // 전체화면 재생 화면이 뜨는 동안 하단 미니바·설치 버튼은 숨긴다(화면 전체 차지).
  $("#mini").hidden = true;
  hideInstallFab();
  requestAnimationFrame(() => p.classList.add("up"));
}
function closePlayerUI() {
  const p = $("#player");
  if (p.hidden) return;
  p.classList.remove("up");
  setTimeout(() => {
    p.hidden = true;
    if (curIndex >= 0) $("#mini").hidden = false;   // 닫히면 미니바 복귀(재생 중일 때)
  }, 340);
}
function closePlayer() {
  // ▾ 닫기 버튼: 히스토리를 되돌려 popstate 경로로 닫음(상태 일관 유지).
  if (history.state && history.state.taPlayer) history.back();
  else closePlayerUI();
}
// 메인 화면에서 '이전'을 눌러도 바로 앱이 꺼지지 않도록 히스토리에 트랩을 하나 쌓는다.
function pushGuard() { try { history.pushState({ taGuard: 1 }, ""); } catch (_) {} }
function activePPanel() { return $(".ptab.active")?.dataset.ptab; }
function switchTab(tab) {
  activeTab = tab;
  $$(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  $$(".tabview").forEach((v) => (v.hidden = v.dataset.view !== tab));
  if (tab === "playlists") renderPlaylists();
  if (tab === "stats") renderStats();
  if (tab === "settings") renderSettings();
}

/* ───────────────────── 태그 캐시 / 읽기 ───────────────────── */
// 캐시 버전 — toTrack 추정 방향을 고쳐서, 옛 캐시(제목·아티스트가 뒤바뀐)를 자동 폐기한다.
const LIB_CACHE_VER = 2;
// 검색용 임시 필드(_sk·_sn)는 저장하지 않는다 — 캐시가 두 배로 커진다
function saveLibCache() {
  try { return LS.set("lib_cache", { v: LIB_CACHE_VER, tracks: library.map(({ _sk, _sn, ...t }) => t) }); } catch (_) {}
}
function readLibCache() {
  const c = LS.get("lib_cache", null);
  return (c && c.v === LIB_CACHE_VER && Array.isArray(c.tracks)) ? c.tracks : null;
}
let saveTimer = null;
// 묶어서 저장하되 최대 5초는 넘기지 않는다 — 예전엔 태그를 읽을 때마다 타이머를 다시 걸어
// 대기열이 다 끝날 때까지 한 번도 저장되지 않았고, 도중에 앱이 꺼지면 읽은 것이 전부 날아갔다.
let saveFirstAt = 0;
function persistLibrary() {
  clearTimeout(saveTimer);
  const now = Date.now();
  if (!saveFirstAt) saveFirstAt = now;
  const wait = Math.max(0, Math.min(600, saveFirstAt + 5000 - now));
  saveTimer = setTimeout(() => { saveFirstAt = 0; saveLibCache(); if (activeTab === "stats") renderStats(); }, wait);
}

// 화면에 보이는 곡의 실제 태그를 읽어 목록/그리드를 채운다. 파일명 추정은 태그가
// 없거나 아직 안 읽었을 때만 남는 폴백이다. 커버는 제외하고 앞부분(~96KB)만 받아
// 가볍게, 동시 3개까지만. 결과는 영구 캐시.
const enrichPending = new Set();   // 대기/진행 중인 곡 id
let enrichActive = 0;
const enrichQueue = [];
const ENRICH_CONC = 6;        // 동시 태그 읽기 수(브라우저 호스트당 동시 연결 한도 안쪽)
const ENRICH_CONC_PLAYING = 2;   // 재생 중엔 스트림과 대역폭을 다투지 않게 줄인다
let enrichPauseUntil = 0, enrichPauseTimer = null;
const enrichFails = new Map();   // 곡 id → 실패 횟수(세 번이면 이번 실행에선 포기)

// priority=true(화면에 보이는 줄): 대기열 맨 앞으로 — 예전엔 전 곡 대기열 뒤에 밀려,
// 스크롤한 곳이 한참 동안 파일명으로만 보였다.
function queueEnrich(t, priority) {
  if (!t || t.enriched) return;
  if (enrichPending.has(t.id)) {
    if (priority) { const i = enrichQueue.indexOf(t); if (i > 0) { enrichQueue.splice(i, 1); enrichQueue.unshift(t); } }
    return;
  }
  enrichPending.add(t.id);
  if (priority) enrichQueue.unshift(t); else enrichQueue.push(t);
  pumpEnrich();
}
function pumpEnrich() {
  const wait = enrichPauseUntil - Date.now();
  if (wait > 0) { clearTimeout(enrichPauseTimer); enrichPauseTimer = setTimeout(pumpEnrich, wait); return; }
  const conc = audio && !audio.paused ? ENRICH_CONC_PLAYING : ENRICH_CONC;
  while (enrichActive < conc && enrichQueue.length) {
    const t = enrichQueue.shift();
    enrichActive++;
    enrichOne(t).then((ok) => {
      enrichActive--; enrichPending.delete(t.id);
      if (!ok) {
        const n = (enrichFails.get(t.id) || 0) + 1; enrichFails.set(t.id, n);
        if (n < 3) queueEnrich(t);   // 뒤로 다시 — 일시 오류면 나중에 된다
      }
      pumpEnrich();
    });
  }
}
// 태그를 실제로 읽었을 때만 '읽음'으로 저장한다.
// ‼ 예전엔 요청이 실패(403·429 요청 제한, 5xx, 오프라인)해도 enriched=true 로 영구 저장해,
//   그 곡들은 앨범·연도·장르가 빈 채로 다시는 읽히지 않았다.
async function enrichOne(t) {
  try {
    let buf = await fetchTagBytes(t.id, 32767);   // 32KB — 텍스트 프레임은 대개 태그 앞쪽(커버 앞)
    if (!buf) {
      if (lastTagStatus === 403 || lastTagStatus === 429 || lastTagStatus >= 500) enrichPauseUntil = Date.now() + 60000;
      return false;
    }
    let m = parseID3(buf);
    // 태그가 32KB 보다 크고(앞쪽에 큰 커버) 제목을 못 찾았으면 태그 크기만큼 다시(최대 1MB)
    if (!m.title && !m.artist && m.tagSize > buf.byteLength) {
      const more = await fetchTagBytes(t.id, Math.min(m.tagSize, 1048576) - 1);
      if (more) m = parseID3(more);
    }
    applyTags(t, m);
  } catch (_) { return false; }   // 실패 시 enriched 표시 안 함 → 다음에 다시 시도
  t.enriched = true;
  persistLibrary();
  updateRowInPlace(t);
  return true;
}
function applyTags(t, m) {
  if (m.title) t.title = m.title;
  if (m.artist) t.artist = m.artist;
  t.album = m.album || ""; t.year = m.year || ""; t.genre = m.genre || "";
  t.track = m.track || 0; t.albumArtist = m.albumArtist || "";
  t.guessed = !(m.title || m.artist);   // 태그가 있으면 추정 해제
}
// 로드 후 백그라운드로 '전 곡'의 태그를 미리 읽어 캐시에 채운다. 그러면 다음부턴
// 목록·재생 정보가 추정값 없이 처음부터 실제 태그로 뜬다(곡당 32KB, 한 번만·영구 캐시).
// 큐(동시 6개)로 처리하므로 재생/커버 프리페치와 함께 돌아도 무리가 없다.
function enrichAllBg() {
  // 플레이리스트(자주 듣는 곡)를 선제적으로 먼저 읽어, 목록·플레이리스트 상세에
  // 실제 태그가 빨리 뜨게 한다. 나머지 곡은 그 뒤로 이어서 채운다.
  const items = (playlists && playlists.length) ? playlists : (LS.get("pl_items", []) || []);
  const plRels = new Set();
  for (const p of items) for (const r of (p.rel || [])) plRels.add(r);
  const inPl = [], rest = [];
  for (const t of library) {
    if (t.enriched) continue;
    (plRels.has(t.rel) ? inPl : rest).push(t);
  }
  for (const t of inPl) queueEnrich(t);
  for (const t of rest) queueEnrich(t);
}
// 이미 화면에 있는 행이면 값만 제자리 갱신(다시 그리지 않아 스크롤·깜빡임 없음).
function updateRowInPlace(t) {
  // 라이브러리 목록 + (열려 있으면) 플레이리스트 상세 — 같은 곡의 모든 행을 갱신.
  const rows = document.querySelectorAll(
    `#track-list .track[data-id="${t.id}"], #pl-list .pld-track[data-id="${t.id}"]`);
  rows.forEach((row) => {
    const ti = row.querySelector(".track-title");
    const ar = row.querySelector(".track-artist");
    if (ti) ti.textContent = t.title || "";
    if (ar) ar.textContent = t.artist || "알 수 없는 아티스트";
  });
}
// 앨범/연도/장르는 파일 태그에만 있어, 재생하지 않은 곡은 비어 있다. 원할 때
// 곡마다 태그 앞부분(커버 제외, ~96KB)만 받아 채운다. 결과는 영구 캐시.
async function enrichAll() {
  if (enriching) { enrichStop = true; return; }
  const todo = library.filter((t) => !t.enriched);
  if (!todo.length) return toast("이미 모든 곡 정보를 읽었습니다.");
  const est = Math.max(1, Math.round(todo.length * 96 / 1024));
  if (!confirm(`${todo.length}곡의 앨범·연도·장르를 읽습니다.\n대략 ${est}MB를 한 번만 받아 저장합니다(커버 제외).\n계속할까요?`)) return;
  enriching = true; enrichStop = false;
  updateEnrichBtn();
  const status = $("#lib-status");
  const queue = todo.slice();
  let done = 0;
  async function worker() {
    while (queue.length && !enrichStop) {
      const t = queue.shift();
      let ok = false;
      try {
        const buf = await fetchTagBytes(t.id, 98303);   // 96KB — 텍스트 프레임엔 충분
        if (buf) { applyTags(t, parseID3(buf)); ok = true; }
      } catch (_) {}
      if (ok) t.enriched = true;   // 실패한 곡은 '읽음'으로 남기지 않는다(다음에 다시)
      done++;
      if (done % 10 === 0) { status.textContent = `곡 정보 읽는 중… ${done}/${todo.length} (탭하면 중단)`; persistLibrary(); }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  enriching = false; persistLibrary();
  status.textContent = `${library.length}곡` + (enrichStop ? " · 중단됨(나머지는 다시 읽기 가능)" : "");
  updateEnrichBtn();
  applySearch();
}
// 앨범 보기/태그 정렬을 볼 때, 아직 안 읽은 곡이 있으면 '곡 정보 읽기' 버튼을 띄운다.
function updateEnrichBtn() {
  const btn = $("#btn-enrich");
  if (!btn) return;
  const tagView = viewMode === "album" || sortMode === "album" || sortMode === "year" || sortMode === "genre";
  const pending = library.some((t) => !t.enriched);
  btn.textContent = enriching ? "읽는 중… (중단)" : "곡 정보 읽기";
  btn.hidden = !(tagView && pending);
}

/* ───────────────────── 라이브러리 로딩 ───────────────────── */
const LIB_REVALIDATE_MS = 12 * 3600 * 1000;   // 캐시가 이보다 오래되면 백그라운드로 다시 훑는다
// 새로 훑은 목록으로 바꾼다. 같은 id·같은 크기의 곡은 읽어 둔 태그를 그대로 잇는다
// (예전엔 ⟳ 한 번에 태그를 전부 버리고 2,200곡을 다시 읽었다 — 약 70MB).
// 재생 중인 곡·대기열은 id 로 들고 있으므로 번호가 바뀌어도 그대로 이어진다.
function replaceLibrary(fresh) {
  const old = new Map(library.map((t) => [t.id, t]));
  for (const t of fresh) {
    const o = old.get(t.id);
    if (o && o.enriched && o.size === t.size) {
      for (const k of ["title", "artist", "album", "year", "genre", "track", "albumArtist", "guessed"]) if (k in o) t[k] = o[k];
      t.enriched = true;
    }
  }
  const gone = library.length - fresh.filter((t) => old.has(t.id)).length;
  const added = fresh.filter((t) => !old.has(t.id)).length;
  library = fresh;
  rebuildIdIndex();
  return { gone, added };
}
async function loadLibrary(forceRefresh, opts = {}) {
  const status = $("#lib-status");
  const cached = readLibCache();
  if (cached && !forceRefresh) {
    library = cached; rebuildIdIndex(); applySearch();
    status.textContent = `${library.length}곡 (캐시) · ⟳ 로 새로고침`;
    restoreResume();   // 마지막에 듣던 곡을 미니바에 복원(이어듣기)
    syncPlaylists();   // 라이브러리 준비됨 → 플레이리스트 동기화(rel 매핑 필요)
    enrichAllBg();     // 캐시에 아직 태그 없는 곡이 있으면 백그라운드로 마저 채운다
    setTimeout(probeCoverStore, 800);   // 커버 로딩 방식 진단(한 번)
    // 캐시가 오래됐으면 조용히 다시 훑는다 — Drive 에서 지우거나 추가한 곡을 ⟳ 없이 반영
    if (Date.now() - (LS.get("lib_cache_at", 0) || 0) > LIB_REVALIDATE_MS)
      setTimeout(() => { if (navigator.onLine) loadLibrary(true, { silent: true }); }, 5000);
    return;
  }
  const paths = getFolderPaths();
  const hadList = library.length > 0;
  if (!opts.silent) status.textContent = "음악 폴더 찾는 중…";
  if (!hadList) $("#track-list").innerHTML = `<div class="spinner"></div>`;   // 목록이 있으면 그대로 둔 채 다시 훑는다
  try {
    const rootIds = [], missing = [];
    for (const p of paths) {
      const id = await resolveFolderPath(p);
      if (id) rootIds.push(id); else missing.push(p);
    }
    if (!rootIds.length) {
      if (opts.silent) return;
      status.textContent = "";
      if (!hadList) $("#track-list").innerHTML = `<li class="entries-empty">음악 폴더를 찾지 못했습니다:<br>${
        paths.map(escapeHtml).join("<br>")}<br><br>설정 › 음악 폴더에서 경로를 확인/수정하세요.<br>(My Drive 기준, 예: Junho's Data/취미/음악)</li>`;
      else toast("음악 폴더를 찾지 못했습니다 — 설정 › 음악 폴더를 확인하세요.");
      return;
    }
    const fresh = await listFolderAudio(rootIds, (n) => { if (!opts.silent) status.textContent = `불러오는 중… ${n}곡`; });
    const diff = replaceLibrary(fresh);
    if (saveLibCache()) LS.set("lib_cache_at", Date.now());   // 저장이 안 됐으면 다음 실행에서 다시 읽게
    applySearch();
    status.textContent = `${library.length}곡` + (missing.length ? ` · ⚠️ 못 찾은 폴더: ${missing.join(", ")}` : "");
    if (opts.silent && (diff.added || diff.gone)) toast(`곡 목록 갱신 — 추가 ${diff.added} · 삭제 ${diff.gone}`);
    plParentId = rootIds[0];           // 공용 플레이리스트 파일을 둘 음악 루트 폴더
    LS.set("pl_parent", plParentId);   // 캐시 로드 시 재사용
    restoreResume();                   // 마지막에 듣던 곡을 미니바에 복원(이어듣기)
    syncPlaylists();                   // 플레이리스트 PC와 동기화
    enrichAllBg();                     // 전 곡 태그를 백그라운드로 미리 읽어 캐시(처음부터 실제 태그)
    setTimeout(probeCoverStore, 800);   // 커버 로딩 방식 진단(한 번)
  } catch (e) {
    // 실패해도 보던 목록은 지우지 않는다(예전엔 오프라인에서 ⟳ 하면 목록이 사라졌다)
    if (opts.silent) return;
    if (hadList) { status.textContent = `${library.length}곡 · 새로고침 실패: ${e.message}`; render(); }
    else { status.textContent = ""; $("#track-list").innerHTML = `<li class="entries-empty">목록 로딩 실패: ${escapeHtml(e.message)}</li>`; }
  }
}
// (음악 폴더 편집은 설정 탭의 '음악 폴더' 카드로 옮겼다 — onSettingsAction("folders"))

/* ───────────────────── 인증 흐름 ───────────────────── */
async function signIn() {
  const id = $("#client-id").value.trim();
  if (!id) return showAuthError("클라이언트 ID를 입력하세요.");
  CLIENT_ID = id; LS.set("client_id", id);
  const fp = $("#folder-paths").value.split("\n").map((s) => s.trim()).filter(Boolean);
  if (fp.length) setFolderPaths(fp);
  try {
    if (!tokenClient) await initToken();
    await requestToken(true);
    enterApp();
  } catch (e) { showAuthError("로그인 실패: " + e.message); }
}
function showAuthError(msg) { const el = $("#auth-error"); el.textContent = msg; el.hidden = false; }
function enterApp() {
  $("#screen-auth").hidden = true;
  $("#screen-main").hidden = false;
  if (!appEntered) { appEntered = true; pushGuard(); }  // '이전' 버튼 트랩 시작
  acquireWakeLock();    // 앱을 쓰는 동안 화면이 꺼지지 않게
  loadLibrary(false);   // 로드가 끝나면 내부에서 syncPlaylists()가 플레이리스트를 PC와 동기화
}

// 화면 꺼짐 방지(Wake Lock). 화면이 잠기거나 탭이 숨으면 락이 자동 해제되므로,
// 다시 보일 때 재획득한다. 미지원 기기(구형 iOS 등)에서는 조용히 무시.
let wakeLock = null;
async function acquireWakeLock() {
  try {
    if (wakeLock) return;   // 이미 보유 중이면 중복 요청 안 함
    if ("wakeLock" in navigator && document.visibilityState === "visible") {
      wakeLock = await navigator.wakeLock.request("screen");
      // 시스템이 락을 놓으면(예: 잠깐 화면 꺼짐) 다시 잡을 수 있게 상태만 비운다.
      wakeLock.addEventListener("release", () => { wakeLock = null; });
    }
  } catch (_) { wakeLock = null; }
}
function signOut() {
  accessToken = ""; tokenExp = 0; LS.set("signed_in", false); LS.set("token", null);
  if (window.google?.accounts?.oauth2 && accessToken) google.accounts.oauth2.revoke(accessToken);
  audio.pause();
  location.reload();
}

/* ───────────────────── 이벤트 바인딩 ───────────────────── */
// 아이콘만 있는 버튼에 화면 낭독기용 이름(TalkBack)
const ARIA = { "btn-refresh": "곡 목록 새로고침", "mini-play": "재생/일시정지", "mini-next": "다음 곡",
  "player-close": "재생 화면 닫기", "player-add": "플레이리스트에 담기", "btn-shuffle": "셔플",
  "btn-prev": "이전 곡", "btn-play": "재생/일시정지", "btn-next": "다음 곡", "btn-repeat": "반복",
  "plp-close": "곡 추가 닫기", "btn-pl-refresh": "PC 변경 내용 불러오기" };
function bind() {
  for (const [id, label] of Object.entries(ARIA)) $("#" + id)?.setAttribute("aria-label", label);
  $$(".ver").forEach((el) => (el.textContent = APP_VERSION));
  $("#client-id").value = CLIENT_ID;
  $("#folder-paths").value = getFolderPaths().join("\n");
  $("#btn-signin").addEventListener("click", signIn);
  $("#install-fab").addEventListener("click", async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      try { await deferredPrompt.userChoice; } catch (_) {}
      deferredPrompt = null; hideInstallFab();
      return;
    }
    // 네이티브 프롬프트가 없는 경우(iOS 등) → 수동 안내
    if (isIOS()) alert("Safari 하단의 공유 버튼(□↑)을 누른 뒤 '홈 화면에 추가'를 선택하세요.");
    else alert("브라우저 메뉴(⋮)에서 '앱 설치' 또는 '홈 화면에 추가'를 누르세요.");
  });
  $("#btn-refresh").addEventListener("click", () => loadLibrary(true));
  bindSettings();   // 폴더·로그아웃은 설정 탭으로 옮겼다
  // 글자를 칠 때마다 전 곡을 다시 거르지 않게 잠깐 묶는다
  let searchT = null;
  $("#search").addEventListener("input", () => { clearTimeout(searchT); searchT = setTimeout(applySearch, 120); });

  // 정렬 / 보기 전환 / 곡 정보 읽기
  const sortSel = $("#sort-mode");
  sortSel.value = sortMode;
  sortSel.addEventListener("change", () => {
    sortMode = sortSel.value; LS.set("sort_mode", sortMode); applySearch();
    // 옛 캐시에는 추가한 때가 없다 — 한 번 조용히 다시 훑어 채운다(읽어 둔 태그는 그대로 이어짐)
    if (sortMode === "added" && library.length && !library.some((t) => t.added) && navigator.onLine)
      loadLibrary(true);
  });
  $$(".vt-btn").forEach((b) => b.addEventListener("click", () => {
    viewMode = b.dataset.viewMode;
    selectedAlbum = null;   // 보기 전환 시 앨범 상세는 닫음
    $$(".vt-btn").forEach((x) => x.classList.toggle("active", x === b));
    applySearch();
  }));
  $("#btn-enrich").addEventListener("click", enrichAll);

  // 목록 가상화: 스크롤하면 보이는 구간만 다시 그린다.
  $("#track-list").addEventListener("scroll", () => renderWindow(false), { passive: true });
  window.addEventListener("resize", () => renderWindow(true));

  // 트랙 목록 / 앨범 카드: 재생 / 담기
  $("#track-list").addEventListener("click", (e) => {
    const add = e.target.closest("[data-add]");
    if (add) { e.stopPropagation(); const t = library.find((x) => x.id === add.dataset.add); if (t) addTrackToPlaylist(t); return; }
    // 앨범 상세 뷰의 버튼/곡
    if (e.target.closest("#ad-back")) { selectedAlbum = null; renderAlbums(); return; }
    if (e.target.closest("#ad-playall")) { albumPlay(false); return; }
    if (e.target.closest("#ad-shuffle")) { albumPlay(true); return; }
    const adRow = e.target.closest(".ad-tracks .track");
    if (adRow) { albumPlayFrom(adRow.dataset.id); return; }
    // 앨범 카드 → 상세(곡 목록) 열기
    const card = e.target.closest(".album-card");
    if (card) { selectedAlbum = card.dataset.album; renderAlbums(); return; }
    const li = e.target.closest(".track"); if (!li) return;
    // 지금 보이는 목록(검색·정렬 그대로)을 대기열로 — 다음 곡이 화면의 다음 줄이 된다
    const first = queueFromView(li.dataset.id);
    if (first) playId(first);
    openPlayer();
  });

  // 하단 탭
  $$(".tab").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));

  // 플레이리스트
  $("#btn-pl-new").addEventListener("click", () => {
    const name = (prompt("새 플레이리스트 이름") || "").trim(); if (!name) return;   // 공백만 넣으면 이름 없는 목록이 생겼다
    playlists.push({ id: Date.now().toString(36), name, rel: [], ts: Date.now() });
    savePlaylists(); renderPlaylists();
  });
  $("#btn-pl-refresh").addEventListener("click", refreshPlaylists);
  $("#pl-list").addEventListener("pointerdown", pldGripDown);
  $("#pl-list").addEventListener("click", (e) => {
    if (e.target.closest(".pld-grip")) return;   // 손잡이 탭은 무시(순서 변경 전용)
    const play = e.target.closest("[data-plplay]");
    if (play) { e.stopPropagation(); playPlaylist(play.dataset.plplay); openPlayer(); return; }
    const open = e.target.closest("[data-plopen]");
    if (open) { selectedPlaylistId = open.dataset.plopen; renderPlaylists(); return; }
    if (e.target.closest("#pl-back")) { selectedPlaylistId = null; renderPlaylists(); return; }
    if (e.target.closest("#pl-refresh-btn")) { refreshPlaylists(); return; }
    if (e.target.closest("#pl-add-btn")) { openAddPicker(); return; }
    if (e.target.closest("#pl-cover-btn")) { pendingCoverPl = selectedPlaylistId; $("#pl-cover-file").click(); return; }
    if (e.target.closest("#pl-del-btn")) { deleteSelectedPlaylist(); return; }
    const rm = e.target.closest(".pld-remove");
    if (rm) { e.stopPropagation(); const pl = playlists.find((p) => p.id === selectedPlaylistId); if (pl) removeFromPlaylistAt(pl, parseInt(rm.dataset.rm)); return; }
    const row = e.target.closest(".pld-track");
    if (row) { const pl = playlists.find((p) => p.id === selectedPlaylistId); if (pl) { playPlaylistFrom(pl, parseInt(row.dataset.pos)); openPlayer(); } return; }
  });
  // '곡 추가' 피커
  $("#plp-close").addEventListener("click", () => { if (history.state && history.state.taPicker) history.back(); else closeAddPicker(); });

  // 곡 담기/큐 바텀시트
  $("#pl-choose-list").addEventListener("click", (e) => {
    const b = e.target.closest("[data-plchoose]");
    if (b) chooseAddToPlaylist(b.dataset.plchoose);
  });
  $("#pl-choose-new").addEventListener("click", chooseNewPlaylist);
  const closeChoose = () => { if (history.state && history.state.taChoose) history.back(); else closePlaylistChooser(); };
  $("#choose-playnext").addEventListener("click", () => { queueAddTrack(chooseTrack, true); closeChoose(); });
  $("#choose-queue").addEventListener("click", () => { queueAddTrack(chooseTrack, false); closeChoose(); });
  $("#pl-choose-close").addEventListener("click", closeChoose);
  $("#pl-choose .sheet-backdrop").addEventListener("click", closeChoose);

  // 재생큐(up-next) 시트
  const closeUp = () => { if (history.state && history.state.taUpNext) history.back(); else closeUpNext(); };
  $("#upnext-chip").addEventListener("click", openUpNext);
  $("#upnext-close").addEventListener("click", closeUp);
  $("#upnext-sheet .sheet-backdrop").addEventListener("click", closeUp);
  $("#upnext-clear").addEventListener("click", () => { clearUpNext(); });
  $("#upnext-list").addEventListener("click", (e) => {
    const rm = e.target.closest("[data-uprm]");
    if (rm) removeUpNextAt(parseInt(rm.dataset.uprm));
  });
  let pickerSearchT = null;
  $("#plp-search").addEventListener("input", (e) => {
    clearTimeout(pickerSearchT);
    const v = e.target.value;
    pickerSearchT = setTimeout(() => renderPickerList(v), 150);
  });
  $("#plp-list").addEventListener("click", (e) => {
    const b = e.target.closest("[data-pickadd]");
    if (!b) return;
    const pl = playlists.find((p) => p.id === pickerPlId);
    const t = library.find((x) => x.id === b.dataset.pickadd);
    if (!pl || !t) return;
    if (addRelToPlaylist(pl, t.rel)) { b.textContent = "✓"; b.classList.add("added"); toast("담았어요."); }
    else toast("이미 담겨 있어요.");
  });

  // 커버 사진 선택 → 정사각 400px로 축소해 로컬 저장(동기화 안 함, 용량 최소화).
  const coverFile = $("#pl-cover-file");
  if (coverFile) coverFile.addEventListener("change", () => {
    const f = coverFile.files && coverFile.files[0]; coverFile.value = "";
    if (!f || !pendingCoverPl) return;
    const pid = pendingCoverPl; pendingCoverPl = null;
    fileToCoverDataUrl(f, 400, (url) => {
      if (!url) return toast("이미지를 불러오지 못했습니다.");
      plSetCustomCover(pid, url);
      if (activeTab === "playlists") renderPlaylists();
      toast("커버를 설정했습니다.");
    });
  });

  // 미니 플레이어
  $("#mini").addEventListener("click", (e) => { if (!e.target.closest(".mini-btn")) openPlayer(); });
  $("#mini-play").addEventListener("click", (e) => { e.stopPropagation(); togglePlay(); });
  $("#mini-next").addEventListener("click", (e) => { e.stopPropagation(); nextTrack(false); });

  // 미디어 알림을 탭하면 앱이 포그라운드로 온다 → 재생 중이면 전체 재생화면을 편다.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (appEntered) acquireWakeLock();   // 화면 꺼짐 방지 락은 숨김 시 해제되므로 재획득
    if (curIndex >= 0 && !audio.paused && $("#player").hidden) openPlayer();
  });

  // 안드로이드 '이전' 버튼: 앱을 닫지 않는다(음악 유지 우선).
  //  · 전체 재생화면 열림 → 그것만 닫고 라이브러리로
  //  · 어느 경우든 히스토리 트랩을 다시 세워 '이전'으로 앱이 종료되지 않게 함
  //  → 완전히 끄려면 홈(백그라운드 재생 유지) 또는 '최근 앱'에서 밀기.
  window.addEventListener("popstate", () => {
    if (!$("#eq-sheet").hidden) { closeEqSheet(); pushGuard(); return; }   // EQ 시트 먼저 닫기
    if (!$("#sleep-sheet").hidden) { closeSleepSheet(); pushGuard(); return; }   // 슬립 시트 먼저 닫기
    if (!$("#upnext-sheet").hidden) { closeUpNext(); pushGuard(); return; }   // 재생큐 시트 먼저 닫기
    if (!$("#pl-choose").hidden) { closePlaylistChooser(); pushGuard(); return; }   // 담기 시트 먼저 닫기
    if (!$("#pl-picker").hidden) { closeAddPicker(); pushGuard(); return; }   // 피커 먼저 닫기
    if (!$("#player").hidden) { closePlayerUI(); pushGuard(); return; }
    if (selectedAlbum && activeTab === "library" && viewMode === "album") { selectedAlbum = null; renderAlbums(); pushGuard(); return; }   // 앨범 상세 닫기
    if (selectedPlaylistId && activeTab === "playlists") { selectedPlaylistId = null; renderPlaylists(); pushGuard(); return; }
    if (!LS.get("back_hint", false)) {   // 메인에서 첫 '이전' 때 한 번만 안내
      toast("홈 버튼으로 나가면 음악이 계속 재생됩니다");
      LS.set("back_hint", true);
    }
    pushGuard();
  });

  // 전체 재생 화면
  $("#player-close").addEventListener("click", closePlayer);
  $("#player-add").addEventListener("click", addCurrentToPlaylist);
  $$(".ptab").forEach((b) => b.addEventListener("click", () => {
    $$(".ptab").forEach((x) => x.classList.remove("active")); b.classList.add("active");
    $$(".ppanel").forEach((p) => (p.hidden = p.dataset.ppanel !== b.dataset.ptab));
    if (b.dataset.ptab === "lyrics") { curLyricLine = -1; syncLyrics(); }
  }));
  $("#btn-play").addEventListener("click", togglePlay);
  $("#btn-next").addEventListener("click", () => nextTrack(false));
  $("#btn-prev").addEventListener("click", prevTrack);
  $("#btn-shuffle").addEventListener("click", (e) => {
    shuffle = !shuffle; LS.set("shuffle", shuffle);
    e.currentTarget.classList.toggle("dim", !shuffle);
    reorderQueue(); schedulePreloadNext();   // 지금 곡은 그대로, 다음 곡부터 섞거나 원래 순서로
  });
  $("#btn-repeat").addEventListener("click", (e) => {
    repeat = repeat === "off" ? "all" : repeat === "all" ? "one" : "off";
    LS.set("repeat", repeat);
    e.currentTarget.textContent = repeat === "one" ? "🔂" : "🔁";
    e.currentTarget.classList.toggle("dim", repeat === "off");
  });
  // 저장된 셔플/반복 상태 복원(세션 간 유지).
  shuffle = !!LS.get("shuffle", false);
  repeat = LS.get("repeat", "off"); if (!["off", "all", "one"].includes(repeat)) repeat = "off";
  $("#btn-shuffle").classList.toggle("dim", !shuffle);
  $("#btn-repeat").textContent = repeat === "one" ? "🔂" : "🔁";
  $("#btn-repeat").classList.toggle("dim", repeat === "off");

  // 공간감/울림 효과 — 클릭은 사용자 제스처라 AudioContext resume이 허용된다.
  // 효과 버튼(공간감/평준화/EQ/슬립)은 두 줄(#fxrow, .fxrow2)에 걸쳐 있으므로
  // 공통 부모(.controls)에서 위임 처리한다. .fx-btn이 아니면 무시.
  const ctlBox = $(".controls");
  if (ctlBox) ctlBox.addEventListener("click", (e) => {
    const b = e.target.closest(".fx-btn"); if (!b) return;
    if (b.id === "fx-eq") { openEqSheet(); return; }
    if (b.id === "fx-sleep") { openSleepSheet(); return; }
    if (b.id === "fx-norm") { applyNormalize(!b.classList.contains("active"), true); return; }
    if (b.dataset.fx) applySpace(b.dataset.fx, true);
  });
  reflectSpaceUI(LS.get("space_fx", "off"));   // 저장된 설정 표시(그래프는 첫 재생/토글 때 생성)
  reflectNormUI(!!LS.get("norm_fx", ""));
  loadEqState(); reflectEqBtn(); reflectSleep();   // 저장된 EQ 상태 표시(그래프는 첫 재생/토글 때)

  // 이퀄라이저 바텀시트
  const closeEq = () => { if (history.state && history.state.taEq) history.back(); else closeEqSheet(); };
  $("#eq-close").addEventListener("click", closeEq);
  $("#eq-sheet .sheet-backdrop").addEventListener("click", closeEq);
  $("#eq-body").addEventListener("click", (e) => {
    if (e.target.closest("#eq-toggle")) { setEqEnabled(!eqEnabled); return; }
    const p = e.target.closest("[data-eqpreset]"); if (p) { applyEqPreset(p.dataset.eqpreset); return; }
  });
  $("#eq-body").addEventListener("input", (e) => {
    const band = e.target.closest("[data-eqband]");
    if (band) { const i = +band.dataset.eqband; setEqBand(i, band.value); const v = $(`[data-eqval="${i}"]`); if (v) v.textContent = (band.value > 0 ? "+" : "") + band.value; return; }
    if (e.target.id === "eq-preamp") { setEqPreamp(e.target.value); const pv = $("#eq-preamp-val"); if (pv) pv.textContent = (e.target.value > 0 ? "+" : "") + e.target.value + "dB"; }
  });

  // 슬립 타이머 바텀시트
  const closeSleep = () => { if (history.state && history.state.taSleep) history.back(); else closeSleepSheet(); };
  $("#sleep-close").addEventListener("click", closeSleep);
  $("#sleep-sheet .sheet-backdrop").addEventListener("click", closeSleep);
  $("#sleep-opts").addEventListener("click", (e) => {
    const b = e.target.closest("[data-sleep]"); if (!b) return;
    const v = b.dataset.sleep;
    setSleep(v === "off" ? 0 : v === "track" ? "track" : parseInt(v));
  });

  // 가사 줄 탭 → 그 구간으로 이동(PC의 '가사 클릭 시크'와 동일).
  $("#lyrics").addEventListener("click", (e) => {
    const line = e.target.closest(".ly-line"); if (!line || !Array.isArray(lyrics)) return;
    const ln = lyrics[+line.dataset.i]; if (!ln) return;
    try { audio.currentTime = Math.max(0, ln.t / 1000); } catch (_) {}
    if (audio.paused && audio.src) audio.play().catch(() => {});
  });

  // 시크바
  const seek = $("#seek");
  seek.addEventListener("input", () => { seeking = true; $("#cur-time").textContent = fmtTime((seek.value / 1000) * (audio.duration || 0)); });
  seek.addEventListener("change", () => { if (audio.duration) audio.currentTime = (seek.value / 1000) * audio.duration; seeking = false; });

  // 오디오 이벤트 — 크로스페이드용으로 요소가 2개라, 둘 다에 붙이고
  // '활성' 요소(audio)의 이벤트만 UI에 반영한다. 페이드 중 물러나는 요소가
  // 내는 pause/timeupdate는 무시된다.
  bindAudioEvents(audio);
  bindAudioEvents(spare);
}

/* ── 스트림 오류 복구 ──
   예전엔 <audio> 에 오류 처리가 없어, 지하철처럼 연결이 끊기거나 Drive 가 잠깐 막히면 ‘…’ 에서
   영영 멈췄다. 이제: 같은 위치에서 두 번까지 다시 받고(토큰도 새로) → 오프라인이면 연결이 돌아올
   때 이어서 → 그래도 안 되면 다음 곡으로. 연속 3곡 실패면 멈추고 알린다(무한 건너뛰기 방지). */
let errRetry = { id: null, n: 0, okAt: 0 }, errSkips = 0, onlineResume = null;
async function onStreamError() {
  const id = curId; if (!id) return;
  if (audio.error) playDiag("스트림 오류", `코드 ${audio.error.code}${audio.error.message ? " · " + audio.error.message.slice(0, 60) : ""}`);
  const pos = audio.currentTime || 0;
  // 새 곡이거나, 다시 받은 뒤 20초 넘게 잘 나왔으면 재시도 횟수를 새로 센다(긴 곡의 끊김 여러 번)
  if (errRetry.id !== id || (errRetry.okAt && Date.now() - errRetry.okAt > 20000)) errRetry = { id, n: 0, okAt: 0 };
  if (!navigator.onLine) {
    setPlayIcons(false);
    toast("인터넷이 끊겼습니다 — 연결되면 이어서 재생합니다.");
    if (onlineResume) window.removeEventListener("online", onlineResume);
    onlineResume = () => { onlineResume = null; if (curId === id) { errRetry.n = 0; reloadStream(id, pos); } };
    window.addEventListener("online", onlineResume, { once: true });
    return;
  }
  if (errRetry.n < 2) {
    errRetry.n++;
    setPlayIcons("wait");
    try { if (brokerCfg()) { brokerTok = ""; brokerExp = 0; } await ensureToken(); sendTokenToSW(); } catch (_) {}
    await new Promise((r) => setTimeout(r, 700 * errRetry.n));
    if (curId === id) reloadStream(id, pos);
    return;
  }
  errSkips++;
  if (errSkips > 3) { errSkips = 0; setPlayIcons(false); toast("여러 곡을 연달아 재생하지 못했습니다 — 연결을 확인하세요."); return; }
  toast("이 곡을 재생하지 못했습니다 — 다음 곡으로 넘어갑니다.");
  advancing = false;
  nextTrack(true);
}
function reloadStream(id, pos) {
  pendingSeek = pos > 1 ? pos : null;          // loadedmetadata 에서 그 위치로
  try { audio.src = driveUrl(id); } catch (_) {}
  safePlay(audio);
}

function bindAudioEvents(el) {
  el.addEventListener("play", function () {
    if (this !== audio) return;
    setPlayIcons(true);
    resumeAudioGraph();  // 전화·알림으로 멈춘 효과 그래프를 되살림(안 그러면 재생 표시인데 무음)
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
    updatePositionState();
    acquireWakeLock();   // 재생 시작(사용자 제스처)마다 화면 꺼짐 방지 락 재확보
    restoreReverb();     // 일시정지 때 껐던 울림을 되살림
  });
  el.addEventListener("pause", function () {
    if (this !== audio) return;
    if (endedWithNext(this)) return;   // 곡이 끝나 다음 곡으로 가는 중 — '멈춤'으로 알리지 않는다
    if (recoverPause(this)) return;
    stopFade();
    setPlayIcons(false);
    if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
    killReverbTail();    // 멈추면 울림 꼬리가 계속 울리지 않게 즉시 끊음
    saveResume(true);    // 멈춘 위치를 이어듣기용으로 저장
  });
  // advancing 이면 이미 다음 곡으로 넘어가는 중(크로스페이드) — 또 넘기면 한 곡을 건너뛴다
  el.addEventListener("ended", function () { if (this === audio && !advancing) { nextTrack(true); diagHidden("곡 끝"); } });
  // 버퍼링 중(…)과 실제 소리가 나는 순간(❚❚)을 구분해 보여 준다 — 지하철에서 '멈춘 건지 받는 중인지'
  el.addEventListener("waiting", function () { if (this === audio && !this.paused) setPlayIcons("wait"); });
  el.addEventListener("playing", function () {
    if (this !== audio) return;
    setPlayIcons(true); errSkips = 0; errRetry.okAt = Date.now();
    wdStuckSince = 0; wdLastPos = this.currentTime;
    if (this.src === driveUrl(curId)) clearTimeout(holdTimer);   // 소리가 났다 — 시간 제한만 풀고 계속 지킨다
    if (playStartAt) {   // 누른 순간 → 첫 소리
      const ms = Math.round(performance.now() - playStartAt); playStartAt = 0;
      const lat = LS.get("play_lat", []); lat.unshift(ms); LS.set("play_lat", lat.slice(0, 20));
      if (ms > 3000) playDiag("늦은 시작", `${(ms / 1000).toFixed(1)}초 만에 소리`);
    }
  });
  el.addEventListener("error", function () { if (this === audio && this.getAttribute("src")) onStreamError(); });
  // 잠금화면 진행바는 위치가 튈 때 바로 맞춘다(예전엔 최대 2초 늦게 따라왔다)
  for (const ev of ["seeked", "durationchange", "ratechange"])
    el.addEventListener(ev, function () { if (this === audio) updatePositionState(); });
  el.addEventListener("loadedmetadata", function () {
    if (this !== audio) return;
    // 이어듣기 복원: 첫 재생 시 저장해 둔 위치로 한 번 시크한다.
    if (pendingSeek != null) { try { if (pendingSeek > 0 && pendingSeek < (audio.duration || 0) - 1) audio.currentTime = pendingSeek; } catch (_) {} pendingSeek = null; }
    updatePositionState();
  });
  el.addEventListener("timeupdate", function () {
    if (this !== audio) return;
    const seek = $("#seek");
    const d = audio.duration || 0, c = audio.currentTime || 0;
    if (!seeking && d) { seek.value = Math.round((c / d) * 1000); $("#cur-time").textContent = fmtTime(c); }
    $("#dur-time").textContent = fmtTime(d);
    $("#mini-prog").firstElementChild.style.width = d ? (c / d * 100) + "%" : "0";
    if (++posTick % 8 === 0) { updatePositionState(); saveResume(false); }   // 약 2초마다 진행바·이어듣기 갱신
    // 곡 끝 CROSSFADE_MS 전에 다음 곡으로 미리 넘어가 겹치게 한다(AIMP식).
    // 볼륨 조절이 되는 기기에서만(iOS는 즉시 전환). repeat one은 제외.
    // '이 곡 끝나면 정지'면 미리 넘기지 않는다 — 넘기면 마지막 0.8초를 자르고 멈췄다
    if (crossfadeOK && crossfadeOn && !advancing && !sleepAfterTrack && repeat !== "one" && d && c > 1
        && (d - c) <= CROSSFADE_MS / 1000) {
      advancing = true;
      nextTrack(true); diagHidden("곡 끝 교차");
    }
    syncLyrics();
  });
}

/* ───────────────────── 시작 ───────────────────── */
// 설정 링크(#broker=<base64url JSON {url,key}>) — 폰에서 한 번 누르면 토큰 중계가 설정된다.
// 주소·키는 이 기기(localStorage)에만 저장하고 주소창에서 즉시 지운다 — 코드·저장소에는 없다
// (공개 저장소라 키를 코드에 넣으면 누구나 Drive 를 읽을 수 있게 된다).
function takeBrokerLink() {
  const m = location.hash.match(/^#broker=([A-Za-z0-9_-]+)$/);
  if (!m) return "";
  history.replaceState(null, "", location.pathname + location.search);
  try {
    const cfg = JSON.parse(atob(m[1].replace(/-/g, "+").replace(/_/g, "/")));
    if (!/^https:\/\/script\.google\.com\/macros\/s\/.+\/exec$/.test(cfg.url || "") || !cfg.key) throw new Error("bad");
    LS.set("broker", { url: cfg.url, key: cfg.key });
    LS.set("broker_tok", null); brokerTok = ""; brokerExp = 0;
    return "ok";
  } catch (_) { return "bad"; }
}

async function main() {
  // 커버·셸 캐시를 브라우저가 공간 부족 때 임의로 지우지 않도록 요청(설치형 PWA 는 대개 허용)
  try { navigator.storage?.persist?.(); } catch (_) {}
  const linked = takeBrokerLink();
  bind();
  if (linked === "ok") toast("토큰 중계를 설정했습니다 — 1시간 제한 없이 재생됩니다.");
  if (linked === "bad") toast("설정 링크가 올바르지 않습니다.");
  // iOS Safari는 beforeinstallprompt가 없다. 설치 전(브라우저 실행)이면 버튼을 띄워
  // 수동 안내로라도 설치를 돕는다. 이미 설치돼 실행 중이면 숨긴다.
  if (!isStandalone() && isIOS()) showInstallFab();
  if ("serviceWorker" in navigator) {
    // updateViaCache:"none" — sw.js를 HTTP 캐시 없이 항상 새로 받아 갱신을 확인한다.
    // (GitHub Pages의 max-age=600 때문에 안 그러면 최대 10분간 옛 SW가 유지됨)
    navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" })
      .then((reg) => { try { reg.update(); } catch (_) {} }).catch(() => {});
    // 새 서비스워커가 제어를 넘겨받으면(=코드 갱신) 자동으로 한 번만 새로고침.
    // ‼ 예전엔 무조건 새로고침해서, 앱을 열고 ▶ 를 누른 직후 새 버전이 깔리면 음악이 끊겼다.
    //   · 처음 설치(이전 SW 없음)면 새로고침할 이유가 없다.
    //   · 재생 중이면 미뤘다가, 앱이 화면에서 내려가 있고 멈춰 있을 때 조용히 새로고침한다.
    let swReloaded = false;
    const hadController = !!navigator.serviceWorker.controller;
    const reloadIfIdle = () => {
      if (swReloaded || !audio.paused || holding()) return false;   // 곡을 붙이는 중에도 새로고침 금지
      swReloaded = true; saveResume(true); location.reload(); return true;
    };
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController || swReloaded) return;
      if (audio.paused && !audio.src && !holding()) { reloadIfIdle(); return; }   // 아직 아무것도 안 듣는 중
      toast("새 버전이 준비됐습니다 — 음악을 멈추고 앱을 나가면 적용됩니다.");
      document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") reloadIfIdle(); });
      audio.addEventListener("pause", () => { if (document.visibilityState === "hidden") reloadIfIdle(); });
    });
  }
  // 터치 순간 재발급(capture — 다른 처리보다 먼저). 만료됐거나 10분 안에 만료되면.
  document.addEventListener("pointerdown", renewOnGesture, true);
  document.addEventListener("keydown", renewOnGesture, true);
  // 앱을 다시 볼 때 이미 만료됐으면 띠로 알린다(갱신은 다음 터치에서).
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    // 중계가 있으면 곧 만료될 읽기 토큰을 미리 받는다(백그라운드에선 타이머가 늦게 돌 수 있다)
    if (brokerCfg() && brokerExp - Date.now() < RENEW_AHEAD_MS) refreshBroker().then(autoSync).catch(() => {});
    else if (LS.get("signed_in", false) && !readToken()) showReconnect();
    else autoSync();
  });
  window.addEventListener("online", autoSync);
  // 앱을 닫으면(최근 앱에서 밀어 없앰·탭 닫기) 재생도 멈춘다. 브라우저가 페이지를 바로 없애지
  // 않고 미디어를 붙잡고 있으면 앱이 꺼진 뒤에도 곡이 계속 나왔다. 화면만 내려간 경우
  // (백그라운드 재생)는 pagehide 가 오지 않으므로 영향이 없다.
  window.addEventListener("pagehide", (e) => {
    if (e.persisted) return;   // 뒤로가기 캐시(복귀 가능)는 그대로
    try { saveResume(true); } catch (_) {}
    try { stopPlayback(); } catch (_) {}
    try { spare.removeAttribute("src"); audio.removeAttribute("src"); audio.load(); } catch (_) {}
  });
  window.addEventListener("online", () => { if (activeTab === "settings") renderSettings(); });
  window.addEventListener("offline", () => { if (activeTab === "settings") renderSettings(); });
  // 이전에 로그인한 적이 있으면 로그인 화면 없이 진입.
  if (CLIENT_ID && LS.get("signed_in", false)) {
    // 1) 저장된 토큰이 아직 유효 → 즉시 진입(네트워크·구글 세션 불필요).
    if (tokenFresh() || brokerFresh()) {
      sendTokenToSW();
      enterApp();
      if (tokenFresh()) syncBrokerFromDrive(accessToken);
      initToken().catch(() => {});   // 나중 토큰 갱신에 대비해 백그라운드 준비
      scheduleBroker();              // 중계 토큰은 만료 10분 전에 미리 갱신
      return;
    }
    // 1-b) 중계가 있으면 팝업 없이 읽기 토큰을 받아 바로 들어간다(약 5초).
    if (brokerCfg()) {
      initToken().catch(() => {});
      enterApp();
      refreshBroker().catch(() => showReconnect());
      return;
    }
    // 2) 만료됐어도 들여보낸다 — 캐시된 곡 목록은 그대로 보이고, 첫 터치에서 조용히 재발급.
    //    (예전엔 여기서 터치 없는 팝업을 열었다가 막혀 로그인 화면에 멈췄다)
    initToken().catch(() => {});
    enterApp();
    showReconnect();
  }
}
main();
