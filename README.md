# 🎙️ 우리들의 디코방 보이스

서버도, 계정도, 결제도 없이 **P2P(WebRTC)**로 바로 연결되는 무료 게이밍 **음성 + 텍스트 채팅 PWA**예요.
방 코드만 공유하면 친구가 초대 링크로 바로 들어와요.

- 🌐 **배포 주소**: https://sihwanp.github.io/Discode-voice/
- 📦 **저장소**: https://github.com/sihwanP/Discode-voice

## 바로 쓰는 법

1. 위 주소를 PC/폰 브라우저(Chrome 권장)에서 열어요.
2. **방 코드**(4–8자 영문·숫자)와 **닉네임**, 아바타 색을 정해요. 원하는 코드가 없으면 **[새 코드]** → 코드가 새로 만들어져요.
   - 원하면 **방 비밀번호**도 넣어요. 같은 비밀번호를 넣은 사람끼리만 연결돼요(방 찾기 SDP도 AES-GCM 암호화).
3. **[만들기 / 입장하기]** → 마이크 권한을 허용해요.
4. 상단 **[초대 링크]**를 눌러 복사한 뒤 친구에게 보내요. 링크는 `#room=코드&pwd=비밀번호`를 담고 있어서, 친구는 링크를 열고 닉네임만 정해 들어오면 끝!
5. 브라우저 메뉴(또는 상단 **[설치]** 버튼)로 **PWA로 설치**하면 앱처럼 열 수 있어요.

## 화면과 기능

| 기능 | 설명 |
| --- | --- |
| 🎤 **마이크** | 켜기/끄기(뮤트). 에코캔슬·노이즈서프레션·오토게인 자동 적용 |
| 🎧 **듣기 끄기 (Deafen)** | 상대 목소리를 모두 끊어요 (내 마이크는 그대로) |
| ✋ **푸시투토크 (PTT)** | 켜면 **PC: Space 꾹**, **폰: [꾹 눌러 말하기] 꾹** 누르는 동안만 마이크가 켜져요 |
| 👥 **참가자 목록** | 말하는 사람에게 초록색 링(Web Audio AnalyserNode), 연결 배지(**직결 / STUN / 릴레이 / 연결중**), **사람별 볼륨 0–200%** |
| 💬 **채팅** | 최근 100개 보관 · 데이터 채널(종단간 암호화) · 전부 `textContent`로만 그려서 XSS 없음 |
| ☀️ **화면 유지** | Screen Wake Lock — 탭이 보이는 동안 화면이 안 꺼져요 |
| 🪟 **PiP 창** | 방 상태(코드·말하는 사람·내 마이크 상태)를 작은 떠 있는 창으로 띄워요 (지원 브라우저에서) |
| 📡 **연결 테스트 & TURN 설정** | ICE 후보(`host` / `srflx` / `relay`) 검사 + 내 TURN 서버 입력(이 기기 localStorage에만 저장) |
| ⬇ **설치** | `beforeinstallprompt` 기반 PWA 설치 버튼 |

## 솔직한 안내 (꼭 읽어 주세요)

- **안드로이드 Chrome에서 게임 앱으로 전환하면 OS 규칙상 약 5초 뒤 마이크가 꺼질 수 있어요.** (수신 음성은 계속 재생됨) — 웹/PWA로는 막을 수 없는 안드로이드 정책이에요.
  - **PC**는 게임 창이 앞에 있어도 Chrome 탭이 살아 있으면 음성·마이크가 정상 작동해요(알트탭/보조모니터로 채팅 확인).
  - **폰**은 **분할화면** 또는 **[PiP 창]**을 띄워 두면 마이크가 유지될 수 있어요 — 갤럭시 폴드 8 와이드 같은 기기에서 실기기 테스트가 필요해요.
  - 폰으로 풀스크린 게임하면서 완벽하게 통화하려면 디스코드·Jitsi 같은 **네이티브 앱**이 가장 확실해요.
