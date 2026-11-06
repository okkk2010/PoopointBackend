# POOPOINT Backend

사용자 PWA와 스마트폰 디바이스 PWA를 연결하는 **Node.js 24 + Express 서버와 PostgreSQL 18** 저장소입니다. Docker Compose로 서버와 DB를 함께 실행하며, 서버 시작 시 미적용 SQL 마이그레이션을 자동 실행합니다.

닉네임 가입·로그인·세션 복원, 가입 5,000P 한 번 지급, 포인트 조회, 디바이스 등록·위치·고정 QR 연결 API를 구현했습니다. 상품 목록·멱등 교환·쿠폰 API도 제공하며 실제 상품 데이터는 넣지 않습니다. 별도 관리자 인증·권한을 적용한 `/api/admin`은 디바이스·등록 복구·QR 관리와 회원 목록·가입/최근 로그인/디바이스 접근 시각·접근/감사 로그·닉네임 수정·탈퇴를 제공합니다. 관리자 화면은 형제 [PoopointDashboard](../PoopointDashboard/README.md)에서 실행합니다.

## 실행

Docker Desktop의 Linux 컨테이너 엔진과 Docker Compose가 필요합니다. 이 폴더에서 PowerShell로 실행합니다.

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
```

`.env`의 `POSTGRES_PASSWORD`에 긴 임의 비밀번호를 입력한 뒤 실행합니다. `.env`는 Git과 Docker 빌드 컨텍스트에서 제외됩니다.

이미 `.env`와 DB 볼륨이 있으면 기존 값을 보존합니다. 이 작업에서 만든 로컬 `.env`에는 임의 생성한 DB 비밀번호를 설정했습니다.

```powershell
docker compose up -d --build --wait
docker compose ps
Invoke-RestMethod http://127.0.0.1:3000/api/health
```

`db`가 준비되면 서버가 DB에 연결하고 마이그레이션을 완료한 후 요청을 받습니다. `/api/health`는 DB 연결과 적용된 스키마를 확인하고 준비되지 않으면 실패 상태를 반환합니다.

```powershell
# 로그 확인
docker compose logs --tail=100 api db

# 코드 변경 후 다시 빌드하고 실행
docker compose up -d --build --wait

# 일시 중지 / 다시 실행
docker compose stop
docker compose start

# 컨테이너와 네트워크 제거. DB 데이터는 유지됩니다.
docker compose down
```

호스트에는 API만 기본 `127.0.0.1:3000`으로 공개하고 PostgreSQL 포트는 공개하지 않습니다. 포트가 사용 중이면 `.env`의 `API_PORT`를 변경합니다. 프런트 Vite 프록시를 사용하면 스마트폰도 프런트 주소의 `/api`로 통신하므로 DB나 API 포트를 직접 공개할 필요가 없습니다. 직접 API 접근이 필요한 경우에만 `API_BIND_ADDRESS`를 변경합니다.

## 프런트 연결과 디바이스 사용

사용자 프런트는 기본 HTTP 모드로 실행하고 `/api`를 이 서버로 프록시합니다. 프런트 폴더에서 실행합니다.

```powershell
Set-Location ..\PoopointFront
pnpm dev
```

디바이스 PWA는 별도 프로젝트로 분리되어 있습니다. 다른 터미널에서 실행합니다.

```powershell
Set-Location ..\PoopointDevice
pnpm dev
```

사용자 앱은 `http://127.0.0.1:5173/`, 디바이스 앱은 `http://127.0.0.1:5174/`입니다. 각 프로젝트는 독립적으로 실행·빌드하며 preview 포트는 각각 4173, 4174입니다. 두 앱 모두 자신의 `/api`를 같은 Backend 서버로 프록시합니다. 디바이스 실행·설치 안내는 [디바이스 프로젝트 README](../PoopointDevice/README.md)를 따릅니다.

신규 닉네임으로 가입하면 5,000P와 가입 내역 한 건이 생성됩니다. 로그아웃 후 같은 닉네임으로 로그인하면 기존 잔액을 복원합니다. 사용자 세션은 HttpOnly 쿠키이며 브라우저 mock 계정은 서버로 자동 이관하지 않습니다.

