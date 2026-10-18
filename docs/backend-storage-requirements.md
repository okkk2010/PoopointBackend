# POOPOINT 백엔드 저장·연동 요구사항

작성일: 2026-10-17 · 갱신일: 2026-10-18 · 대상: 사용자 PWA·스마트폰 디바이스 PWA · 상태: 인증·포인트·디바이스·상품/교환 API 구현, 관리자 페이지 후속

이 문서는 Node.js·Express·PostgreSQL 서버의 데이터와 API 계약을 정리한다. 사용자 화면은 [프런트 개발 명세](../../PoopointFront/docs/frontend-development-spec.md), 스마트폰의 등록·복원·QR 표시·연결 확인은 [디바이스 PWA 명세](./device-pwa-spec.md), 향후 관리 기능은 [관리자 페이지 명세](./admin-page-spec.md)를 기준으로 한다. Docker Compose·자동 마이그레이션·인증·포인트·디바이스 등록/공개 위치/QR 연결·상품/교환/쿠폰 API를 구현했다. 관리자 페이지는 아직 구현하지 않았으며 운영자 CLI로 등록 준비·QR·복구·위치·상태를 관리한다. 실행 방법은 [Backend README](../README.md)를 따른다.

2026-10-18 변경: 백엔드 문서를 프런트 저장소에서 이 저장소로 이동했다. 기존 일회용 QR·자판기 ID별 점유 설계를 **등록 디바이스별 고정 QR·deviceId별 점유**로 변경했다. 사용자 프런트의 HTTP 연동과 별도 [PoopointDevice 프로젝트](../../PoopointDevice/README.md)에 새 계약을 적용한다. 사용자 앱 개발 포트는 5173, 기기 앱은 5174이며 각 앱의 `/api`가 같은 Backend에 연결된다. QR URL의 기준은 계속 사용자 앱 출처다. 명시적인 사용자 앱 mock 모드는 독립 검수 데이터로 유지한다.

추가 반영: 디바이스 등록 시 스마트폰 위치를 서버에 저장하여 사용자 앱 지도에 표시한다. 향후 관리자 페이지에서 등록 디바이스·위치·지도 공개 여부·QR을 관리한다. 디바이스의 실제 지도 좌표는 Device에 저장하며 Station 연결은 선택 사항으로 변경한다.

## 1. 확정된 범위와 제안 사항

### 사용자 요청으로 확정된 정책

- 서버 런타임은 **Node.js**, HTTP 프레임워크는 **Express**, 영속 저장소는 **PostgreSQL**을 사용한다. 구체 버전·DB 접근 라이브러리는 구현 시 결정한다.
- 회원가입은 닉네임만 입력한다. 로그인도 닉네임만 사용하며 비밀번호를 만들거나 저장하지 않는다.
- 신규 회원가입 시 기본 포인트 **5,000P**를 지급한다. 동일 계정의 재로그인은 추가 지급 사유가 아니다. 피그마의 기존 예시 잔액이 있더라도 새 계정에는 이 정책을 우선 적용한다.
- 사용자 앱과 디바이스 화면 모두 PWA로 제공한다. 디바이스에는 스마트폰을 사용하며, 각 스마트폰 PWA의 등록 정보를 기억해 고정된 디바이스로 복원한다. 사용자와 디바이스의 통신은 서버를 경유한다.
- 디바이스마다 지정된 **고정 QR**을 생성한다. 연결을 종료해도 같은 QR을 다시 사용할 수 있다. QR의 수명과 사용자의 연결 수명은 별개다.
- **등록 디바이스 1개에는 동시에 사용자 연결 1개만 허용한다.** 점유 기준은 `Device.id`다. 다른 사용자·다른 로그인 세션은 기존 점유를 교체하거나 해제할 수 없다. 지도상의 `Station.id`는 위치 메타정보이며 점유 키로 사용하지 않는다.
- 하단 메뉴는 홈·자판기 접속·포인트·샵·내 정보로 구성한다. 포인트 화면은 현재 포인트와 적립·사용 내역을 제공한다.
- 실제 배출·자판기 구동·실결제·기프티콘 발급 API는 개발하지 않는다. 상품 교환은 시연 데이터로 처리한다.
- 디바이스 PWA의 등록·복원·고정 QR 표시·현재 연결 사용자 닉네임/포인트 조회를 별도 문서로 정의한다. 실제 자판기 하드웨어 제어는 여전히 제외한다.
- 디바이스 PWA는 등록 시 **해당 스마트폰의 현재 위치를 서버에 전송**한다. 사용자 앱 지도는 서버에 등록된 디바이스 좌표를 조회해 표시한다. 사용자의 현재 위치와 디바이스 설치 위치는 구분한다.
- **관리자 페이지는 향후 개발**한다. 등록 디바이스의 목록·정보·위치·활성 상태·지도 공개 여부·등록 복구·QR 생성/조회/다운로드/명시적 교체를 관리한다. 관리자 화면이 완성되기 전 운영자 도구는 같은 처리 규칙을 사용하는 임시 수단이다.
- 상품 가격·상품 목록 개수·이미지 등 실제 카탈로그 데이터는 추후 입력한다. 판매 수량·재고 정책도 추후 구체화하며, 기존 생수 500P 등의 값은 검수용 fixture일 뿐 운영 기본값으로 확정하지 않는다.

### 아래에서 제안하는 기본값

닉네임 세부 검증 규칙·인증 기간·사용자 연결 유지 시간·디바이스 최초 등록 방식의 세부 설정은 아래 구현 기본안이다. 닉네임 인증 방식은 유지하고, 상품 실제 값은 추후 제공된 데이터를 사용한다.

- 닉네임은 정규화 후 2~12개 유니코드 코드포인트로 제한한다.
- 한글 완성형·영문·숫자·밑줄(`_`)·하이픈(`-`)을 허용하고 공백·이모지는 허용하지 않는다.
- 동일 닉네임은 한 계정만 가진다. 초기 범위에 닉네임 변경·계정 삭제·회원 통합을 포함하지 않는다.
- 인증은 동일 출처의 불투명 세션 쿠키를 사용한다. 세션 기간은 서버 설정으로 관리하며, 7일 등을 개발용 기본값으로 둘 수 있다.
- 고정 QR에는 일반 만료 시간이나 1회 사용 제한을 두지 않는다. 운영자의 명시적 QR 교체·디바이스 비활성화로 사용을 차단한다. 사용자 연결 유지 시간은 별도 서버 설정이며 10분은 시연용 제안값이다.
- 최초 디바이스 등록은 운영자가 준비한 일회용 등록 코드로 승인하는 방식을 기본안으로 한다. 등록 코드의 짧은 유효기간(예: 10분)은 고정 QR과 무관하다. 등록 후 서버 발급 ID와 별도 디바이스 인증 쿠키로 복원한다.
- 샵에서 서버 잔액을 차감하고 내부 시연 쿠폰을 저장하는 방식을 기본안으로 제안한다. 사용자 확정 정책은 아니며, 이 방식을 채택하면 아래 원자적 교환 규칙을 적용한다. 1회 교환당 상품 1개를 처리하고 실제 결제·외부 발급·환불은 포함하지 않는다.

