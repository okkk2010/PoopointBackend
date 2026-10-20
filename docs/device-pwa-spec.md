# POOPOINT 기기 PWA 명세

작성일: 2026-10-18 · 대상: 자판기 역할을 하는 스마트폰 PWA · 상태: 별도 디바이스 앱·서버 API 구현

서버는 **Node.js + Express + PostgreSQL**을 사용한다. 이 문서는 등록한 스마트폰을 기기로 기억하고, 기기별 고정 QR로 사용자 한 명을 연결하는 계약을 정의한다. 등록·복원·위치·QR 연결 API와 별도 `PoopointDevice` 프로젝트의 디바이스 PWA를 구현했다. 개발 주소는 `http://127.0.0.1:5174/`이며 사용자 PWA는 `http://127.0.0.1:5173/`이다. 디바이스 UI는 자체 루트(`/`)에서 실행하고 API 경로 `/api/device-auth/*`, `/api/device/connection`은 유지한다. 사용자 가입·로그인은 기존 닉네임 인증을 유지하며, 상품 가격·개수·이미지는 추후 정한다. 실제 휴대폰의 위치·카메라 권한과 설치 검수는 별도로 수행한다.

기기는 등록할 때 취득한 자신의 위치를 서버에 전송하고, 서버가 저장한 기기 좌표를 사용자 앱 지도에 표시한다. 등록 기기·위치·QR을 관리하는 [관리자 페이지](./admin-page-spec.md)는 별도 [PoopointDashboard](../../PoopointDashboard/README.md)에 구현했으며 Backend의 `/api/admin`을 사용한다. 운영자 CLI도 같은 기기 서비스 처리 규칙을 공유한다.

기기 프로젝트의 실행·빌드·PWA 설치 안내는 [PoopointDevice README](../../PoopointDevice/README.md)를 따른다. 두 앱은 각각 자신의 출처에서 `/api`를 같은 Backend로 프록시한다. 배포 시 각 앱의 HTTPS 출처를 `ALLOWED_ORIGINS`에 등록하며, `PUBLIC_APP_ORIGIN`은 QR을 스캔한 사용자가 여는 **사용자 앱** 출처로 유지한다. 배포·쿠키 설정은 [Backend README](../README.md)에 정리한다.

## 1. 역할과 데이터 모델

| 역할 | 책임 |
| --- | --- |
| 사용자 PWA | 닉네임 가입·로그인, 공개 등록 기기를 지도에 표시, 기기 QR 접속, 연결 상태 표시·해제 |
| 기기 PWA | 위치 권한을 받아 현재 위치와 등록코드 전송, 고정 QR 표시, 현재 연결 사용자의 닉네임·현재 포인트 표시 |
| 서버 | 사용자·기기 인증 분리, 기기 ID·위치·QR 보존, 지도 공개 조건·기기 점유·만료·조회 권한 검사 |
| 별도 관리자 대시보드 | 등록 기기 목록·상세, 이름·위치·활성·지도 공개 여부, 등록코드·재바인딩·QR 관리 |
| 운영자 CLI·관리도구 | 관리자 API와 같은 서비스 규칙으로 등록 준비·재바인딩·비활성화·좌표 보정·QR 관리 |

`Station`은 위치·자판기 메타정보를 묶는 보조 모델이고, `Device`는 등록한 스마트폰 PWA이다. `stationId`는 nullable 보조 외래키이므로 Station을 사전 준비하지 않아도 Device가 자신의 위치를 가질 수 있다. 하나의 Station에 여러 Device를 둘 수 있으며 **활성 연결 제한의 기준은 `deviceId`**이다. 사용자 앱 지도의 기기 마커는 Station 시드가 아니라 공개 Device 좌표를 사용한다. 같은 Station의 다른 Device도 각각 한 명을 연결할 수 있다. 이번 범위에 실제 배출·자판기 구동·실결제·외부 쿠폰 발급은 포함하지 않는다.

### Device

| 필드 | 규칙 |
| --- | --- |
| `id` | 서버가 발급하는 UUID, 등록 후 유지하는 `deviceId` |
| `stationId` | nullable Station 보조 외래키 |
| `name` | 기기 표시 이름 |
| `status` | `ACTIVE` 또는 `DISABLED` |
| `latitude`, `longitude` | 등록 전 null, 등록 완료 시 필수인 기기 좌표 |
| `locationAccuracyMeters` | 위치 정확도(m), nullable |
| `locationCapturedAt` | 위치를 취득한 UTC 시각, 위치 저장 시 필수 |
| `locationUpdatedAt` | 공개 위치를 저장·보정한 서버 UTC 시각 |
| `locationSource` | 위치 출처 `DEVICE` 또는 `ADMIN`, 등록 전 위치가 없으면 null |
| `registeredAt` | 최초 등록 성공 서버 UTC 시각, 등록 전 null, 재바인딩 시 유지 |
| `isMapVisible` | 지도 공개 설정, boolean, 기본 true |
| `qrToken` | 서버가 초기 발급하는 필수·고유 공개 랜덤 문자열, 기기별 고정 QR의 식별 토큰 |
| `qrVersion` | QR 교체 때 증가하는 버전 |
| `createdAt`, `updatedAt` | UTC 시각 |