대시보드의 디바이스 준비·등록 코드 발급을 사용하거나 Backend 폴더에서 같은 처리 규칙을 공유하는 운영자 CLI로 준비합니다.

```powershell
docker compose exec api node src/device-cli.js create --name "등록할 디바이스 이름"
```

출력된 `enrollmentCode`를 해당 스마트폰의 디바이스 앱 첫 화면(`/`)에 입력합니다. 위치 권한을 허용하고 등록하면 현재 좌표가 서버에 저장되고 사용자 지도에 표시됩니다. 디바이스 화면은 자신의 고정 QR과 연결 사용자의 닉네임·현재 포인트를 표시합니다. 사용자 앱에서 QR을 스캔하거나 표시된 연결 코드를 입력하면 연결되고, 같은 디바이스의 다른 로그인 세션은 사용 중 응답을 받습니다. 등록 코드는 기본 10분·한 번 사용이며 QR은 연결 종료 후에도 유지됩니다.

```powershell
# 같은 QR 조회 (QR 교체 아님)
docker compose exec api node src/device-cli.js qr --id <device-id>

# 데이터 삭제·기기 교체 후 기존 ID/QR/공개 위치를 보존하며 재등록 준비
docker compose exec api node src/device-cli.js rebind --id <device-id>

# QR을 명시적으로 교체; 기존 연결은 유지하고 이전 QR은 무효화
docker compose exec api node src/device-cli.js rotate --id <device-id>

# 지도 숨김/공개, 비활성화/활성화, 설치 위치 보정
docker compose exec api node src/device-cli.js hide --id <device-id>
docker compose exec api node src/device-cli.js show --id <device-id>
docker compose exec api node src/device-cli.js disable --id <device-id>
docker compose exec api node src/device-cli.js enable --id <device-id>
docker compose exec api node src/device-cli.js location --id <device-id> --latitude <위도> --longitude <경도>
```

꺾쇠 값은 실제 값으로 바꿉니다. 위치 수정·지도 숨김은 기존 연결을 종료하지 않습니다. 비활성화와 재바인딩은 기존 인증·연결을 폐기합니다. 재등록은 공개 위치를 자동 덮어쓰지 않습니다. 사용자 로그인과 디바이스 등록 쿠키는 별도이며 서로 로그아웃시키지 않습니다.

기존 등록을 사용하던 브라우저에서 호스트를 그대로 두고 포트만 5173에서 5174로 바꾸면 디바이스 쿠키는 유지됩니다. 쿠키는 포트별로 나뉘지 않습니다. 호스트·브라우저 변경이나 데이터 삭제로 인증을 복원할 수 없으면 위 `rebind` 명령으로 기존 Device ID·고정 QR·공개 위치를 보존한 채 새 앱에서 다시 등록합니다.

스마트폰의 위치·카메라 사용에는 HTTPS가 필요합니다(개발 PC의 localhost는 별도 허용). 배포에서는 사용자 앱과 디바이스 앱 각각의 HTTPS 출처에서 `/api`를 같은 Backend로 리버스 프록시합니다. 예를 들어 사용자 앱은 `https://app.example.com`, 디바이스 앱은 `https://device.example.com`에서 제공하고 두 도메인의 `/api`를 동일 서버로 전달합니다. 각 앱은 자기 출처의 쿠키를 사용하며 별도 교차 사이트 API 쿠키 설정을 필요로 하지 않습니다.

Backend `.env`에는 `PUBLIC_APP_ORIGIN=https://app.example.com`, `ALLOWED_ORIGINS=https://app.example.com,https://device.example.com`을 설정하고 대시보드도 배포하면 해당 HTTPS 출처를 추가합니다. `PUBLIC_APP_ORIGIN`은 항상 **사용자 앱**이며 QR의 `/connect?token=...` 링크 기준입니다. 디바이스나 대시보드 주소로 바꾸지 않습니다. `COOKIE_SECURE`를 비워 두면 사용자 출처의 HTTPS 여부를 따르고, HTTPS 배포에서 명시적으로 설정할 때는 `true`로 맞춥니다. 기존에 `COOKIE_SECURE=false`를 설정했다면 배포 시 수정합니다. Compose는 이 설정과 세션·연결·등록코드 기간 및 인증 요청 제한을 API 컨테이너에 전달합니다. 관리자 인증은 사용자 닉네임 인증과 별도입니다.