닉네임 로그인은 기존 닉네임을 아는 사람이 해당 계정에 접속할 수 있는 시연 방식이다. 실제 서비스 인증으로 확대할 때 인증 정책을 다시 설계한다.

## 2. 데이터 소유권

| 정보 | 서버의 책임 | 프런트의 책임 |
| --- | --- | --- |
| 계정·닉네임 | 사용자 ID 생성, 중복 검사, 계정 저장 | 입력·검증 안내, 서버 결과 표시 |
| 인증 상태 | 세션 발급·만료·폐기, 요청 사용자 판별 | 앱 시작 시 복원 조회, 인증 실패 시 로그인 이동 |
| 포인트 | 잔액·원장 저장, 적립·차감 검증 | 잔액·목록 표시, 교환 후 재조회 |
| 상품·쿠폰 | 상품 가격·판매 상태, 교환 내역·시연 쿠폰 저장 | 목록·상세·확인 화면, 시연 표시 |
| QR 연결 | 고정 QR 검증, 디바이스·사용자 연결·만료 | 카메라 권한·스캔, 연결 상태 표시 |
| 디바이스 등록 | Device ID·QR 발급, 등록 코드 검증, 디바이스 인증·폐기 | 디바이스 PWA가 등록·쿠키 기반 복원·QR 표시·본인 연결 상태 조회 |
| 디바이스 위치·지도 | 등록 위치 저장·검증, 공개 대상 필터, 관리자 위치 수정 반영 | 디바이스 PWA는 등록 좌표 전송, 사용자 PWA는 공개 디바이스 좌표 표시 |
| 디바이스 관리·QR | 별도 관리자 권한 확인, 상태 변경·QR 발급/교체·복구 처리 | 향후 관리자 페이지에서 등록 디바이스와 QR 관리 |
| 화면 상태 | 저장 불필요 | 선택 탭, 정렬·필터, 모달, 입력 중 값 |
| PWA·카메라 상태 | 저장 불필요 | 설치 안내 숨김, 카메라 권한 안내, 온라인 상태 |

- `localStorage`·IndexedDB에 사용자 잔액을 원본처럼 저장하거나 세션 비밀값을 저장하지 않는다.
- 브라우저 메모리의 서버 응답 캐시는 표시 편의를 위한 복사본이다. 새로고침·로그인·교환 이후 서버 응답으로 갱신한다.
- Service Worker는 정적 파일을 캐시한다. 인증·포인트·쿠폰·QR API는 네트워크로 조회하며 사용자 응답을 공용 오프라인 캐시에 남기지 않는다.
- 로그아웃 또는 세션 만료 시 메모리의 사용자·포인트·쿠폰·연결 상태를 비운다.
- 서버 데이터는 재시작 후에도 유지되는 저장소에 보관한다. 메모리 전용 저장소는 로컬 목업에만 사용한다.

## 3. 공통 저장 규칙

- ID는 서버가 발급하는 불변 문자열(UUID 등)이다. 닉네임을 외래키로 사용하지 않는다.
- 모든 시간은 UTC 시각으로 저장·전송한다(ISO 8601, 예: `2026-10-17T09:30:00Z`). 화면은 `Asia/Seoul`로 표시한다.
- 포인트는 정수 단위 `P`로 관리한다. 소수·부동소수 계산을 사용하지 않는다.
- 아래 표의 **필수**는 해당 레코드 저장 시 필요한 값이고, **선택**은 생략 또는 `null`이 가능한 값이다.
- 현재 잔액은 서버 `User.pointBalance`를 기준으로 제공하고 원장 합계와 일치하도록 유지한다. 클라이언트가 잔액·가격·적립액을 지정하지 않는다.
- PostgreSQL에서 ID/참조는 `uuid`, 시각은 `timestamptz`, 포인트는 정수형을 사용한다. `pointBalance >= 0`, 상품 가격 `> 0` 및 아래의 외래키·고유 제약을 DB에도 적용한다.
- 세션과 점유도 PostgreSQL에 저장한다. Express 프로세스 메모리나 단일 서버 인스턴스의 잠금만으로 로그인·포인트·디바이스 점유를 관리하지 않는다. 스키마 변경은 마이그레이션으로 관리한다.

## 4. 저장 모델

### 4.1 User — 필수

| 필드 | 필수 여부 | 내용 |
| --- | --- | --- |
| `id` | 필수 | 불변 사용자 ID |
| `nickname` | 필수 | 정규화·검증을 통과한 표시 닉네임 |
| `nicknameKey` | 필수·고유 | 대소문자 무시 중복 판정용 키 |
| `pointBalance` | 필수 | 현재 잔액, 정수, 최소 0 |
| `createdAt`, `updatedAt` | 필수 | 생성·수정 시각 |

정규화 제안: `NFKC → 양끝 공백 제거 → 표시 닉네임 검증 → 영문 소문자화 고유키 생성`. 내부 공백은 합치거나 삭제하지 않고 유효성 검사에서 거부한다. 예를 들어 ` OZ_Lab `과 `oz_lab`은 같은 계정으로 판정한다. 프런트는 같은 안내 규칙을 사용하되 서버에서 다시 검증한다.

### 4.2 AuthSession — 필수

| 필드 | 필수 여부 | 내용 |
| --- | --- | --- |
| `id` | 필수 | 내부 세션 ID |
| `tokenHash` | 필수·고유 | 고엔트로피 세션 토큰의 해시, 원문 저장 금지 |
| `userId` | 필수 | User 참조 |
| `createdAt`, `expiresAt` | 필수 | 발급·만료 시각 |
| `revokedAt` | 선택 | 로그아웃·관리상 폐기 시각 |

쿠키는 `HttpOnly`, 운영 HTTPS에서 `Secure`, `SameSite=Lax`, `Path=/`를 사용한다. 프런트에 토큰을 JSON으로 반환하지 않는다. 서버는 변경 요청의 동일 출처를 검사하며, 배포 구조상 출처가 달라지면 쿠키·CORS 정책을 별도로 확정한다. 최초 세션 확인의 401은 정상적인 비로그인 상태로 처리한다. 보호 화면·보호 동작의 401에만 로그인으로 이동하고 앱 내부 복귀 경로만 보관한다.

로그아웃 시 현재 인증 세션을 폐기하고 그 `AuthSession.id`로 연결된 사용자 연결을 `RELEASED`로 전환한다. 인증 만료 시 해당 연결은 `EXPIRED`로 정리하며 조회·연결 검증에서 즉시 제외한다. 정리 작업이 지연되어도 디바이스 조회에 사용자 정보를 반환하지 않는다. 성공한 가입·로그인으로 기존 쿠키를 새 세션으로 교체할 때는 기존 쿠키의 인증 세션과 연결을 함께 폐기한다. 다른 브라우저의 독립 세션까지 일괄 로그아웃시키지는 않는다.

### 4.3 PointTransaction — 필수

