# LEADERNAM Orbit macOS 빌드와 검증

macOS에서 Node.js 20과 Xcode 명령줄 도구를 사용한다. 저장소에 잠금 파일이 있으면 `npm ci`, 없으면 `npm install`로 설치한다.

## Apple 멤버십 없이 빌드

```sh
npm run dist:mac:adhoc
```

`release/` 아래에 Apple Silicon용 `arm64`와 Intel용 `x64` DMG, ZIP, 블록맵과 `latest-mac.yml`을 만든다. M1~M4는 arm64를 쓴다. 앱과 DMG에 로컬 서명을 적용한다. 이 서명으로 파일 변경을 검사할 수 있지만 개발자 신원과 Apple 공증을 확인할 수 없으므로 Gatekeeper가 첫 실행을 차단할 수 있다. 자동 업데이트도 별도 확인이 필요하다.

GitHub Actions에서 `mac-release.yml`을 수동 실행할 때 `signing=adhoc`, `publish=false`를 선택하면 기존 릴리스를 건드리지 않고 빌드 결과를 받을 수 있다. 서명하지 않는 `--unsigned` 옵션은 로컬 개발 전용이다.

## Developer ID로 서명하고 공증하기

GitHub Actions 저장소 비밀값에 `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`를 등록하고 `signing=developer-id`를 쓴다. 로컬에서는 앞의 두 값을 `CSC_LINK`, `CSC_KEY_PASSWORD` 환경 변수로 설정해 `npm run dist:mac`을 실행한다. 앱과 DMG의 Developer ID, 팀, 공증 티켓을 확인하며 Gatekeeper가 거부하면 빌드를 실패 처리한다. 인증 정보가 빠지면 자동으로 무료 서명을 대신 적용하지 않는다.

## 배포 전 확인

1. 두 아키텍처의 앱과 DMG에 대해 서명, DMG 무결성, 마운트한 앱 서명을 검사한다. 실행 중인 Mac과 일치하는 앱은 로그인 창까지 확인한다. `codesign OK`와 `Gatekeeper: accepted`는 별도 결과다.
2. 수동 검증 빌드에서는 Chrome이 로컬 HTTP로 받은 DMG의 바이트와 격리 속성을 확인하고 임시 위치에 복사해 Launch Services로 실행한다. 이 단계는 진단용이므로 전체 빌드 성공만으로 첫 실행 성공을 판단하지 않는다. 로그에 `Chrome download opened via Launch Services and loaded login`이 있어야 성공이다.
3. 배포 후보는 별도의 깨끗한 Mac에서 실제 배포 URL을 Chrome으로 열어 설치한다. 응용 프로그램 폴더에 복사하고 Finder에서 실행해 로그인 화면이 뜨는지 확인한다. 손상 경고가 나오면 파일명, SHA-256, macOS 버전과 아래 결과를 수집한다. 격리 속성을 지우거나 보안 설정을 바꾸지 않는다.

```sh
codesign --verify --deep --strict --verbose=2 "/Applications/LEADERNAM Orbit.app"
spctl --assess --type execute --verbose=4 "/Applications/LEADERNAM Orbit.app"
```

4. 공개 배포 요청이 있을 때만 동일한 커밋의 기존 버전 태그에서 `publish=true`로 실행한다. 정식 릴리스 게시 이벤트는 Developer ID 모드를 사용한다. 로컬에서는 인증된 GitHub CLI로 `npm run release:mac` 또는 `npm run release:mac:adhoc`을 쓴다. 파일 업로드가 끝나면 마지막에 업데이트 목록을 올린다.

[Apple Developer ID 안내](https://developer.apple.com/kr/developer-id/) · [Mac에서 앱 안전하게 열기](https://support.apple.com/ko-kr/102445)