## 운영 배포: Backend는 외부 서버, 두 PWA는 Vercel

서버에는 이 Backend 저장소와 Docker Compose의 API·PostgreSQL만 실행합니다. 사용자 앱과 디바이스 앱은 각각 Vercel 프로젝트로 배포하고, 각 앱의 `/api`를 서버의 공개 HTTPS API 주소로 전달합니다. 아래 `poopoint-app.vercel.app`, `poopoint-device.vercel.app`, `api.example.com`은 설명용 예시이므로 실제 고정 배포 주소로 바꿉니다.

Git과 Docker Engine·Compose 플러그인이 설치된 Ubuntu/Linux 서버에서 최초 실행합니다.

```bash
git clone https://github.com/okkk2010/PoopointBackend.git
cd PoopointBackend
test -e .env || cp .env.example .env
nano .env
```

`.env`에서 다음 값을 설정합니다. DB가 이미 있으면 기존 DB 비밀번호를 유지하고 앱 주소만 변경합니다.

```dotenv
POSTGRES_PASSWORD=긴_임의의_DB비밀번호
API_BIND_ADDRESS=127.0.0.1
API_PORT=3000
PUBLIC_APP_ORIGIN=https://poopoint-app.vercel.app
ALLOWED_ORIGINS=https://poopoint-app.vercel.app,https://poopoint-device.vercel.app
COOKIE_SECURE=true
```

`PUBLIC_APP_ORIGIN`은 QR이 열릴 **사용자 앱** 주소이고, `ALLOWED_ORIGINS`에는 사용자·디바이스 앱의 정확한 출처를 나열합니다. 경로·마지막 `/`를 붙이거나 `*.vercel.app`처럼 모든 배포를 허용하지 않습니다. Preview 검수가 필요하면 의도한 Preview의 정확한 주소만 별도로 추가합니다. `.env` 값은 Compose의 `environment` 설정으로 API 컨테이너에 전달되므로 별도 `compose.override.yaml`은 필요하지 않습니다.

```bash
docker compose config --quiet
docker compose up -d --build --wait
docker compose ps
curl -fsS http://127.0.0.1:3000/api/health
```

서버의 Caddy 또는 Nginx에서 공개 API 도메인에 유효한 HTTPS 인증서를 설정하고 `127.0.0.1:3000`으로 프록시합니다. DNS의 API 도메인이 이 서버를 가리키고 80·443 포트가 열려 있어야 합니다. 예를 들어 **호스트에서 실행하는 Caddy**의 설정은 다음과 같습니다. `API_BIND_ADDRESS`는 기본 loopback을 유지하고 DB 포트는 열지 않습니다.