| 필드 | 필수 여부 | 내용 |
| --- | --- | --- |
| `id`, `userId` | 필수 | 거래 ID, 소유 사용자 |
| `type` | 필수 | `SIGNUP_BONUS` 또는 `SHOP_REDEMPTION` |
| `amount` | 필수 | 가입 `+5000`, 상품 교환 시 음수 정수 |
| `balanceAfter` | 필수 | 거래 직후 잔액 |
| `description` | 필수 | 가입 축하 포인트, 상품 교환 등 표시용 설명 |
| `eventKey` | 필수·고유 | `signup:{userId}`, `redemption:{redemptionId}` 등 |
| `redemptionId` | 선택 | 상품 교환일 때 교환 레코드 참조 |
| `createdAt` | 필수 | 거래 확정 시각 |

원장은 확정된 거래만 기록하며 기존 행의 금액을 수정하지 않는다. 새 계정의 첫 내역은 가입 보너스 한 건이며 과거 이용 내역을 자동 생성하지 않는다. 실제 배출에 따른 적립은 이번 서버 기능에 넣지 않는다. 프런트에 적립 시연이 필요하면 별도 목업임을 명시하며 실제 서버 잔액에 임의 반영하지 않는다.

### 4.4 ShopProduct — 필수 시연 데이터

| 필드 | 필수 여부 | 내용 |
| --- | --- | --- |
| `id`, `name`, `brand` | 필수 | 상품 ID·이름·브랜드 표시 |
| `pricePoints` | 필수 | 양의 정수 가격 |
| `imageUrl`, `description`, `category` | 선택 | 상품 이미지·설명·분류 |
| `isAvailable`, `sortOrder` | 필수 | 교환 가능 여부·노출 순서 |
| `createdAt`, `updatedAt` | 필수 | 생성·수정 시각 |

실제 가격·상품 목록 개수·이미지는 추후 입력한다. 상품 데이터가 아직 없으면 목록은 빈 `items`를 반환하며, 출시용 시드에 임의 가격이나 이미지를 넣지 않는다. 등록된 교환 가능 상품의 가격은 양의 정수여야 한다. 테스트 전용 fixture는 운영 데이터와 분리한다. 목록 개수와 판매 수량/재고는 구분하며, 재고 필드·차감 규칙은 추후 정책을 정할 때 추가한다. 현재 요청당 상품 1개 교환 기본안은 유지하고 수량 선택·대량 구매는 추가하지 않는다. 향후 관리자 페이지의 이번 확정 범위는 디바이스 관리이며 상품 관리 화면은 별도로 범위를 정한다.

### 4.5 Redemption / DemoCoupon — 상품 교환 시 필수

| 모델 | 필수 필드 | 선택 필드 |
| --- | --- | --- |
| Redemption | `id`, `userId`, `productId`, `productNameSnapshot`, `pricePointsSnapshot`, `createdAt` | `brandSnapshot` |
| DemoCoupon | `id`, `userId`, `redemptionId`(고유), `displayCode`, `createdAt` | `expiresAt`, `imageUrlSnapshot` |
| IdempotencyRecord | `userId`, `operation`, `key`, `requestHash`, `state`, `createdAt`, `expiresAt` | 완료 후 `responseStatus`, `responseBody` |

- 상품명·가격은 교환 시점 값으로 보존한다. 상품 정보가 바뀌어도 기존 교환 내역은 유지한다.
- `displayCode`는 외부에서 사용할 수 없는 `DEMO-...` 형태의 시연 문자열이다. 화면에도 시연용 쿠폰임을 표시한다.
- 쿠폰 상세는 소유자에게만 조회를 허용한다. 외부 발급 번호·결제 승인 번호·카드 정보는 필수 저장 대상이 아니다.
- `(userId, operation, key)`에 고유 제약을 둔다. 교환 재시도 보존 기간은 제안 24시간이며, 프런트는 한 교환 시도의 재시도에 같은 키를 사용한다.

### 4.6 Station — 선택 위치 그룹·기존 시연 메타정보

| 필드 | 필수 여부 | 내용 |
| --- | --- | --- |
| `id`, `name`, `address` | 필수 | 지도·자판기 표시 정보 |
| `region` | 필수 | 지역 검색용 문자열; 이름·주소와 함께 프런트 검색에 사용 |
| `latitude`, `longitude` | 필수 | 지도 좌표 |
| `demoStatus` | 필수 | `AVAILABLE`, `MAINTENANCE`, `UNAVAILABLE`; 이용 가능 필터 기준 |
| `supportsBagPurchase` | 필수 | 봉투 구매 지원 필터용 불리언; 실제 봉투 구동과 무관한 시연 속성 |
| `description` | 선택 | 위치 안내 |

Station의 좌표·상태는 기존 시연/위치 그룹 정보다. 실제 사용자 지도에서 디바이스를 표시할 때는 아래 Device의 등록 좌표를 사용하고 Station 좌표로 덮어쓰지 않는다. 실제 센서·수거량·재고·장애 수집은 제외한다. 사용자의 현재 GPS 좌표는 본인 위치·거리 계산용으로 사용하며 디바이스 설치 위치로 저장하지 않는다.

### 4.7 Device — 등록 스마트폰과 고정 QR

| 필드 | 필수 여부 | 내용 |
| --- | --- | --- |
| `id` | 필수·고유 | 서버가 발급하는 고정 디바이스 UUID |
| `stationId` | 선택·nullable | 위치 그룹·표시용 Station 참조. Station 사전 등록은 필수가 아니며 점유 제한 키도 아님 |
| `name` | 필수 | 운영자가 정한 디바이스 표시 이름 |
| `status` | 필수 | `ACTIVE`, `DISABLED` |
| `qrToken` | 필수·고유 | 디바이스별 고정 공개 연결 코드. 충분히 긴 랜덤 문자열 |
| `qrVersion` | 필수 | 운영자 QR 교체 시 증가하는 정수 |
| `registeredAt` | 등록 완료 시 필수 | 최초 디바이스 등록 완료 서버 시각. 예약만 된 Device는 null |
| `latitude`, `longitude` | 등록 완료 시 필수 | 지도에 표시할 디바이스 좌표. 등록 전에는 null 허용 |
| `locationAccuracyMeters` | 선택·nullable | 등록 위치의 정확도(미터). 관리자 수동 보정이면 null 가능 |
| `locationCapturedAt` | 위치 저장 시 필수 | 디바이스 측 위치 취득 시각 또는 관리자 보정 시각 |
| `locationUpdatedAt` | 위치 저장 시 필수 | 서버가 위치를 저장/변경한 시각 |
| `locationSource` | 위치 저장 시 필수 | `DEVICE` 또는 `ADMIN` |
| `isMapVisible` | 필수 | 지도 공개 여부, 기본 true. 등록 완료·활성·유효 좌표 조건도 함께 충족해야 공개 |
| `createdAt`, `updatedAt` | 필수 | 생성·변경 시각 |