좌표는 서버가 보관하는 최신 등록 위치 스냅샷이다. 등록 이후의 실시간 이동 추적은 제공하지 않는다. 관리자는 명시적인 위치 보정 작업으로 공개 좌표를 바꿀 수 있으며 이때 `locationSource`는 `ADMIN`, `locationUpdatedAt`은 서버 시각으로 기록한다. 재바인딩 요청의 현재 위치로 기존 공개 좌표를 자동 덮어쓰지 않는다.

### 인증·등록·연결

| 모델 | 필드와 제약 |
| --- | --- |
| `DeviceCredential` | `id`, `deviceId` FK, `tokenHash` 고유, `createdAt`, `expiresAt`, `revokedAt` 선택, `deviceInfo` 선택 JSONB |
| `DeviceEnrollment` | `id`, `deviceId` FK, `codeHash` 고유, `createdAt`, `expiresAt`, `usedAt` 선택 |
| `DeviceQrRevocation` | `tokenHash` 기본키, `deviceId` FK, `qrVersion`, `revokedAt` |
| `DeviceLinkSession` | `id`, `deviceId` FK, `userId` FK, `authSessionId` FK, `status`, `linkedAt`, `linkExpiresAt`, `releasedAt` 선택 |
| `DeviceOccupancy` | `deviceId` 기본키·FK, `activeLinkId` 고유·DeviceLinkSession FK |

연결 `status`는 `LINKED`, `EXPIRED`, `RELEASED`만 사용한다. 고정 QR을 표현하기 위한 `PENDING` 연결이나 일회용 `claimTokenHash`는 만들지 않는다. 등록코드·디바이스 인증 비밀은 해시로 저장하며 원문을 DB나 응답 JSON에 보관하지 않는다. QR은 공개 식별자이므로 인증 비밀과 별도로 관리한다. 시간은 UTC ISO 8601로 전송하고 화면에서 `Asia/Seoul`로 표시한다.

DeviceCredential에는 `deviceId`에 대한 `WHERE revokedAt IS NULL` 부분 고유 인덱스를 두어 기기당 폐기되지 않은 credential을 하나만 허용한다. 만료된 credential도 이 제약에 포함되므로 재발급 전에 기존 credential을 먼저 폐기한다. 등록코드 준비·등록·갱신·재바인딩은 해당 Device 행을 잠가 이 규칙을 지킨다.

## 2. 등록과 복원

### 최초 등록

1. 운영자가 별도 관리자 대시보드 또는 CLI에서 Device를 준비하고, 해당 Device용 짧은 일회용 enrollment code를 발급한다. Station 연결은 선택이다. 새 코드 준비 시 기존 미사용 코드는 폐기·만료시킨다. 공개 PWA에 기기 임의 생성 권한을 주지 않는다.
2. 기기 PWA가 HTTPS 환경에서 위치 권한을 요청하고 `navigator.geolocation.getCurrentPosition()`으로 현재 좌표·정확도·취득 시각을 얻는다. 권한 거부·위치 취득 실패·시간초과이면 등록을 중단하고 권한 설정·재시도를 안내한다. 실패 좌표를 `0,0`이나 샘플값으로 대체하지 않는다.
3. 위치 취득에 성공하면 `POST /api/device-auth/register`로 `{ enrollmentCode, location: { latitude, longitude, accuracyMeters?, capturedAt }, deviceInfo? }`를 전송한다. `location`은 필수이며 `deviceId`나 `stationId`를 클라이언트가 임의 지정하여 바인딩하지 않는다.
4. 서버가 위치 형식·범위를 검증하고, 코드 해시로 대상을 찾아 Device 행과 등록코드 행을 잠근 뒤 코드의 만료·미사용 상태와 기기 활성 상태를 검사한다. 코드 검증에는 요청 횟수 제한을 적용한다. 위치 유효성 실패·권한 실패에서는 등록코드를 소비하거나 credential을 부분 발급하지 않는다.
5. 최초 등록은 **위치 저장·registeredAt 설정·DeviceCredential 생성·코드 소비·남은 코드 무효화**를 같은 PostgreSQL 트랜잭션에서 처리한다. 위치 출처는 `DEVICE`, `locationUpdatedAt`·`registeredAt`은 서버 시각이다. 동시 등록 시 한 요청만 성공하게 하며 중간 실패는 전부 롤백한다.
6. 성공하면 서버가 별도 디바이스 인증 쿠키를 발급하고, 저장된 Device·위치와 QR을 반환한다. 쿠키 원문은 고엔트로피 랜덤 값이며 DB에는 해시만 남긴다. 기기의 등록 API와 조회 API는 관리자 UI와 독립적으로 동작한다.
7. 기존에 등록된 Device의 credential을 공개 등록 요청으로 교체하지 않는다. 재등록이 필요하면 운영자 재바인딩 절차로 기존 credential을 폐기하고 새 등록코드를 준비한다.
8. 성공 응답이 유실됐을 때 디바이스 쿠키가 전달됐다면 `GET /api/device-auth/me`로 복원한다. 쿠키도 없다면 운영자가 새 코드를 준비한다. 사용한 코드를 다시 제출해 새 credential을 발급하거나 기존 credential을 교체하지 않는다.