```caddyfile
api.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

공개 HTTPS 연결을 확인한 후 Vercel에서 사용합니다.

```bash
curl -fsS https://api.example.com/api/health
```

Vercel의 Front·Device 프로젝트 모두 `VITE_API_MODE=http`, `VITE_API_BASE_URL=/api`를 사용합니다. 각 프로젝트의 `vercel.json`에서 기존 설정을 보존하고 `rewrites`에 실제 API 주소를 지정합니다. 외부 API 규칙을 SPA fallback보다 먼저 배치하고 `/api`가 SPA로 대체되지 않게 합니다.

```json
{
  "rewrites": [
    { "source": "/api/:path*", "destination": "https://api.example.com/api/:path*" },
    { "source": "/((?!api(?:/|$)).*)", "destination": "/index.html" }
  ]
}
```

브라우저는 각 Vercel 앱의 `/api`에 요청하므로 사용자·디바이스의 HttpOnly 쿠키를 각 앱 출처에서 유지합니다. API 주소를 `VITE_API_BASE_URL`에 직접 넣는 대신 위 프록시를 사용합니다. `COOKIE_SECURE=true`로 HTTPS 쿠키를 사용하며 `SameSite`나 쿠키 Domain을 별도로 바꿀 필요가 없습니다. 앱 주소·rewrite·빌드 환경변수를 바꾼 뒤에는 해당 Vercel 프로젝트를 다시 배포합니다. 동작 방식은 [Vercel external rewrites 문서](https://vercel.com/docs/routing/rewrites), Compose 환경변수 전달은 [Docker 문서](https://docs.docker.com/compose/how-tos/environment-variables/set-environment-variables/)를 참고하세요.

이후 Backend 갱신은 서버에서 다음 명령으로 진행합니다. 적용된 SQL은 다시 실행하지 않으며 새 마이그레이션만 적용하고 기존 볼륨 데이터를 유지합니다.

```bash
cd PoopointBackend  # 저장소가 있는 디렉터리에서 실행
git pull --ff-only
docker compose up -d --build --wait
curl -fsS http://127.0.0.1:3000/api/health
```

디바이스 최초 등록 코드는 서버에서 `docker compose exec api node src/device-cli.js create --name "1층 디바이스"`로 발급하고, Vercel의 디바이스 앱에 입력합니다.

## 관리자 대시보드와 계정 준비

[PoopointDashboard 실행 안내](../PoopointDashboard/README.md)에 따라 별도 React/Vite 앱을 실행합니다. 개발 포트는 5175, 미리보기는 4175이며 `/api`를 Backend에 프록시합니다. 기존 `.env`의 `ALLOWED_ORIGINS`에 사용할 대시보드의 정확한 출처(`http://127.0.0.1:5175` 등)를 추가하고 사용자·디바이스 출처도 유지합니다. 운영 출처에도 경로나 마지막 `/`, 와일드카드를 넣지 않습니다.

`003_admin_management.sql`은 서버 시작 또는 `pnpm migrate`에서 적용합니다. 기존 회원의 가입 시각은 보존하며 수집 전 로그인·접근 이력은 임의로 채우지 않고 `activityCoverage`로 누락 가능성을 구분합니다. 기본 관리자 계정은 만들지 않습니다. Backend 폴더에서 비밀번호를 기록하지 않는 입력 방식으로 계정을 준비합니다.

```powershell
$adminSecret = Read-Host '관리자 비밀번호 (12~256자)' -AsSecureString
$adminPassword = [System.Net.NetworkCredential]::new('', $adminSecret).Password
try {
  $adminPassword | docker compose exec -T api node src/admin-cli.js create --username owner --role OWNER --password-stdin
} finally {
  $adminPassword = $null
  $adminSecret = $null
}
```

호스트에서 직접 실행할 때는 동일 DB 설정으로 `pnpm admin`을 사용합니다. CLI는 계정 생성·비밀번호 변경·역할 변경·비활성화·활성화를 지원하며, 비밀번호는 표준 입력 또는 일회성 `ADMIN_PASSWORD` 환경변수로 받습니다. 비밀번호·역할·활성 상태 변경은 기존 관리자 세션을 폐기합니다. 관리자 비밀번호는 scrypt 해시로 저장하고 사용자·디바이스와 별도인 HttpOnly 관리자 쿠키를 `/api/admin`에 발급합니다. 세션 기본 8시간·로그인 제한 분당 10회는 `ADMIN_SESSION_HOURS`, `ADMIN_AUTH_RATE_LIMIT_PER_MINUTE`로 조절합니다.

`VIEWER`는 조회, `OPERATOR`는 조회와 닉네임/디바이스 수정·QR·등록 복구, `OWNER`는 여기에 회원 탈퇴 권한을 가집니다. 서버가 세부 권한을 검사하며 사용자 로그인·기기 쿠키·공개 QR은 관리 권한을 주지 않습니다. 변경 API는 `Idempotency-Key`와 조회한 `expectedUpdatedAt`, 사유를 받아 중복 실행과 동시 변경을 검사합니다. 현재 QR 조회는 토큰·버전을 변경하지 않습니다.