- `Station`은 선택 위치 그룹/자판기 메타정보, `Device`는 자체 등록 위치를 가진 스마트폰 PWA 등록 단위다. Station이 없어도 등록·지도 표시·QR 연결이 가능하다. 같은 Station에 여러 Device를 매핑해도 각 `deviceId`의 점유는 독립적이다.
- QR 값은 사용자 앱의 `/connect?token=<qrToken>` URL이다. 기존 `{ token }` 요청 형태를 유지하되 이제 `token`은 고정 디바이스 코드를 뜻한다. 닉네임·포인트·사용자 인증 정보·디바이스 인증 비밀은 QR에 넣지 않는다.
- 고정 QR은 연결 시 소비하지 않으며 사용자 연결 종료·만료 후 재사용한다. 디바이스가 바뀌지 않는 한 새로고침·앱 재실행으로 QR을 다시 발급하지 않는다.
- 공개 QR은 대상 디바이스를 찾는 값이다. 디바이스 인증·등록·타인 연결 조회 권한을 부여하지 않고, 실물 근처에 있다는 증명으로도 간주하지 않는다.
- 최초 등록 요청에 포함된 위치를 Device에 저장한다. 위도는 -90~90, 경도는 -180~180의 유한수이고, 정확도는 생략 또는 0 이상 유한수, 취득 시각은 유효한 UTC ISO 8601이어야 한다. 좌표 `(0, 0)` 자체는 유효하므로 누락 여부를 숫자 0으로 판정하지 않는다. PostgreSQL에는 좌표 범위·등록 완료 시 위치 필수 제약도 적용한다.
- `location` 응답은 `{ latitude, longitude, accuracyMeters, capturedAt, updatedAt, source }`로 구성한다. 등록 전 관리용 응답만 null일 수 있다. 위치는 등록 시점 스냅샷이며 실시간 이동 추적은 하지 않는다.
- 관리자는 향후 지도 좌표를 보정할 수 있다. 이때 `locationSource=ADMIN`으로 기록한다. 재바인딩 등록에도 위치를 보내지만 기존 공개 좌표는 자동 변경하지 않는다. 설치 위치 변경은 별도 관리자 작업으로 처리하며 일반 사용자나 단순 PWA 재실행이 덮어쓸 수 없다.
- 지도 공개는 `registeredAt` 존재·`status=ACTIVE`·`isMapVisible=true`·유효 위치의 모든 조건을 요구한다. 지도 숨김은 신규 지도 노출만 중단하고 기존 연결/QR을 자동 종료하지 않는다. 사용 자체를 막으려면 별도 비활성화를 사용한다.

### 4.8 DeviceCredential / DeviceEnrollment / DeviceQrRevocation

| 모델 | 필드 | 용도 |
| --- | --- | --- |
| DeviceCredential | `id`, `deviceId`, `tokenHash`, `createdAt`, `expiresAt`, `revokedAt?`, `deviceInfo?` | 디바이스 인증 쿠키의 비밀은 해시로만 저장. deviceInfo는 선택 JSONB 설명 |
| DeviceEnrollment | `id`, `deviceId`, `codeHash`, `createdAt`, `expiresAt`, `usedAt?` | 운영자가 준비한 일회용 등록 코드. 원문 저장 금지 |
| DeviceQrRevocation | `tokenHash`(기본키), `deviceId`, `qrVersion`, `revokedAt` | 교체된 공개 QR의 해시 이력. 폐기 QR과 잘못된 QR 구분 |

- 향후 관리자 페이지가 Device 준비·등록 코드 발급·재바인딩·QR 관리를 수행하며 그전에는 운영자 CLI/개발 도구를 사용한다. Station 연결은 선택이다. 공개 등록 요청이 마음대로 `deviceId`를 지정하거나 이미 등록된 브라우저 인증을 교체할 수 없게 한다.
- DeviceCredential의 `tokenHash`는 고유하다. 디바이스당 폐기되지 않은 인증 정보는 1개만 허용한다(`deviceId`에 `revokedAt IS NULL` 부분 고유 인덱스). 재발급 시 기존 인증 정보를 먼저 폐기한다. 등록 코드 해시에도 고유 제약을 둔다.
- 브라우저는 별도 HttpOnly 영속 디바이스 쿠키를 저장한다. 사용자 인증 쿠키와 이름을 구분하고 `Secure`(운영 HTTPS), `SameSite=Lax`, `Path=/api`, `Max-Age`를 설정한다. 비밀을 localStorage·IndexedDB·QR에 저장하지 않는다. 쿠키 수명과 갱신 주기는 서버 설정이다.
- Device ID는 앱이 등록한 브라우저/PWA 환경을 식별한다. IMEI·MAC·브라우저 지문을 영구 고유키로 가정하지 않는다. `deviceInfo`로 받은 브라우저·OS 설명은 선택 메타정보(JSONB)이며 DeviceCredential에 종속해 저장하고, 인증·중복 판정에는 쓰지 않는다.
- 저장 데이터 삭제·다른 브라우저 사용·인증 만료 시 자동으로 같은 실물 스마트폰이라고 판정하지 않는다. 운영자가 기존 인증 정보와 활성 연결을 폐기하고 새 등록 코드를 발급하여 기존 `deviceId`와 QR을 복원한다. 신규 Device를 무조건 생성하지 않는다.
- QR 교체는 Device 행 잠금 안에서 기존 코드 해시를 폐기 이력에 기록하고 새 코드/버전을 저장한다. 현재 코드·폐기 이력과 충돌하지 않는 코드를 생성한다. 교체 직후 이전 QR은 무효이며 이미 성립한 사용자 연결은 유지한다. 디바이스 비활성화는 새 연결을 차단하고 기존 연결도 종료한다.
- 관리자 페이지의 기본 QR 생성·재출력·다운로드는 현재 `qrToken`으로 같은 QR 이미지를 만든다. 반복 실행해도 코드와 버전을 바꾸지 않는다. 명시적인 **QR 교체**만 위의 토큰 변경 절차를 수행한다.
- 디바이스 인증 정보를 정상 갱신하는 경우에는 QR·deviceId를 유지한다. 등록/재바인딩/교체의 전체 절차는 디바이스 문서를 따른다.

### 4.9 DeviceLinkSession / DeviceOccupancy — 사용자 연결

| 모델 | 필드 | 내용 |
| --- | --- | --- |
| DeviceLinkSession | `id`, `deviceId`, `userId`, `authSessionId` | 연결 ID·대상 Device·연결 사용자·요청 인증 세션 참조 |
| DeviceLinkSession | `status`, `linkedAt`, `linkExpiresAt`, `releasedAt?` | `LINKED`, `EXPIRED`, `RELEASED` 및 연결/종료 시각 |
| DeviceOccupancy | `deviceId`(기본키), `activeLinkId`(고유 FK) | 디바이스당 활성 점유 1행 |