- **연결 경로**: 음성은 가능하면 **직결(host)** → 막히면 **STUN(srflx)** → 그래도 막히면 **TURN 릴레이** 순서로 잡혀요. 한국 5G/대칭 NAT 환경에서는 TURN이 필요한 경우가 있어요.
- **기본 TURN은 임시 공용 릴레이**(PeerJS `eu-0`/`us-0.turn.peerjs.com:3478`, 공개 계정)예요. 공유·속도 제한·EU/US 경유(지연 ↑)·TLS 없음이라 **오래 쓰려면 내 TURN**을 넣는 게 좋아요.
  - 무료 선택지: **Cloudflare Realtime TURN**(월 1,000GB 무료, Cloudflare Worker로 단기 자격증명 발급) · **Metered Open Relay**(월 20GB 무료, 무카드 가입 후 API 키)
  - 앱의 **[연결 테스트]** 모달 아래에 `turn:`/`turns:` URL·username·credential을 넣고 저장하면 **다음 방 입장부터** 임시 공용 릴레이 대신 내 TURN이 쓰여요. 입력값은 브라우저 localStorage 밖으로 나가지 않아요.
- **방 찾기 신호**는 공개 Nostr 릴레이(WebSocket)를 써요. 음성·채팅 데이터는 웹사이트 서버를 거치지 않고 피어끼리 직접(또는 TURN 경유) 오가요.
- **초대 링크에 방 비밀번호가 그대로 들어가요**(`#pwd=`). 비밀번호를 아무에게나 보여주고 싶지 않으면 링크 대신 코드와 비밀번호를 따로 알려 주세요.
- **직결로 연결되면 상대방에게 내 공인 IP가 보일 수 있어요** (일반적인 P2P WebRTC 특성).

## 기술 구성

- **음성/시그널링**: [Trystero](https://github.com/dmotz/trystero) 0.26.0 `@trystero-p2p/nostr` (서버리스 WebRTC 메시, Nostr 릴레이로 피어 발견)
  - `trystero-nostr.mjs` = `https://esm.sh/trystero@0.26.0/es2022/nostr.bundle.mjs`를 고정 버전으로 저장한 단일 ESM 번들 (MIT).
  - 참고: 버전 없는 `https://esm.sh/trystero/nostr`는 2026-12-25 기준 **404**예요(0.27에서 패키지 구조 변경). 그래서 핀 고정 + 로컬 벤더링으로 CDN 장애/404에도 안전하게 했어요.
- **ICE 서버**: Google STUN `stun:stun.l.google.com:19302`, Cloudflare STUN `stun:stun.cloudflare.com:3478`, 기본 TURN(임시 공용) `turn:eu-0.turn.peerjs.com:3478` / `turn:us-0.turn.peerjs.com:3478`
- **오디오**: `getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })` → Web Audio `AnalyserNode`(발화 감지) + `GainNode`(사람별 0–200% 볼륨) + Deafen
- **PWA**: `manifest.webmanifest` · `sw.js`(동일 출처 정적 파일만 캐시, 문서는 network-first) · PNG 아이콘 192/512/maskable
- **파일**: `index.html`, `app.js`, `sw.js`, `manifest.webmanifest`, `trystero-nostr.mjs`, `icon-192.png`, `icon-512.png`, `maskable-512.png`, `favicon-64.png`

## 개발·배포 메모

- 정적 파일만 있으면 어디서든 동작해요 (GitHub Pages `main` / 루트).
- 코드 문법 검사: `node --check app.js` (ESM으로 검사: `cp app.js /tmp/app.mjs && node --check /tmp/app.mjs`) · `node --check sw.js`
- 로컬 실행: `python3 -m http.server 8000` 후 `http://localhost:8000` (마이크는 `localhost` 또는 HTTPS에서만 허용)
- 수정 후 배포: `main` 브랜치에 push → GitHub Pages 자동 빌드. `sw.js`의 `CACHE_NAME`을 올려 주면 오래된 정적 캐시가 정리돼요.
- 검증용 상태: 브라우저 콘솔에서 `window.__dvp.state()` (방 비밀번호는 노출하지 않음)

## 라이선스 / 크레딧

- 앱 코드: MIT
- Trystero (c) Dan Motzenbecker — MIT, `@noble/secp256k1` — MIT (번들 안에 라이선스 원문 포함)