닉네임 수정·탈퇴 시 해당 회원의 모든 사용자 세션·연결·점유를 종료합니다. 탈퇴는 상태 변경이며 회원 ID·닉네임·잔액과 원장/교환/쿠폰/이력 참조를 유지합니다. 현재 탈퇴 닉네임 재사용·재활성화·보너스 재지급을 허용하지 않고 잔여 포인트/쿠폰을 사용할 수 없습니다. 개인정보 파기/익명화·보존기간·잔여 자산 처리는 미확정이며 자동 파기 배치는 구현하지 않았습니다. 접근/감사 기록의 닉네임·사유와 멱등 응답도 보존 정책 대상입니다. 탈퇴 완료를 개인정보 파기 완료로 표시하지 않습니다.

접근/감사 로그에는 QR 토큰·전체 QR URL·쿠키·인증 비밀·등록 코드 원문을 남기지 않으며 IP·User-Agent를 활동 이력에 수집하지 않습니다. 모든 관리자 응답은 `Cache-Control: no-store`입니다. 일반 사용자 앱에는 관리자 화면을 추가하지 않습니다.

## API와 검증

| 영역 | 경로 |
| --- | --- |
| 사용자 인증 | `/api/auth/signup`, `/login`, `/me`, `/logout` (`/api/auth` 기준) |
| 포인트 | `/api/points`, `/api/point-transactions` |
| 공개 지도 | `/api/devices`, `/api/devices/:id` |
| 디바이스 등록·상태 | `/api/device-auth/register`, `/api/device-auth/me`, `/api/device/connection` |
| 사용자 QR 연결 | `/api/device-links/claim`, `/api/device-links/current` |
| 디바이스·모바일 서비스 상태 | `/api/device/connection`, `/api/device/service-action`, `/api/device-links/current/service-action` |
| 연결 기기 배출·보상 | `POST /api/device-links/current/discharge` (`{ linkId }`) |
| 상품·교환·쿠폰 | `/api/shop/products`, `/api/redemptions`, `/api/redemptions/:id`, `/api/coupons`, `/api/coupons/:id` |
| 관리자 인증·요약 | `/api/admin/auth/login`, `/me`, `/logout` (`/api/admin/auth` 기준), `/api/admin/summary` |
| 관리자 기기·QR·복구 | `/api/admin/devices`, `/api/admin/devices/:id`, `/:id/enrollment-codes`, `/:id/rebind`, `/:id/qr`, `/:id/qr/rotate` (`/api/admin/devices` 기준) |
| 관리자 회원·탈퇴 | `/api/admin/users`, `/api/admin/users/:id`, `/api/admin/users/:id/withdrawal` |
| 관리자 접근·감사 기록 | `/api/admin/access-logs`, `/api/admin/users/:id/access-logs`, `/api/admin/users/:id/audit-logs`, `/api/admin/devices/:id/access-logs` |

응답은 `{ data }` 또는 `{ error: { code, message } }`입니다. 변경 요청의 출처를 검사하며 가입·로그인·등록에는 기본 IP/경로별 분당 60회 제한을 적용합니다. 현재 제한 카운터는 API 프로세스별이며 여러 서버 배포 시 공통 게이트웨이 제한도 구성해야 합니다. 세션 기간·연결 유지 시간은 `.env.example`의 설정으로 조절합니다.

배출 요청은 현재 사용자 인증 세션의 유효한 연결에만 서버에서 20~50P를 무작위 지급하고, 포인트 원장 저장과 기기 연결 해제를 한 트랜잭션으로 처리합니다. 응답은 `{ reward: { amount, transactionId }, pointBalance, linkId }`입니다. 같은 세션에서 같은 `linkId`로 재시도하면 최초 보상과 현재 잔액을 반환하며 중복 지급하거나 새 연결을 해제하지 않습니다. 만료·해제된 미지급 연결과 다른 사용자·세션의 연결은 `409 DEVICE_LINK_NOT_ACTIVE`로 거절합니다. 이 API는 앱에서의 배출 완료 처리이며 실제 자판기·센서 동작을 검증하지 않습니다.