- QR과 사용자 연결 세션은 다른 레코드다. `PENDING` QR 세션·`claimTokenHash`·`claimExpiresAt`을 연결 모델에 두지 않는다. QR 발급 때 사용자 연결을 미리 만들지 않는다.
- 로그인 사용자가 QR을 제출하면 서버가 요청의 AuthSession에서 `userId`를 얻는다. 활성 연결 조회도 현재 `authSessionId`로 한정한다. 같은 사용자·같은 인증 세션·같은 디바이스 재시도만 기존 결과를 반환하며 연결 TTL을 자동 연장하지 않는다.
- 다른 사용자 또는 다른 인증 세션의 점유가 남아 있으면 `409 DEVICE_IN_USE`다. 거절 응답에 점유자의 닉네임·ID·포인트를 포함하지 않는다. 같은 계정의 다른 브라우저도 점유를 교체하지 못한다.
- 디바이스당 활성 연결 1개는 확정 정책이다. 사용자당 활성 연결 1개는 구현 기본안이며, 다른 디바이스로 이동하려면 기존 연결을 직접 해제한다.
- 유효성은 `linkExpiresAt`과 사용자 AuthSession의 만료·폐기를 함께 검사한다. 명시적 해제·사용자 로그아웃·서버 만료·운영자 비활성화/재바인딩으로 연결을 종료한다. 브라우저 종료·탭 이동·일시적 통신 실패만으로 점유를 해제하지 않는다.
- 해제 요청은 화면에 표시된 `linkId`와 현재 `authSessionId`가 모두 일치해야 한다. 종료된 연결의 지연 요청은 새 연결을 해제할 수 없다.
- 대기열·자동 접속은 제공하지 않는다. 연결이 종료되면 다음 사용자가 **동일한 고정 QR**로 접속할 수 있다.
- 디바이스의 현재 연결 조회는 디바이스 인증에서 얻은 `deviceId`만 사용한다. 사용자 닉네임과 포인트는 매번 현재 서버 값을 조회하며 연결 당시 잔액을 고정해서 표시하지 않는다.

### 4.10 화면 응답 DTO — 저장 모델과 구분

- `PointTransaction` 응답은 `id`, `type`, `amount`, `balanceAfter`, `title`, `description`, `createdAt`을 제공한다. `description`은 저장값이며 `title`은 `SIGNUP_BONUS → 가입 축하 포인트`, `SHOP_REDEMPTION → 상품 교환`처럼 서버가 유형에서 생성하는 표시값이다. `title` 중복 저장은 필요 없다.
- 쿠폰 응답은 `id`, `productName`, `brand`, `pricePoints`, `displayCode`, `imageUrl`, `createdAt`, `expiresAt`, `status`, `isDemo`를 제공한다. `productName`·`pricePoints`는 연결된 Redemption의 교환 시점 스냅샷을 조회해 구성한다. `brand`·`imageUrl`은 저장된 스냅샷이 없으면 `null`이다.
- 쿠폰의 `isDemo`는 항상 `true`이며 `status`는 `expiresAt`이 지났으면 `EXPIRED`, 유효 기간이 남았거나 `expiresAt: null`이면 `ACTIVE`로 계산한다. 실제 쿠폰 사용·외부 교환·`USED` 상태는 이번 기능에 포함하지 않는다.
- Station 응답은 위 저장 필드 중 `id`, `name`, `address`, `region`, `latitude`, `longitude`, `demoStatus`, `supportsBagPurchase`, `description`을 제공한다. 내부 관리용 생성·수정 필드는 화면에 필요하지 않으면 생략할 수 있다.

## 5. 반드시 원자적으로 처리할 작업

### 회원가입과 5,000P 지급

1. 서버가 닉네임을 정규화하고 유효성을 검사한다.
2. 하나의 DB 트랜잭션에서 고유 닉네임 사용자 생성, `SIGNUP_BONUS +5000` 원장 생성, 잔액 5,000 설정을 완료한다.
3. `nicknameKey`와 `signup:{userId}` 고유 제약으로 동시 요청·재시도에 따른 계정 중복·중복 지급을 막는다.
4. 성공 시 로그인 세션을 발급한다. 이미 가입한 닉네임은 `NICKNAME_TAKEN`을 반환하며 자동으로 로그인시키거나 추가 지급하지 않는다.
5. 로그인은 기존 계정만 조회한다. 없는 닉네임은 `USER_NOT_FOUND`로 처리하고 가입 화면을 안내한다.

### 시연 상품 교환

1. 로그인 세션과 `Idempotency-Key`를 확인한다. 요청 본문은 `productId`만 받는다.
2. 동일 키·동일 본문의 완료 요청은 최초 결과를 반환한다. 다른 본문은 충돌, 처리 중이면 재시도 가능한 처리 중 응답을 반환한다.
3. 서버 상품의 판매 상태·양수 가격·현재 잔액을 검사한다. 잔액 부족이면 어떤 포인트·쿠폰도 변경하지 않는다.
4. 하나의 트랜잭션에서 잔액 차감, 교환 기록, 음수 원장, 시연 쿠폰 생성, 성공 응답 저장을 완료한다.
5. 조건부 갱신 또는 사용자 행 잠금으로 동시 교환 시 잔액이 음수가 되지 않도록 한다. 중간 실패는 전체 롤백한다.
6. 프런트는 서버 성공 응답으로 잔액을 갱신한다. 통신 실패 시 같은 키로 재시도하고, 임의로 차감·쿠폰 생성을 완료 표시하지 않는다.

잔액 0P는 정상 조회 가능한 상태이며 유료 포인트 상품을 교환할 수 없다. 0P 이하 가격의 상품은 잘못된 상품 데이터로 교환을 차단한다. 교환 확인 중 연속 클릭 방지는 프런트에서도 적용하지만 중복 차감 방지는 서버가 보장한다.

### 디바이스당 사용자 연결 1개·해제

1. 사용자 인증과 고정 QR의 형식·존재를 검증하고 대상 Device를 식별한다. 현재 코드가 없고 폐기 이력에 있으면 `410 QR_REVOKED`, 이력에도 없으면 `400 QR_INVALID`다.
2. PostgreSQL 트랜잭션에서 해당 Device 행을 `SELECT ... FOR UPDATE`로 잠근다. 잠금 후 현재 QR 일치 여부·Device 등록 완료/활성 상태·사용자 인증 유효성을 다시 확인한다. 등록 전 예약 디바이스는 `409 DEVICE_UNAVAILABLE`로 거절한다. QR 교체·비활성화·로그아웃과의 경쟁에서도 이전 사전 조회를 신뢰하지 않는다.
3. 기존 DeviceOccupancy의 연결/사용자 인증 만료를 서버 시간으로 검사한다. 만료되었으면 이전 연결만 `EXPIRED`로 바꾸고 일치하는 점유 행을 제거한다. 유효한 점유는 같은 사용자·같은 인증 세션·같은 디바이스 재시도에만 기존 결과를 반환하고 나머지는 `409 DEVICE_IN_USE`로 거절한다.
4. 사용자당 연결 1개 기본안을 적용하기 위해 User 행도 잠그고 다른 디바이스의 유효 연결을 확인한다. 남아 있으면 `409 ACTIVE_LINK_EXISTS`다. 생성 허용 시 DeviceLinkSession 생성과 DeviceOccupancy 삽입을 함께 커밋한다. 고정 QR은 소비하거나 변경하지 않는다.
5. `DeviceOccupancy.deviceId` 기본키와 `activeLinkId` 고유 외래키를 DB에서 강제한다. 서로 다른 Express 프로세스에서 동시에 요청해도 한 Device의 점유는 1개 이하다. 조회 후 별도 저장하거나 프로세스 메모리 잠금만 사용하는 방식은 허용하지 않는다.
6. 해제·로그아웃·인증 교체·만료 정리·디바이스 비활성화·재바인딩도 같은 Device 잠금 규칙을 따른다. `activeLinkId`와 연결의 `authSessionId`가 정리 대상과 일치할 때만 연결 종료·점유 제거를 함께 커밋한다. A의 지연 요청이 이후 B의 점유를 제거할 수 없다.
7. 공통 잠금 순서는 **대상 Device 행(여러 개면 ID 오름차순) → User 행 → 인증/연결/점유 행**이다. 다른 디바이스에 남은 사용자 연결을 만료 정리해야 하면 그 디바이스도 먼저 잠근다. 잠글 대상이 재조회 중 달라지면 트랜잭션을 재시작하여 동일 순서를 유지한다. User를 잠근 채 나중에 Device를 추가 잠그지 않는다.
8. 만료 정리 작업을 기다리지 않고 연결/조회 요청에서도 만료를 확인한다. 연결이 끝나면 다음 사용자가 동일 고정 QR로 새 연결을 만든다. 디바이스 쿠키의 정기 만료·일시적 통신 중단만으로 사용자 연결을 임의 해제하지 않으며, 사용자 연결 TTL과 AuthSession은 계속 검사한다.