MDN은 `getCurrentPosition()`이 기기의 현재 위치를 얻는 메서드이며 보안 컨텍스트와 명시적 사용자 권한이 필요하다고 설명한다. 위치 정확도는 m 단위로 전달한다. 위치 취득의 대기 시간·허용 캐시 나이는 등록 화면에서 설정하며 구체 값은 구현 전에 정한다. [MDN: Geolocation.getCurrentPosition()](https://developer.mozilla.org/en-US/docs/Web/API/Geolocation/getCurrentPosition)

### 위치 입력 검증

| 입력 | 서버 검증 |
| --- | --- |
| `location` | 필수 객체, 누락 시 400 `DEVICE_LOCATION_REQUIRED` |
| `latitude` | 유한 숫자, -90~90 |
| `longitude` | 유한 숫자, -180~180 |
| `accuracyMeters` | 생략 가능, 제공하면 0 이상인 유한 숫자, 생략 시 저장값 null |
| `capturedAt` | 필수인 유효 UTC ISO 8601 시각 |

잘못된 위치 값은 400 `DEVICE_LOCATION_INVALID`이다. 좌표·정확도에는 NaN·Infinity·문자열을 허용하지 않는다. 위치 신선도·허용 위치 오차·취득 제한시간의 구체 임계값은 미결정이다. 위치는 등록 시 서버가 검증하는 입력이며 인증·하드웨어 고유성·실물 근접의 증명으로 사용하지 않는다.

`deviceInfo`의 브라우저·OS·모델 설명은 선택적인 운영 참고값이며 해당 DeviceCredential에 종속된 JSONB로 저장한다. 인증·유일성 판정·deviceId 생성 기준으로 사용하지 않는다. 일반 PWA에서 IMEI·MAC 등 하드웨어 영구 ID를 얻는 것을 설계 전제로 삼지 않는다.

### 디바이스 인증 쿠키

- 사용자 인증 쿠키와 이름·검증 대상·폐기 처리를 분리한다.
- `HttpOnly; Secure; SameSite=Lax; Path=/api`를 사용하고, `Max-Age` 또는 `Expires`로 영속 쿠키를 발급한다. 수명은 서버 설정으로 정하고 DeviceCredential의 `expiresAt`과 맞춘다.
- 쿠키에 deviceId·닉네임·포인트를 신뢰 가능한 인증 정보처럼 넣지 않는다. 불투명 credential을 서버에서 조회하여 Device를 판별한다.
- JavaScript·localStorage·IndexedDB에서 디바이스 인증 비밀을 읽거나 저장하지 않는다. `Path=/api`는 전송 경로 설정이며, 기기 API의 권한 검사를 대신하지 않는다.
- 사용자 로그아웃은 사용자 세션·해당 사용자 연결을 종료한다. 디바이스 인증 쿠키를 지우거나 기기 등록을 해제하지 않는다.

MDN은 `Max-Age`·`Expires`가 있는 쿠키의 수명, `HttpOnly`의 JavaScript 접근 제한, `Secure`의 HTTPS 전송, `Path`의 전송 범위를 설명한다. 이 프로젝트의 영속 쿠키는 이 기능을 이용해 동일 브라우저의 기기 인증을 복원한다. [MDN: Using HTTP cookies](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Cookies)

### 새로고침·재실행과 복구 한계

기기 PWA는 시작·새로고침 시 `GET /api/device-auth/me`를 호출한다. 유효한 쿠키가 있으면 서버의 기존 `deviceId`와 고정 QR을 복원한다. 프런트의 저장된 deviceId 문자열만으로 등록 완료를 판정하지 않는다.

PWA 재설치, 사이트 데이터·쿠키 삭제, 다른 브라우저·브라우저 프로필에서는 동일 기기 자동 식별을 보장하지 않는다. 브라우저 저장소는 출처별로 관리되고 사용자가 삭제할 수 있으며, 일부 저장 방식은 브라우저가 회수할 수 있다. 따라서 로컬 저장값을 영구 기기 신원으로 삼지 않는다. [MDN: Storage quotas and eviction criteria](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria)

등록 정보가 사라졌다면 운영자가 기존 Device를 확인하여 **재바인딩**한다. 운영자 작업에서 기존 credential 폐기, 해당 기기의 활성 사용자 연결 종료, 새 enrollment code 준비를 처리한다. 새 브라우저의 재등록 요청도 현재 위치를 필수 전송하고 검증하지만, **기존 deviceId·QR·최초 registeredAt·공개 위치는 유지**한다. 관리자 보정 좌표도 자동 덮어쓰지 않는다. 공개 위치를 바꿀 필요가 있으면 운영자가 명시적인 위치 보정 작업을 수행한다.

유효 credential의 정상적인 주기 교체도 deviceId·QR을 바꾸지 않으며, 그 자체로 사용자 연결을 종료하지 않는다. 교체 방식·주기는 구현 전 설정으로 정한다. 별도 관리자 화면과 권한·등록·복구 작업은 [관리자 페이지 명세](./admin-page-spec.md)를 따른다.

## 3. 디바이스별 고정 QR

QR의 내용은 사용자 PWA의 다음 URL이다. `qr.url` 응답은 배포된 사용자 PWA 출처를 포함하는 절대 URL로 구성한다.

```text
/connect?token=<Device.qrToken>
```

- QR 토큰은 해당 Device를 찾는 공개 랜덤 문자열이다. 디바이스 인증 credential, 사용자 인증 쿠키, 닉네임, 잔액을 넣지 않는다.
- QR을 스캔하거나 연결이 끝나도 토큰을 소비·만료 처리하지 않는다. 동일 QR을 다음 사용자도 재사용한다.
- 사용자 연결 TTL은 QR의 유효 기간이 아니다. 연결이 해제·만료되면 같은 QR로 새 연결을 시작할 수 있다.
- QR을 가진 것만으로 기기의 현재 사용자·잔액 조회 권한을 얻지 않는다. 기기 조회 API는 디바이스 인증 쿠키로만 자기 Device를 판별한다.
- 관리자 페이지의 QR 생성·표시·다운로드는 기본적으로 기존 `qrToken`으로 같은 QR 이미지를 렌더링하는 동작이다. 반복 생성·다운로드로 토큰이나 qrVersion을 바꾸지 않는다. qrToken의 초기 발급은 서버가 담당한다.
- 기존 QR을 바꾸려면 운영자가 명시적으로 교체 작업을 수행한다. Device 행 잠금 트랜잭션 안에서 이전 토큰의 해시·기기·버전·폐기 시점을 `DeviceQrRevocation`에 기록하고, 새 `qrToken`을 저장하며 `qrVersion`을 증가시킨다. 새 토큰은 현재 토큰·폐기 토큰 이력과 충돌하지 않도록 생성한다. 이전 QR은 즉시 무효이며, 현재 활성 연결은 유지한다.
- 토큰 조회는 현재 `Device.qrToken`을 우선 확인한다. 현재 토큰이 없고 해시가 `DeviceQrRevocation`에 존재하면 `QR_REVOKED`를 반환한다. 둘 다 없으면 `QR_INVALID`이다. 폐기 토큰 원문은 저장하지 않는다.
- Device를 `DISABLED`로 전환하면 해당 기기의 기존 credential을 폐기하고 활성 연결도 종료한다. QR 교체와 비활성화는 서로 다른 운영 작업이다.

고정 QR 계약에서는 기존 일회용 QR의 `QR_EXPIRED`, `QR_ALREADY_CLAIMED` 오류와 새 QR 발급 요구를 제거한다.

## 4. 연결 수명과 동시성

### 연결·재시도·종료

사용자는 닉네임 인증 후 `POST /api/device-links/claim`에 `{ token }`을 제출한다. 서버는 QR로 Device를 찾고 사용자 인증 세션에서 userId·authSessionId를 얻는다. 활성 연결이 없으면 연결을 만들고 해당 Device의 점유를 저장한다.

- **Device 한 대당 유효한 활성 사용자 연결은 최대 1개**이다.
- 같은 인증 세션이 같은 Device의 활성 연결을 재시도하면 기존 연결 결과를 반환한다. QR 재시도로 TTL을 자동 연장하지 않는다.
- 다른 사용자 또는 같은 계정의 다른 인증 세션이 점유 중인 Device를 요청하면 `409 DEVICE_IN_USE`이다. 기존 연결을 교체하지 않고 점유자의 개인정보도 반환하지 않는다.
- 사용자당 활성 연결 1개는 구현 기본안이다. 채택하면 잠근 User를 기준으로 서로 다른 Device에 대한 동시 연결도 검사하고, 기존 다른 Device 연결은 `409 ACTIVE_LINK_EXISTS`로 안내한다. User 행 잠금 자체는 이 정책의 채택 여부와 무관하게 AuthSession 상태 전이와의 경쟁을 직렬화하기 위해 적용한다.
- 사용자 명시적 해제·로그아웃·인증 만료·사용자 쿠키 교체·연결 TTL 만료에 따라 해당 연결을 종료한다. 기기 비활성화·운영자 재바인딩도 해당 기기의 연결을 종료한다.
- 브라우저 종료·탭 이동·폴링 중단·응답 유실만으로 종료를 추정하지 않는다. 대기열·자동 재접속은 제공하지 않는다.
- 해제·만료 후 다음 사용자는 같은 고정 QR을 다시 스캔하여 연결할 수 있다.

사용자 연결 TTL은 **10분을 제안**하며 아직 확정값이 아니다. 실제 유효성은 `linkExpiresAt`과 참조 AuthSession의 만료·폐기를 모두 검사한다. 유효하지 않은 연결은 조회에서 즉시 제외하고, 정리 작업이 늦어도 기기에 이전 사용자 정보가 반환되지 않게 한다. 정상 credential 주기 교체와 QR 교체는 기존 연결의 유효성 조건을 바꾸지 않는다.

디바이스 credential의 정기 만료만으로 사용자 연결을 임의 종료하지 않는다. 기기는 재인증 전까지 현재 연결을 조회하지 못하지만, 서버는 사용자 연결 TTL·AuthSession을 계속 검사한다. 운영자 재바인딩·비활성화에 따른 명시적인 연결 종료는 별도 처리한다.

### PostgreSQL 트랜잭션 규칙

1. QR 형식과 존재를 확인해 대상 Device를 찾는다. 트랜잭션 안에서 **해당 Device 행을 `SELECT ... FOR UPDATE`로 잠근 뒤** QR의 현재 토큰·버전과 Device의 등록 완료·활성 상태를 다시 검사한다. 등록 전 예약 Device는 `409 DEVICE_UNAVAILABLE`로 거절한다.
2. 연결 생성·해제·로그아웃·인증 교체·만료 정리·기기 비활성화·재바인딩 등 모든 관련 전이는 **대상 Device 행(ID 오름차순) → User 행 → 인증·연결·점유 행** 순서로 잠금을 획득한다. User 잠금은 사용자당 연결 개수 정책과 무관하게 AuthSession 경쟁을 직렬화하기 위해 적용한다. 다른 Device의 기존 연결을 정리할 필요가 있으면 해당 Device도 먼저 잠근다. 잠글 대상이 재조회 중 달라지면 트랜잭션을 재시작하며, User를 잠근 뒤 Device 잠금을 추가하지 않는다.
3. 잠금 안에서 기존 연결의 TTL·사용자 인증 유효성을 확인한다. 만료됐다면 연결을 `EXPIRED`로 바꾸고, `activeLinkId`가 그 연결과 일치할 때만 점유 행을 제거한다.
4. 유효한 점유가 있으면 같은 인증 세션·같은 현재 Device의 재시도만 기존 결과를 반환한다. 나머지는 `DEVICE_IN_USE`로 종료한다.
5. 점유가 없다면 연결 생성과 DeviceOccupancy 삽입을 같은 트랜잭션으로 커밋한다. `DeviceOccupancy.deviceId` 기본키와 `activeLinkId` 고유 제약을 함께 사용한다. 서버 프로세스 메모리 잠금이나 사전 조회 후 별도 저장만으로 보장하지 않는다.
6. 명시적 해제는 클라이언트가 표시 중인 `linkId`와 요청 `authSessionId`가 모두 일치할 때만 실행한다. 로그아웃·만료 정리도 종료 대상의 `activeLinkId`·`authSessionId`를 다시 확인한다. A의 지연된 해제·정리가 이후 B의 점유를 제거할 수 없다.
7. 운영자 비활성화·재바인딩과 사용자 claim이 경쟁해도 같은 잠금 순서로 직렬화한다. 조회도 인증·연결 유효성을 서버 시간으로 검사하며, 정리 배치 실행을 기다리지 않는다.

점유는 Station별이 아닌 Device별이다. Station 행 잠금이나 StationOccupancy를 이 계약의 점유 보장 수단으로 사용하지 않는다.

## 5. API 계약

기본은 동일 출처 HTTPS, JSON, `/api` 경로이다. 성공 본문은 `{ data: ... }`, 오류는 `{ error: { code, message, fieldErrors?, requestId? } }`이며 아래 응답은 `data` 내부이다. 204에는 본문이 없다. 사용자 쿠키와 디바이스 쿠키가 함께 전송돼도 API별 인증 주체를 구분한다. 변경 요청의 동일 출처를 검증한다.

### 기기 PWA API

| 메서드·경로 | 입력·인증 | 응답·동작 |
| --- | --- | --- |
| `POST /api/device-auth/register` | `{ enrollmentCode, location: { latitude, longitude, accuracyMeters?, capturedAt }, deviceInfo? }`; 위치와 운영자 발급 일회용 코드 필수 | 201, `{ device, qr: { token, url } }`와 디바이스 쿠키 발급; device 구조는 아래 공통 DTO |
| `GET /api/device-auth/me` | 디바이스 쿠키 | 200, 등록 응답과 같은 `{ device, qr }`; 시작·새로고침 복원 |
| `GET /api/device/connection` | 디바이스 쿠키 | 200, 아래 현재 연결 구조; 자기 Device만 조회 |

세 API의 `device` 공통 DTO는 `{ id, stationId, name, status, location: { latitude, longitude, accuracyMeters, capturedAt, updatedAt, source }, isMapVisible }`이다. `stationId`는 null일 수 있다. `location`은 Device의 좌표·위치 메타 필드에서 구성하고 `accuracyMeters`는 저장값 `locationAccuracyMeters`를 표현한다. `updatedAt`은 위치 저장 서버 시각이며 기기 자체의 `updatedAt`과 구분한다. canonical 위치가 없는 등록 전 관리 응답에서만 `location: null`이 가능하다. 등록 성공·me·인증된 connection 응답은 항상 위치 객체를 제공한다.

`GET /api/device/connection`은 경로·쿼리·본문에서 임의의 deviceId를 받아 다른 기기를 조회하지 않는다. 응답의 pointBalance는 연결 시점 복사본이 아니라 **조회 시점의 서버 현재 잔액**이다.

```json
{
  "data": {
    "device": {
      "id": "<device UUID>",
      "stationId": null,
      "name": "시연 기기 1",
      "status": "ACTIVE",
      "location": {
        "latitude": 37.5665,
        "longitude": 126.978,
        "accuracyMeters": 12,
        "capturedAt": "2026-10-18T02:50:00Z",
        "updatedAt": "2026-10-18T02:50:01Z",
        "source": "DEVICE"
      },
      "isMapVisible": true
    },
    "link": {
      "id": "<link ID>",
      "status": "LINKED",
      "linkedAt": "2026-10-18T03:00:00Z",
      "expiresAt": "2026-10-18T03:10:00Z",
      "user": { "id": "<user ID>", "nickname": "시연사용자" },
      "pointBalance": 5000
    }
  }
}
```

유효한 활성 연결이 없으면 `link: null`이다. `expiresAt`은 DeviceLinkSession의 `linkExpiresAt`을 표현한다. 기기에 제공하는 사용자 정보는 연결된 사용자의 ID·닉네임·현재 잔액으로 한정한다.

기기 PWA는 `GET /api/device/connection`을 **3~5초 간격으로 폴링하는 방식을 제안**한다. 중복 요청을 쌓지 않고 실패 시 간격을 늘리며, 화면 복귀·온라인 복귀 시 재조회한다. SSE·WebSocket은 후속 단계에서 검토한다. 모든 기기 인증·연결 응답에 `Cache-Control: no-store`를 적용하고 Service Worker 응답 캐시에서 제외한다.

### 사용자 지도 공개 API

| 메서드·경로 | 인증·입력 | 응답·동작 |
| --- | --- | --- |
| `GET /api/devices` | 로그인 불필요, `cursor?`, `limit?` | 200, `{ items, nextCursor }`; 공개 조건에 맞는 Device 목록, 없으면 items 빈 배열 |
| `GET /api/devices/:id` | 로그인 불필요, Device ID | 200, 공개 Device 상세; 미존재·비공개 대상은 404 |

공개 조건은 `registeredAt` 존재, `status: ACTIVE`, `isMapVisible: true`, 유효한 위치를 모두 만족하는 것이다. 공개 DTO는 `{ id, stationId, name, status, location: { latitude, longitude, accuracyMeters, capturedAt, updatedAt, source } }`이며 qrToken·QR URL·사용자 정보·credential·deviceInfo는 포함하지 않는다. 목록은 서버의 공통 커서 페이지 규칙을 따른다. 상세도 같은 공개 조건으로 검사한다.

사용자 앱은 이 Device 좌표로 지도 마커를 표시한다. 사용자 스마트폰의 현재 GPS는 거리 계산용 별도 값이며 등록 기기의 저장 위치와 섞지 않는다. Station 시드 좌표를 등록 기기의 좌표 대신 사용하지 않는다. 기기 비활성화·지도 비공개·관리자 위치 보정은 이후 공개 API 조회 결과에 반영한다.

### 사용자 연결 API

| 메서드·경로 | 입력·인증 | 응답·동작 |
| --- | --- | --- |
| `POST /api/device-links/claim` | 사용자 인증 쿠키, `{ token }` | `stationId`·`station`은 nullable로 유지, `deviceId`, `device: { id, name }` 제공 |
| `GET /api/device-links/current` | 사용자 인증 쿠키 | 현재 인증 세션의 `{ link }`; 없으면 `link: null` |
| `DELETE /api/device-links/current` | 사용자 인증 쿠키, 필수 `linkId` 쿼리 | 204, 해당 ID·authSessionId가 일치하는 연결만 해제 |

claim의 응답 구조는 다음과 같다. `stationId`와 `station`은 Station 미연결 시 null이며 deviceId·device는 항상 존재한다. `current`의 link도 같은 구조를 사용한다.

```text
{
  link: {
    id, stationId, deviceId, userId, status: "LINKED", expiresAt,
    station: null | { id, name },
    device: { id, name }
  },
  user: { id, nickname },
  pointBalance
}
```

해제·미존재·다른 인증 세션의 linkId는 변경 없이 204를 반환하여 재시도를 허용하고 타인 연결 존재를 노출하지 않는다. linkId 누락·형식 오류는 400, 사용자 인증 없음·만료는 401이다. linkId를 생략하고 현재 점유자를 해제하는 요청은 제공하지 않는다.

### 오류

| 상황 | HTTP·코드 | 화면 처리 |
| --- | --- | --- |
| 디바이스 쿠키 없음·만료·폐기 | 401 `DEVICE_UNAUTHENTICATED` | 사용자·잔액 표시를 비우고 등록·운영자 복구 안내 |
| 유효 credential이 가리키는 기기 비활성화 | 403 `DEVICE_DISABLED` | QR·사용자 표시를 중단하고 비활성화 안내 |
| 등록코드 형식 오류·없는 코드 | 400 `ENROLLMENT_INVALID` | 입력 확인 안내 |
| 등록코드 만료 | 410 `ENROLLMENT_EXPIRED` | 운영자에게 새 코드 요청 안내 |
| 사용 완료 등록코드 재제출 | 409 `ENROLLMENT_ALREADY_USED` | 쿠키가 있으면 me 복원, 없으면 운영자 새 코드 안내 |
| 공개 등록 요청으로 기존 credential 교체 시도 | 409 `DEVICE_ALREADY_REGISTERED` | 기존 등록 유지, 운영자 재바인딩 안내 |
| 등록 위치 누락 | 400 `DEVICE_LOCATION_REQUIRED` | 위치 권한·취득 후 등록 재시도 안내 |
| 등록 위치 값·시각·범위 오류 | 400 `DEVICE_LOCATION_INVALID` | 유효한 현재 위치를 다시 취득하여 재시도 |
| 사용자 인증 없음·만료 | 401 `UNAUTHENTICATED` | 사용자 캐시 비움, 보호 동작에 로그인 안내 |
| QR 형식 오류·알 수 없는 토큰 | 400 `QR_INVALID` | 유효 QR 확인 안내 |
| 운영자가 교체하여 폐기한 QR | 410 `QR_REVOKED` | 기기 화면의 현재 QR로 다시 접속 안내 |
| 기기가 비활성화 등으로 연결 불가 | 409 `DEVICE_UNAVAILABLE` | 사용 불가 안내 |
| 다른 인증 세션의 연결이 유효함 | 409 `DEVICE_IN_USE` | 사용 중 안내·사용자 명시적 재시도 |
| 사용자에게 다른 기기의 활성 연결이 있음 | 409 `ACTIVE_LINK_EXISTS` | 기존 연결 표시·해제 안내; 사용자당 1개 기본안 채택 시 |

`GET /api/device-auth/me`와 `GET /api/device/connection`은 유효 credential이 없으면 401, revoked credential도 401이며, 유효한 인증이 가리키는 Device가 DISABLED이면 403이다. 비활성화 때 credential도 폐기하므로 이후 기존 쿠키 요청은 401일 수 있다. 사용자 claim의 연결 불가 409와 기기 인증 API의 비활성화 403을 구분한다. 등록코드 검증에는 요청 횟수 제한을 적용하며 구체 한도는 서버 설정으로 정한다.

## 6. 기기 PWA 화면 상태

| 상태 | 표시·동작 |
| --- | --- |
| 시작·복원 중 | 서버 확인 중 표시; 이전 사용자를 현재 연결처럼 표시하지 않음 |
| 미등록·인증 복원 실패 | 등록코드 입력, 운영자 재바인딩 안내; 임의 기기 자동 생성 금지 |
| 위치 권한·현재 위치 취득 중 | 위치 이용 목적·요청 상태 표시, 위치 취득 후 등록 전송 |
| 위치 권한 거부·취득 실패·시간초과 | 등록 중단, 권한 설정·재시도 안내; 샘플 좌표로 진행 금지 |
| 등록 완료·연결 대기 | 기기 이름, 저장된 위치·지도 공개 상태, 고정 QR, 사용자 연결 대기 표시 |
| 사용자 연결 중 | 고정 QR과 연결 사용자 닉네임·현재 포인트·연결 만료 안내 |
| 연결 종료·만료 | 사용자·포인트를 비우고 같은 QR로 연결 대기 |
| 오프라인·조회 실패 | 최신 상태 확인 불가 표시; 이전 잔액을 현재 값으로 표시하지 않고 사용자·포인트를 숨김 |
| 비활성화 | QR·사용자·포인트 표시 중단, 운영자 확인 안내 |

정적 PWA 셸만 오프라인 캐시할 수 있다. 인증·연결·포인트 API는 Service Worker 캐시에서 제외한다. 프런트 시계의 만료 표시는 보조 안내이고, 최종 연결 상태는 서버 응답으로 확정한다. 네트워크 복귀 시 `me`와 연결 상태를 재조회한다. 최초 401은 등록 여부 확인 결과로 처리하며 사용자 닉네임 로그인 화면으로 잘못 보내지 않는다.

기기 PWA의 위치 표시는 서버의 canonical 위치를 사용한다. 위치를 다시 취득했거나 재바인딩했다고 지도 좌표가 자동으로 바뀐 것처럼 표시하지 않는다. 위치·이름·상태·지도 공개·등록코드·재바인딩·QR 표시·다운로드·교체는 별도 관리자 대시보드에서 관리한다. 관리자 권한은 닉네임 사용자 인증이나 공개 QR과 별도로 검사하며, 닉네임 로그인만으로 관리자 권한을 얻지 못한다.

기기에서 보여주는 상품 가격·개수·이미지와 관련 화면 구성은 추후 확정한다. 이번 설계에 실제 구매·봉투 구동·기기 하드웨어 제어를 추가하지 않는다.

## 7. 구현 시 검증할 항목

- 등록코드 동시 제출에서 credential은 한 번만 생성되고, 사용·만료된 코드로 기존 기기를 탈취하거나 credential을 교체하지 못한다.
- HTTPS·위치 권한·현재 위치 취득을 거쳐 등록하고, 거부·시간초과·누락·잘못된 좌표에서는 코드 소비·credential 부분 발급이 발생하지 않는다. 실패 좌표를 0,0·샘플값으로 대체하지 않는다.
- 최초 등록 성공 시 위치·registeredAt·credential·코드 소비가 함께 저장된다. 서버 시간의 locationUpdatedAt과 취득 시각의 capturedAt, m 단위 정확도를 구분한다.
- 등록 성공 응답 유실 시 쿠키가 있으면 me로 복원하고, 쿠키도 없으면 운영자 새 코드로 복구한다. 같은 코드로 추가 credential을 발급하지 않으며 새 코드 준비·등록 성공 때 이전 미사용 코드가 무효화된다.
- 만료된 credential을 포함하여 Device별 미폐기 credential이 1개 이하이며, 재발급 시 기존 credential을 먼저 폐기한다. 등록코드 검증의 횟수 제한과 모든 등록 오류 코드가 계약대로 동작한다.
- 동일 브라우저의 새로고침·재실행 후 같은 deviceId·QR이 복원된다. 정상 credential 교체 후에도 deviceId·QR·유효 연결이 유지된다.
- 저장 삭제·다른 브라우저에서는 자동 동일 식별을 기대하지 않는다. 운영자 재바인딩 후 이전 credential은 401, 이전 사용자 연결은 종료되고 기존 deviceId·QR은 복원된다.
- 재바인딩 때 현재 위치를 전송해도 기존 공개 위치·관리자 보정 좌표·최초 registeredAt은 유지된다. 관리자 명시적 보정만 공개 위치와 locationSource·locationUpdatedAt을 변경한다.
- QR을 여러 번 사용하고 사용자 연결을 여러 차례 해제·만료해도 QR은 유지된다. QR 교체 시 이전 QR은 즉시 거절되며 새 QR은 작동하고 기존 활성 연결은 유지된다.
- 관리자 화면에서 QR 표시·다운로드를 반복해도 동일 토큰·버전이다. 명시적 QR 교체만 토큰·버전을 변경한다. 닉네임 사용자에게 관리자 권한이 부여되지 않는다.
- 한 Device에 서로 다른 사용자·인증 세션이 동시에 연결해도 서버 프로세스와 무관하게 성공·점유는 1건이다. 같은 Station의 서로 다른 Device는 독립적으로 연결된다.
- 같은 인증 세션·같은 Device의 재시도는 기존 연결을 반환한다. 같은 닉네임의 다른 브라우저는 `DEVICE_IN_USE`이며 기존 연결을 밀어내지 못한다.
- 사용자당 활성 연결 1개 기본안을 적용하면 서로 다른 Device를 향한 동일 사용자의 동시 요청도 User 행 잠금으로 1건만 허용한다.
- 사용자 로그아웃·인증 만료·쿠키 교체·연결 TTL 만료 후 기기 응답은 즉시 `link: null`이다. 디바이스 쿠키는 사용자 로그아웃과 독립적으로 유지된다.
- A의 해제·만료 정리가 지연되어 B의 새 연결 뒤에 도착해도 B의 점유를 지우지 못한다. 비활성화·재바인딩과 claim이 경쟁해도 새 점유가 남지 않는다.
- 사용자당 연결 개수 정책과 무관하게 AuthSession 변경과 claim이 공통 User 잠금으로 직렬화된다. 여러 Device 잠금은 ID 오름차순이며 대상이 바뀌면 재시작하여 잠금 순서를 유지한다.
- 기기는 자기 연결 정보만 조회하며, 공개 QR만으로 기기 인증 API·다른 기기 정보에 접근하지 못한다. 인증 쿠키·credential 원문이 JSON·localStorage·로그·공용 캐시에 남지 않는다. QR 토큰은 인증된 기기·관리자 QR 응답에 포함하되 공개 지도 응답에서는 제외한다. 표시·다운로드한 QR은 공개 접속 식별자이며 인증 비밀로 사용하지 않는다.
- 사용자 포인트 변경 후 다음 기기 조회에 현재 잔액이 반영된다. 오프라인·서버 오류·인증 만료 때 이전 사용자·잔액을 현재 정보로 표시하지 않는다.
- Station 없이 등록한 Device도 위치가 있는 등록·me·connection 응답을 받고 지도에 표시된다. 사용자 link 응답의 null stationId·station을 처리한다.
- 공개 지도 목록은 등록·활성·지도 공개·유효 위치 조건을 모두 적용하고, 대상이 없으면 200 빈 목록, 비공개 상세는 404이다. 공개 응답에 QR·사용자 정보·credential·deviceInfo가 포함되지 않는다.

서버 통합 테스트에서는 격리 PostgreSQL 스키마로 등록·위치·정보 공개 범위·동시 연결·만료·지연 해제·QR 교체·재바인딩을 검증한다. 브라우저 단위 검증과 실제 휴대폰의 카메라·위치·홈 화면 설치 검수는 구분한다. 운영 방법은 [Backend README](../README.md)를 따른다.

## 8. 미결정 사항

| 항목 | 현재 기준 |
| --- | --- |
| 디바이스 credential 수명·주기 교체 절차 | 영속 HttpOnly 쿠키와 서버 expiresAt 사용, 실제 기간·교체 API 또는 절차 추후 확정 |
| enrollment code 형식·유효 기간·요청 횟수 한도 | 짧은 일회용 코드, 해시 저장·트랜잭션 소비·횟수 제한 적용; 세부값 추후 확정 |
| 사용자 연결 TTL | 10분 제안, QR 만료와 무관 |
| 사용자당 활성 연결 개수 | 1개 기본안; User 행 잠금은 개수 정책과 무관하게 AuthSession 경쟁 제어에 적용 |
| 폴링 간격·백오프 | 3~5초 제안; SSE·WebSocket 추후 |
| 폐기 QR 이력 보존 기간 | DeviceQrRevocation 해시 이력 사용, 구체 보존 기간 추후 확정 |
| 기기 PWA·사용자 PWA 배포 주소 | 개발은 기기 5174/preview 4174, 사용자 5173/preview 4173; 배포 도메인은 추후 지정하고 각 출처의 `/api`를 같은 Backend로 프록시, QR 기준은 사용자 출처 |
| 위치 신선도·정확도·취득 제한시간 | 필수 위치·형식·좌표 범위는 적용, 허용 임계값·위치 API 옵션 추후 확정 |
| 관리자 페이지 구현 세부 | 별도 `PoopointDashboard`와 `/api/admin`에 관리자 인증·권한·기기·위치·QR 관리 구현; CLI도 같은 기기 서비스 규칙 공유 |
| 상품 가격·개수·이미지 | 추후 제공·확정 |

닉네임 인증 유지, Node.js·Express·PostgreSQL, 등록 Device ID 유지, 등록 위치의 사용자 지도 반영, 디바이스별 고정 QR, Device당 동시 연결 1명, 별도 관리자 대시보드는 이번 설계의 기준이다. 위 미결정값은 구현에 앞서 사용자 PWA·기기 PWA·서버·관리자 명세에 같은 값으로 반영한다.