`pnpm test`는 HTTP/검증 테스트를 실행합니다. `TEST_DATABASE_URL`을 지정하면 실제 PostgreSQL 통합 테스트도 실행하며 각 테스트가 생성한 고유 스키마만 사용·정리합니다. 검증 범위는 가입 지급 중복, 로그인 교체, 포인트 원장·페이지 조회, 교환 중복·잔액 초과, 디바이스 등록·위치 검증·정보 공개 범위·동시 점유·만료·지연 해제·QR 교체·재바인딩과 관리자 인증/역할·회원 수정/탈퇴·접근/종료 이력·요청 중복/수정 충돌입니다. 실제 휴대폰의 위치 권한·카메라·홈 화면 설치 검수는 별도로 수행합니다.

## 테이블 자동 생성과 데이터 유지

- 서버가 시작할 때마다 `migrations/*.sql` 중 미적용 파일을 순서대로 실행하고 `schema_migrations`에 이력을 기록합니다. DB 초기화 시 한 번만 실행되는 `docker-entrypoint-initdb.d`에 의존하지 않습니다.
- 기존에 적용된 마이그레이션은 수정하지 않고 새 번호의 SQL 파일을 추가합니다. 새 마이그레이션은 이미지 재빌드 후 다음 서버 시작에 적용됩니다.
- 마이그레이션은 PostgreSQL 트랜잭션과 advisory lock 안에서 실행합니다. 여러 서버가 동시에 시작해도 중복 적용하지 않으며 실패하면 미적용 배치를 롤백하고 HTTP 서버를 시작하지 않습니다. 적용한 파일의 SHA256 변경·삭제도 거부합니다. `.gitattributes`로 SQL 줄바꿈을 LF로 고정합니다.
- 회원·세션·포인트 원장·상품·교환·쿠폰·디바이스·등록·QR·연결의 14개 테이블에 `003_admin_management.sql`의 관리자 계정/세션·접근/감사 로그·관리자 멱등 응답 5개를 추가합니다. 회원 관리 상태/시각·수집 범위와 연결 종료 사유 필드도 함께 적용합니다. 실제 상품 가격·개수·이미지 데이터는 추후 등록합니다.
- DB 데이터는 Docker named volume **`poopoint-postgres-data`**에 저장됩니다. 컨테이너 재시작·재생성·이미지 재빌드·`docker compose down` 이후에도 유지되며 폴더명이나 Compose 프로젝트명이 바뀌어도 같은 볼륨을 사용합니다.
- `docker compose down -v`, 해당 볼륨 삭제, Docker Desktop 데이터 초기화는 DB 데이터를 삭제합니다. 데이터 유지가 필요할 때 실행하지 마세요.