### 디바이스 등록·재바인딩·QR 관리

1. 향후 관리자 페이지에서 Device와 일회용 등록 코드를 준비한다. Station 연결은 선택이며, 화면 개발 전에는 운영자 CLI/개발 도구로 수행한다. 관리 기능은 별도 관리자 인증·권한으로 보호하고 사용자 닉네임 로그인이나 공개 QR만으로 허용하지 않는다.
2. 디바이스 PWA는 위치 권한을 받아 현재 좌표를 취득한 뒤 등록 요청에 `location`을 포함한다. 등록 API는 위치 형식을 검증하고 코드 해시로 대상을 찾은 뒤 Device 행과 등록 코드 행을 잠가 코드 유효기간·미사용 상태·디바이스 활성 상태를 확인한다. 최초 위치/registeredAt 저장·등록 코드 소비·DeviceCredential 저장을 한 트랜잭션으로 완료하고 디바이스 쿠키를 발급한다. 기존 유효 인증 정보는 일반 등록 요청으로 교체하지 않는다. 위치 오류/저장 실패 시 코드 소비·인증 정보 생성도 남기지 않는다.
3. 최초 등록 성공 응답이 유실되어도 같은 코드로 두 번째 인증 정보를 발급하지 않는다. 쿠키가 전달되었으면 `/api/device-auth/me`로 복원하고, 쿠키도 없으면 운영자가 새 코드를 발급한다. 새 코드 준비 시 기존 미사용 코드는 폐기/만료시키고 성공 시 남은 코드도 무효화한다.
4. 재바인딩은 운영자 명시 작업이다. 위의 잠금 순서로 기존 DeviceCredential 폐기·활성 사용자 연결 종료·새 등록 코드 준비를 처리한다. `deviceId`와 고정 QR은 유지한다. 공개 QR을 스캔하는 것만으로 이 절차를 실행할 수 없다.
5. QR 교체는 이전 토큰 해시 이력 저장·새 토큰·버전 변경을 한 트랜잭션으로 처리한다. 비활성화는 기존 인증 정보를 폐기하고 활성 연결도 종료한다. 정기 인증 갱신과 QR 교체는 서로 독립적이다.

## 6. 사용자 PWA API 계약

공통: JSON, `/api` 경로, 동일 출처 쿠키 인증. 성공 본문은 `{ data: ... }`, 오류는 `{ error: { code, message, fieldErrors?, requestId? } }` 형태로 응답한다. 아래 표의 응답은 `data` 내부를 나타내며 204에는 본문이 없다. 목록의 `data`는 `{ items, nextCursor }`이고 커서는 불투명 문자열이다. 내역은 `createdAt DESC, id DESC` 순서, 기본 페이지 크기는 제안 20개다.

| 메서드·경로 | 입력 | 주요 응답·동작 |
| --- | --- | --- |
| `POST /api/auth/signup` | `{ nickname }` | 201, 세션 쿠키와 `{ user: { id, nickname }, pointBalance, signupBonus: { amount: 5000, transactionId } }` |
| `POST /api/auth/login` | `{ nickname }` | 200, 세션 쿠키와 `{ user: { id, nickname }, pointBalance }`; 추가 지급 없음 |
| `POST /api/auth/logout` | 없음 | 204, 현재 세션 폐기·쿠키 만료 |
| `GET /api/auth/me` | 없음 | `{ user: { id, nickname }, pointBalance }` |
| `GET /api/points` | 없음 | `{ balance, updatedAt }` |
| `GET /api/point-transactions` | `cursor?`, `limit?`, `type?` | 본인 거래 목록; type은 `all`, `earn`, `spend` |
| `GET /api/stations` | 없음 | 시연 자판기 목록·좌표 |
| `GET /api/stations/:id` | 자판기 ID | 자판기 상세·좌표 |
| `GET /api/shop/products` | 없음 | 시연 상품 목록·가격 |
| `POST /api/redemptions` | `{ productId }`, `Idempotency-Key` 헤더 | 201, `{ redemption, coupon, pointBalance, transaction }` |
| `GET /api/redemptions/:id` | 교환 ID | 본인 교환 결과; POST와 같은 구조, `pointBalance`는 조회 시점 현재 잔액 |
| `GET /api/coupons` | `cursor?`, `limit?` | 본인 시연 쿠폰 목록 |
| `GET /api/coupons/:id` | 쿠폰 ID | 본인 시연 쿠폰 상세 |
| `POST /api/device-links/claim` | `{ token }` 고정 QR 코드 | `{ link: { id, deviceId, device: { id, name }, stationId, userId, status, expiresAt, station: { id, name } }, user: { id, nickname }, pointBalance }` |
| `GET /api/device-links/current` | 없음 | `{ link }`; 활성 연결이 없으면 `link: null` |
| `DELETE /api/device-links/current` | `linkId` 쿼리 필수 | 204, 해당 ID·현재 인증 세션이 일치하는 연결만 해제; 종료·미존재·불일치 대상은 변경 없는 204 |

연결 응답의 `expiresAt`은 저장 필드 `linkExpiresAt`의 API 표현이다. `current`의 `link`도 `claim`의 `link`와 같은 구조다. `stationId`·`station`은 Device의 선택 Station 참조에서 구성하고 연결되지 않았으면 모두 null이다. 화면은 그 경우 `device.name`을 사용한다. 새 `deviceId`·`device`가 실제 접속 대상이며 프런트 타입·mock도 이에 맞춰 갱신했다. 현재 `GET /api/usage-records`는 본인 인증 후 빈 목록을 제공하며 상세는 404다. 실제 무게·수거·결제 기록을 임의 생성하지 않는다.

연결 해제는 `DELETE /api/device-links/current?linkId=<표시 중인 link.id>`로 요청한다. 유효한 인증·형식의 요청은 이미 해제됐거나 소유 세션이 일치하지 않아도 변경 없이 204로 응답하여 재시도를 허용하고 타인 연결 존재를 노출하지 않는다. `linkId` 누락·형식 오류는 400, 인증 없음·만료는 401이다. `linkId`를 생략한 채 현재 자판기 점유자를 해제하는 동작은 제공하지 않는다.

`limit`은 1~50 정수만 허용하고 생략 시 20을 적용한다. 범위·형식 오류는 400으로 반환한다. 포인트 목록·쿠폰 목록 모두 같은 페이지 규칙을 사용한다. 구매 결과 경로 `/shop/redemptions/:redemptionId`는 새로고침 후 `GET /api/redemptions/:id`로 복원한다. 다른 사용자의 교환 ID는 404이며, `transaction.balanceAfter`는 거래 시점 잔액이고 최상위 `pointBalance`는 현재 잔액이다. POST의 동일 키 재시도는 최초 성공 응답을 반환하므로 현재 잔액이 필요하면 포인트를 다시 조회한다.

이 절의 사용자 PWA API는 가입·로그인·자판기 목록·상세·상품 목록을 제외하면 사용자 로그인 필요를 기본값으로 한다. 디바이스 PWA API는 다음 절의 별도 인증을 따른다. 요청에서 `userId`, 닉네임, 잔액, 상품 가격을 받아 사용자를 판별하거나 포인트를 계산하지 않는다. 로그아웃은 이미 종료된 세션에도 204로 처리할 수 있다.

| 상황 | HTTP·코드 | 프런트 처리 |
| --- | --- | --- |
| 닉네임 형식 오류 | 400 `NICKNAME_INVALID` | 입력란 오류 표시 |
| 닉네임 중복 / 미가입 로그인 | 409 `NICKNAME_TAKEN` / 404 `USER_NOT_FOUND` | 로그인 또는 가입 안내 |
| 인증 없음·만료 | 401 `UNAUTHENTICATED` | 사용자 캐시 비움. 공개 화면은 비로그인 유지, 보호 화면·동작만 로그인 이동 |
| 잔액 부족 | 409 `INSUFFICIENT_POINTS` | 현재 잔액 재조회, 교환 차단 |
| 상품 품절·가격 오류 | 409 `PRODUCT_UNAVAILABLE` | 상품 목록 재조회, 교환 차단 |
| 동일 키 처리 중 | 409 `REQUEST_IN_PROGRESS` | 중복 제출 유지 차단, 같은 키로 재시도 |
| 동일 키 다른 상품 | 409 `IDEMPOTENCY_CONFLICT` | 기존 시도 복구 또는 새 교환 시작 |
| 고정 QR 형식 오류·없는 코드 | 400 `QR_INVALID` | 올바른 디바이스 QR 스캔 안내 |
| 운영자가 교체한 이전 QR | 410 `QR_REVOKED` | 디바이스에 현재 표시된 QR 재스캔 안내 |
| 디바이스에 다른 연결이 유효함 | 409 `DEVICE_IN_USE` | 사용 중 안내·명시적 재시도. 점유자 정보는 반환하지 않음 |
| 대상 디바이스 등록 전·비활성화·연결 불가 | 409 `DEVICE_UNAVAILABLE` | 사용 불가 안내·목록 복귀 |
| 기존 활성 연결 | 409 `ACTIVE_LINK_EXISTS` | 기존 연결 표시·해제 안내 |
| 타인 쿠폰·없는 자원 | 404 `NOT_FOUND` | 접근 불가·목록 복귀 |

고정 QR 계약에서는 `QR_EXPIRED`·`QR_ALREADY_CLAIMED`를 사용하지 않는다. 사용자 연결이 만료되어도 고정 QR은 유효하다. 등록 코드 만료와 디바이스 인증 만료는 별도의 오류로 처리한다.

## 7. 디바이스 PWA API 계약

일반 사용자 AuthSession과 별도의 DeviceCredential 쿠키로 인증한다. 모든 성공/실패 JSON 봉투는 사용자 API와 같다. 디바이스 쿠키는 사용자 API 인증에 사용할 수 없고 사용자 쿠키는 디바이스 조회 권한을 주지 않는다. 사용자 로그아웃은 디바이스 등록 쿠키를 삭제하지 않는다.

| 메서드·경로 | 인증·입력 | `data` 내부 응답 |
| --- | --- | --- |
| `POST /api/device-auth/register` | `{ enrollmentCode, location: { latitude, longitude, accuracyMeters?, capturedAt }, deviceInfo? }` | 201, `{ device, qr: { token, url } }` 및 별도 디바이스 쿠키. 위치 검증·최초 저장 포함 |
| `GET /api/device-auth/me` | 유효한 디바이스 쿠키 | 200, `{ device, qr: { token, url } }` |
| `GET /api/device/connection` | 유효한 디바이스 쿠키 | 200, `{ device, link: null }` 또는 아래 현재 연결 |

이 절의 `device`는 `{ id, stationId, name, status, location: { latitude, longitude, accuracyMeters, capturedAt, updatedAt, source }, isMapVisible }`다. `stationId`는 null 가능하며 성공한 등록/me 조회의 location은 존재한다. QR URL은 사용자 PWA의 출처를 포함한 `/connect?token=...` 절대 URL로 구성한다.

현재 연결이 있으면 `link`는 `{ id, status: 'LINKED', linkedAt, expiresAt, user: { id, nickname }, pointBalance }`다. 디바이스 요청의 임의 `deviceId`·사용자 ID로 대상을 고르지 않으며 인증된 자신의 연결만 조회한다. 유효한 사용자 연결이 없거나 만료되었으면 `link: null`이고 이전 사용자의 정보는 포함하지 않는다.

디바이스 인증 없음/만료/폐기는 `401 DEVICE_UNAUTHENTICATED`, 유효한 인증의 비활성 Device는 `403 DEVICE_DISABLED`로 처리한다. 비활성화 시 인증도 폐기하므로 이후 기존 쿠키는 401일 수 있다. 등록 코드 형식·존재 오류는 `400 ENROLLMENT_INVALID`, 만료는 `410 ENROLLMENT_EXPIRED`, 재사용은 `409 ENROLLMENT_ALREADY_USED`, 기존 인증 교체 시도는 `409 DEVICE_ALREADY_REGISTERED`다. 코드 검증에는 요청 횟수 제한을 적용한다.

등록 위치 누락은 `400 DEVICE_LOCATION_REQUIRED`, 범위·숫자·정확도·시각 형식 오류는 `400 DEVICE_LOCATION_INVALID`다. 위치 취득은 HTTPS와 기기 브라우저의 위치 권한이 필요하다. 권한 거절·시간 초과·위치 미취득이면 등록을 완료하지 않고 재시도하도록 하며 임의 샘플 좌표를 보내지 않는다. 위치의 허용 신선도·정확도 임계값은 구현 설정으로 추후 정한다.

초기 상태 갱신은 전경 화면에서 3~5초 간격 조회를 구현 기본안으로 한다. SSE/WebSocket·하트비트 기반 온라인 판정은 후속 선택 사항이며 이번 연결 허용 조건에 임의로 추가하지 않는다. 디바이스 조회는 매번 현재 포인트를 반환한다. 디바이스 API는 `Cache-Control: no-store`와 Service Worker 캐시 제외를 적용하고 오프라인에서 개인정보나 연결 성공을 캐시로 복원하지 않는다.