PostgreSQL 18 공식 이미지의 데이터 디렉터리 규칙에 따라 볼륨을 `/var/lib/postgresql`에 연결합니다. 실제 DB 파일은 그 아래 버전별 경로에 저장됩니다. [공식 이미지 안내](https://hub.docker.com/_/postgres#pgdata)를 참고하세요. PostgreSQL 메이저 버전 변경은 별도 백업·복구 또는 업그레이드 절차가 필요합니다.

`POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`는 **빈 볼륨을 처음 초기화할 때** DB와 계정을 만듭니다. 데이터가 있는 상태에서 `.env`만 변경해도 기존 계정이나 비밀번호는 바뀌지 않습니다. 이후 비밀번호 변경은 DB 내부 계정을 변경한 뒤 서버 설정도 함께 맞춰야 합니다.

DB 접속이 필요하면 외부 포트 개방 없이 다음 명령을 사용합니다.

```powershell
docker compose exec db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
```

## 백업

볼륨은 컨테이너와 독립적으로 유지되지만 별도 백업을 대신하지 않습니다. 실행 중인 DB를 PostgreSQL 전용 형식으로 백업합니다. PowerShell의 바이너리 리다이렉션을 피하기 위해 컨테이너 안에 파일을 만든 뒤 복사합니다.

```powershell
New-Item -ItemType Directory -Force backups | Out-Null
docker compose exec db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc -f /tmp/poopoint.dump'
docker compose cp db:/tmp/poopoint.dump ./backups/poopoint.dump
```

같은 파일명으로 다시 백업하면 이전 백업이 덮어써집니다. 보관할 때 날짜별 파일명으로 복사하세요. `backups/`는 Git과 Docker 빌드에서 제외됩니다. 복구할 때는 운영 DB에 덮어쓰기 전에 별도 DB에서 백업을 검증합니다.

## 문서

- [디바이스·모바일 서비스 흐름 명세](../PoopointFront/docs/device-mobile-service-flow-spec.md)
- [백엔드 저장 모델·처리 규칙·API](docs/backend-storage-requirements.md)
- [스마트폰 디바이스 PWA·등록·고정 QR 명세](docs/device-pwa-spec.md)
- [관리자 페이지·디바이스/QR·회원 관리 명세](docs/admin-page-spec.md)
- [별도 관리자 대시보드 실행 안내](../PoopointDashboard/README.md)
- [사용자 PWA 프런트 명세](../PoopointFront/docs/frontend-development-spec.md)
- [별도 디바이스 PWA 프로젝트](../PoopointDevice/README.md)

2026-10-18에 백엔드 명세를 `PoopointFront/docs`에서 이 저장소로 이동했습니다. 사용자·디바이스·Dashboard·Backend 네 프로젝트를 같은 상위 폴더에 두면 문서 간 상대 링크를 따라갈 수 있습니다.

## 확정 범위

- 닉네임 가입·로그인 유지, 신규 가입 시 5,000P 한 번 지급.
- 등록된 스마트폰 PWA마다 고정 Device ID와 재사용 가능한 고정 QR 부여.
- 디바이스당 사용자 활성 연결 1개. PostgreSQL 트랜잭션·행 잠금·고유 제약으로 보장.
- 스마트폰 PWA의 등록 복원·QR 표시·자신에게 연결된 사용자의 닉네임/현재 포인트 조회.
- 디바이스 등록 시 현재 위치를 서버에 저장하고 사용자 앱 지도에 해당 디바이스 위치 표시.
- 별도 관리자 대시보드에서 등록 디바이스·위치·활성/지도 공개 상태·등록 복구·QR 생성과 교체 관리.
- 관리자 회원 관리에서 가입·최근 로그인·최근 디바이스 접근 시각, 접근/수정/탈퇴 이력 조회와 닉네임 수정·탈퇴 처리. 과거 미수집 이력은 확인 불가로 표시하며 보존·파기 정책은 후속 결정.
- 상품 가격·목록 개수·이미지 등 실제 상품 정보는 추후 입력. 재고 정책도 후속 결정.

일회용으로 소비되는 것은 최초 등록 코드입니다. 사용자가 스캔하는 고정 QR은 연결 종료 후에도 동일하게 사용합니다. 디바이스 인증 정보는 QR과 분리하며, 브라우저 데이터 삭제 시 운영자 재등록 절차로 기존 ID·QR을 복원합니다.

지도는 `GET /api/devices`로 받은 디바이스 등록 좌표를 사용합니다. Station은 선택 위치 그룹이며 사용자 자신의 GPS와 디바이스 위치를 구분합니다. QR 생성·다운로드는 현재 코드를 재사용하고, 명시적 QR 교체 때만 새 코드를 발급합니다. 관리자 화면과 운영자 CLI는 같은 기기 처리 규칙을 적용합니다.

실제 자판기 구동·센서·배출·실결제·외부 기프티콘 발급은 현재 범위에 포함하지 않습니다. 프런트는 새 디바이스 DTO와 공개 지도 API를 사용하는 HTTP 모드가 기본이며, 명시적인 mock 모드는 독립 검수용으로 유지합니다.