## 8. 사용자 지도·관리자 연동

| 메서드·경로 | 인증 | 동작 |
| --- | --- | --- |
| `GET /api/devices` | 공개 | 등록 완료·활성·지도 공개·유효 위치인 디바이스 목록. `{ items, nextCursor }` 페이지 규칙 적용 |
| `GET /api/devices/:id` | 공개 | 같은 공개 조건을 만족하는 디바이스 상세. 미등록/비공개/없는 ID는 404 `NOT_FOUND` |

공개 Device DTO는 `{ id, stationId, name, status, location: { latitude, longitude, accuracyMeters, capturedAt, updatedAt, source } }`다. 공개 지도 응답에는 QR 코드·점유 사용자 정보·인증 정보·deviceInfo를 넣지 않는다. 목록 조회에도 기존 limit 1~50/기본 20·불투명 cursor 규칙을 적용한다. 프런트는 지도 범위에서 필요한 페이지를 이어 받아 표시하고 첫 20개를 전체 디바이스로 간주하지 않는다.

사용자 지도·목록·디바이스 상세는 이 API의 **Device 위치**를 기준으로 한다. 기존 `/api/stations`는 시연/위치 그룹 조회로 유지하며 등록 디바이스의 위치 소스로 쓰지 않는다. 공개 대상이 없으면 빈 목록이다. 등록된 디바이스가 없을 때 운영 지도에 임의 샘플 위치를 섞지 않는다. 사용자 현재 GPS와 경로 계산은 별도 프런트 기능이다.

관리자가 위치를 보정하면 서버가 저장한 새 좌표를 다음 공개 조회에 반영한다. 지도 숨김·비활성화는 다음 조회에서 해당 마커를 제거한다. 지도 응답도 `Cache-Control: no-store`로 제공하고 Service Worker 캐시에서 제외하여 이전 관리 상태를 계속 표시하지 않게 한다. 클라이언트는 새 목록을 반영할 때 사라진 Device 마커도 제거한다. 현재 온라인 여부를 추정하거나 이동 경로를 추적하는 기능은 추가하지 않는다.

관리자 페이지는 후속 구현이다. 별도 관리자 인증·권한, 목록/상세, 위치/활성/공개 상태 관리, 등록 코드 발급·재바인딩, QR 생성·다운로드·명시적 교체를 [관리자 페이지 명세](./admin-page-spec.md)에 정리한다. 초기 CLI와 향후 관리 API는 같은 DB 처리·잠금·QR 규칙을 공유한다.

## 9. 구현·연동 확인 항목

- 신규 가입 → 5,000P → 로그아웃 → 재로그인 후 잔액·원장이 유지되고 가입 지급이 1회인지 확인한다.
- 닉네임 중복·정규화·미가입 로그인 결과를 프런트 목업과 실제 서버가 동일하게 처리한다.
- 상품 교환 성공·잔액 부족·연속 클릭·응답 유실 후 재시도에서 잔액·원장·쿠폰이 일치하는지 확인한다.
- 디바이스 최초 등록·새로고침·PWA 재실행 후 같은 `deviceId`·고정 QR로 복원되는지 확인한다. 저장 데이터 삭제 시 운영자 재바인딩 후에도 기존 ID·QR이 유지되고 이전 인증은 실패해야 한다.
- 고정 QR의 정상·잘못된 코드·교체된 코드·비활성 디바이스·사용 중 응답을 확인한다. QR은 사용자 연결마다 소비되거나 시간만 지나서 만료되지 않아야 한다.
- A가 한 Device에 연결된 동안 B가 동일 고정 QR로 접속해도 `DEVICE_IN_USE`이며 A의 연결이 유지되는지 확인한다. 같은 계정의 다른 인증 세션도 거절해야 한다.
- A·B가 동일 Device QR로 동시에 연결하면 Express 프로세스가 달라도 성공 1건·점유 1건만 생기고 나머지는 차단되는지 확인한다. 서로 다른 Device는 같은 Station 소속이어도 독립적으로 연결 가능해야 한다.
- A의 명시적 해제·로그아웃·서버 만료 후 **동일한 고정 QR**로 B가 연결할 수 있는지, 만료 정리와 신규 요청이 겹쳐도 디바이스 점유가 1개인지 확인한다.
- B가 연결된 뒤 도착한 A의 지연된 해제·만료 정리가 `activeLinkId`·`authSessionId` 불일치로 B에게 영향을 주지 않는지 확인한다.
- 세션 만료·오프라인·서버 오류 때 이전 사용자 정보나 확정되지 않은 포인트를 완료 상태로 표시하지 않는다.
- 사용자와 디바이스 쿠키의 권한을 섞지 않는다. 공개 QR·닉네임 로그인·임의 deviceId만으로 디바이스 등록 교체나 다른 기기의 사용자 정보 조회가 되지 않아야 한다.
- QR 교체 후 구 QR은 410이고 기존 연결은 유지되어야 한다. Device 비활성화/재바인딩은 연결을 종료하며 지연 요청이 새 연결을 건드리지 않아야 한다.
- 디바이스 화면은 자신의 현재 연결 사용자 닉네임·최신 잔액만 표시한다. 사용자 로그아웃·만료 후 이전 정보가 남지 않아야 한다.
- 상품 미등록 시 빈 목록, 추후 카탈로그 입력 후 실제 서버 가격 적용을 확인한다. 검수용 500P 같은 fixture가 출시 데이터로 자동 주입되지 않아야 한다.
- 조정 가능한 닉네임 세부 규칙·사용자/디바이스 인증 기간·연결 TTL·등록 코드 설정은 실제 적용값에 맞춰 양쪽 PWA 명세와 함께 갱신한다.
- 등록 위치가 사용자 지도에 동일한 Device ID의 마커로 표시되고 사용자 자신의 GPS와 섞이지 않아야 한다. 위치 누락·권한 실패·범위 오류에서는 등록 코드 소비나 부분 인증이 남지 않아야 한다.
- Station 연결이 없는 디바이스도 등록·공개 지도·QR 연결이 가능하고, 프런트는 null Station을 정상 처리해야 한다.
- 향후 관리자의 위치 보정·지도 숨김·비활성화가 다음 지도 조회에 반영되고 기존 마커가 제거되어야 한다. 지도 숨김만으로 기존 연결이 끊어지면 안 된다.
- 관리자가 같은 QR을 반복 생성/다운로드해도 토큰·버전은 유지되어야 하며 명시적 QR 교체만 이전 코드를 폐기해야 한다. 관리자 기능을 사용자 닉네임이나 디바이스 쿠키만으로 실행할 수 없어야 한다.

## 기술 참고

- [PostgreSQL: Row-level Locks](https://www.postgresql.org/docs/current/explicit-locking.html#LOCKING-ROWS)
- [PostgreSQL: Constraints](https://www.postgresql.org/docs/current/ddl-constraints.html)
- [MDN: Using HTTP cookies](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Cookies)
- [MDN: Storage quotas and eviction criteria](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria)
- [MDN: Geolocation.getCurrentPosition](https://developer.mozilla.org/en-US/docs/Web/API/Geolocation/getCurrentPosition)
