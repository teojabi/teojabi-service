# 에이전트 데이터 API 전환 설계 (무료 개방 · 가입 기반 키)

작성: 2027-01-02 · 상태: 운영 배포 완료(NestJS /api/v1/agent, DB 마이그레이션 적용) · 안내 페이지 /agent.html 배포

## 1. 확정 정책

| 항목 | 확정 내용 |
|---|---|
| 수익화 | **초기 출시 전면 무료.** 가입자 수·에이전트 연결·호출량 확보가 우선이다. 과금·결제·크레딧 차감 로직은 Phase 1~2에서 구현하지 않는다. |
| 접근 | 무료지만 **가입(소셜 로그인) 후 발급한 API 키**로 모든 도구를 이용한다. |
| 남용 방지 | 가입 기반 키 발급 + IP/키 분당·일별 Rate Limit + 페이지네이션 상한(최대 50건)으로만 제어한다. 데이터 마스킹은 하지 않는다. |
| 데이터 재제공 | 네이버 매물, 디스코 실거래, 상권 데이터를 포함해 보유 데이터를 적극 제공한다. 외부 출처 응답에는 `source`, `retrieved_at`을 필수로 포함하고, 가공 필드는 `provenance`에 변환 규칙을 기록한다. |
| 책임 범위 | "권리분석", "적정 입찰가 확정", "투자 추천" 표현을 쓰지 않는다. 모든 응답에 `verification_required: true`와 `disclaimer`를 기본 포함한다. |
| 가격 단위 | 금액은 모두 원(KRW 정수)으로 통일한다. 표시용 `*_display`(예: `"15억 5,000만원"`)는 보조 필드다. |
| 최신성 | 외부·매물 데이터는 72시간 기준 `freshness_status`(`fresh` \| `stale` \| `unknown`)와 `updated_at`을 반환한다. |
| 프론트엔드 | 기존 UI·라우팅은 변경하지 않는다. `frontend/agent.html` 안내 페이지와 홈 링크만 추가한다. |
| 과금 전환 대비 | `api_key`에 `tier` 컬럼, `api_usage_daily`에 일별 호출 집계를 미리 둔다. 구독·크레딧 차감은 이후 단계 설계만 한다. |

공통 문구:

> 공시·원문 기반 사실 요약이며, 실제 거래·입찰 전 공식 등기/현장 확인이 필요합니다.

## 2. 구현된 Phase 1 API

### 2.1 DB 마이그레이션

- `database/migrations/20270102_agent_search_listings.sql`
  - 읽기 전용 RPC `public.teojabi_agent_search_listings(...)`
  - `public.naver`의 `상태 IN ('유지','신규')` 행만 반환
  - 주소·PNU·`price_won`(KRW 정수, `거래가격(억원) × 100,000,000` 반올림)·`price_display` 포함
  - 페이지 최대 50건, `total`/`has_more` 반환
  - `retrieved_at`/`updated_at` 기준: `teojabi_naver_sync_state.completed_at`(행별 마지막 수집 시각 컬럼이 없어 배치 완료 시각 사용, `freshness_basis: "batch_completed_at"`). 없으면 `first_seen_at` 대체(`unknown`/`first_seen_at`).
  - 실행 권한은 `service_role`만 부여
- `database/migrations/20270102_naver_rent.sql`
  - 임대 수집 테이블 `public.naver_rent`(전세·월세, 보증금·월세·관리비 원 단위, 전용/연면적, 층, 구·동, 좌표, 상태)
  - 일일 수집 상태 `public.teojabi_naver_rent_sync_state`
  - RLS 활성화, anon/authenticated 권한 회수, `service_role`만 접근
- `database/migrations/20270102_agent_search_rentals.sql`
  - 읽기 전용 RPC `public.teojabi_agent_search_rentals(...)` + 표시용 `public.teojabi_won_text(...)`
  - `public.naver_rent`의 `상태 IN ('유지','신규')` 행만 반환
  - 자치구·동·검색어·거래유형(전세/월세)·보증금/월세 범위·면적·정렬·페이지 조건
  - 주소는 동 단위(`address_precision: neighborhood`), 위치는 `pin-estimated`
  - `deposit_won/monthly_rent_won/management_fee_won` 및 `*_display`, `exclusive_area_m2/land_area_m2/floor_area_m2/area_m2/area_basis` 반환
  - 신선도 기준은 `teojabi_naver_rent_sync_state.completed_at`
  - 실행 권한은 `service_role`만 부여
- `database/migrations/20270102_agent_api_keys.sql`
  - `public.api_key`: `id`, `user_id`, `key_prefix`, `key_hash`(SHA-256), `label`, `scopes`, `tier`(기본 `free`), `status`(active/revoked), `last_used_at`, `created_at`, `revoked_at`
  - `public.api_usage_daily`: `api_key_id`, `usage_date`, `calls`, `unique_targets`
  - RPC `teojabi_agent_api_key_verify(p_key_hash)`: 키 검증 + `last_used_at` 갱신 + 일별 호출 수 원자적 증가
  - RLS 활성화, anon/authenticated 권한 회수, `service_role`만 접근
  - **과금·크레딧·결제 로직 없음**

### 2.2 Edge 함수 경로

기존 Supabase Edge `data` 함수(`verify_jwt=false`)에 에이전트 전용 `/agent/*` 경로를 추가했다. 기존 웹 `/api/*`의 Origin/Referer/봇 가드와 프리미엄 경로 차단은 그대로 유지된다.

Base URL:

```text
https://api.teojabi.com/api/v1/agent
```

| 경로 | 인증 | 설명 |
|---|---|---|
| `POST /agent/mcp` | `initialize`/`tools/list` 공개, `tools/call` 키 필요 | MCP JSON-RPC |
| `GET /agent/openapi.json` | 공개 | OpenAPI 문서 |
| `GET /agent/llms.txt` | 공개 | 에이전트용 안내 |
| `GET /agent/api/health` | 공개 | 상태 확인 |
| `GET /agent/api/search-listings` | API 키 | 매매 매물 검색 |
| `GET /agent/api/rentals` | API 키 | 임대 매물(전세·월세) 검색 |
| `GET /agent/api/auctions` / `:docid` | API 키 | 법원경매 목록·상세 |
| `GET /agent/api/onbid` / `:key` | API 키 | 온비드 공매 목록·상세 |
| `GET /agent/api/parcel-basic/:pnu` | API 키 | 필지 기본 현황 |
| `GET /agent/api/parcel-details/:pnu` | API 키 | 건축물대장·토지대장·지구단위계획 상세 |
| `GET /agent/api/nearby-transactions` | API 키 | 디스코 주변 거래 참고 사례 |
| `GET /agent/api/commercial` | API 키 | 상권 추정 데이터 |

인증 헤더:

```http
Authorization: Bearer tj_live_<prefix>_<secret>
```

키가 없거나 무효면 401과 함께 `signup_url: https://teojabi.com/agent.html`을 반환한다.

### 2.3 MCP 도구 (모두 무료, 키 필요)

| 도구 | 내용 |
|---|---|
| `search_listings` | 자치구·동·검색어·예산(원)·용도·면적·용도지역·도로폭·정렬·페이지. 주소·PNU·`price_won`·`price_display` |
| `search_rentals` | 상업용 건물 전세·월세 검색. 자치구·동·검색어·거래유형·보증금/월세 범위·면적·정렬·페이지. 동 단위 주소, 추정 좌표 |
| `list_auctions` | 법원경매 목록 |
| `get_auction` | 경매 상세(인수권리·법정지상권·비고·사진·회차·주변 통계 포함, `raw` 제외) |
| `list_onbid` | 온비드 공매 목록 |
| `get_onbid` | 공매 상세(임대차·등기·점유·감정·결과 이력 포함) |
| `get_parcel_basic` | 필지 기본 현황 |
| `get_parcel_details` | 건축물대장·토지대장 요약, 지구단위계획 필지값+근거 |
| `get_nearby_transactions` | `disco_raw` 주변 거래 참고 사례 |
| `get_commercial` | 상권 매출·유동인구·점포 추정 데이터 |

### 2.4 Rate Limit / 남용 방지

- IP 기준: 분당 120회 (Edge 메모리, 1차 방어)
- API 키 기준: 분당 60회 (Edge 메모리) + 하루 1,000회 (`api_usage_daily.calls` 기준)
- 목록 페이지: 요청당 최대 50건 (`p_size`/`size` clamp)
- `search_listings`·`search_rentals`는 `삭제후보` 제외, `유지`/`신규`만 반환
- 키별 분당 한도는 Supabase Edge 다중 isolate에서 best-effort이며, 일별 한도는 DB 카운터로 강제한다. 환경변수 `AGENT_KEY_MINUTE_LIMIT`, `AGENT_KEY_DAILY_LIMIT`로 조정 가능

### 2.5 가입·키 발급 (NestJS)

- `GET /api/v1/api-keys` — 내 키 목록(prefix·label·tier·status·lastUsedAt·createdAt)
- `POST /api/v1/api-keys` — 키 발급 (`{ label }`). 응답에 원문 키 1회 포함, DB에는 해시만 저장
- `DELETE /api/v1/api-keys/:id` — 해지
- 기존 `JwtAuthGuard`(OAuth 로그인)과 `Origin` 검사를 사용한다.
- 활성 키는 계정당 최대 10개.
- 안내·키 관리 페이지: `frontend/agent.html` (`https://teojabi.com/agent.html`)

### 2.6 응답 계약

모든 에이전트 데이터 응답에 다음을 포함한다. 매물 검색 응답에는 zone_flags·zone_flag_labels·zone_flags_status를 추가한다.

- `source`: `naver`, `court_auction`, `onbid`, `disco_raw`, `commercial_estimate`, `teojabi_public_records` 등
- `retrieved_at`, `updated_at`
- `freshness_status`: `fresh` | `stale` | `unknown`
- `verification_required: true`
- `disclaimer`: 공통 문구
- 매물 검색: `provenance`(원본/파생 필드, 단위, 기준), `price_won`, `price_display`

## 3. 이후 과금 전환을 위한 설계 (아직 미구현)

- `api_key.tier`는 현재 모두 `free`다. 추후 `pro`/`enterprise` 등 티어별 분당·일별 한도와 접근 도구를 코드에서 분기할 수 있는 자리다.
- `api_usage_daily.calls`는 일별 호출 집계용이다. 추후 과금 단위(호출 수, 크레딧)로 확장할 수 있으나 현재는 어떤 차감도 하지 않는다.
- 구독·크레딧·결제 연동은 Phase 3 이후 별도 설계로 진행한다. 이번 단계에서는 `subscription_*`, `user_credit_*` 테이블을 읽거나 쓰지 않는다.
- 추후 통합 크레딧을 도입할 경우 기존 `user_credit_wallet`을 단일 잔액으로 두고 `p_feature`별 차감 단가만 다르게 하는 공용 RPC를 검토한다. (현재 미구현)

## 4. 운영·배포 순서

1. 로컬 DB에서 마이그레이션을 적용해 검증한다.
2. 운영 Supabase에 `20270102_naver_rent.sql`, `20270102_agent_search_rentals.sql`, `20270102_agent_search_listings.sql`, `20270102_agent_api_keys.sql` 적용(운영 DB 변경은 승인 절차에 따름).
3. `Deploy Supabase Functions` 워크플로(또는 수동 `supabase functions deploy data`)로 `data` 함수 배포.
4. `backend` 배포(에이전트 API·API 키 발급 API).
5. `frontend` 배포(`index.html`, `app.mjs`, `explore.mjs`, `quick-filters.mjs`, `criteria-ui.mjs`, `agent.html`). 임대는 별도 페이지 없이 기존 `건물 찾기`의 `매물` → 거래 유형 `매매/임대` 선택과 같은 결과·상세 화면을 사용한다.
6. `https://teojabi.com/`의 `매물` → `임대` 검색 및 결과 상세, 공개 `/api/rentals` Edge 경로 확인.
7. `https://teojabi.com/agent.html`에서 로그인 → 키 발급 → MCP `tools/call(search_rentals)` 확인.

## 5. 보안 점검 결과

- API 키는 원문 저장 없이 SHA-256 해시만 저장하며, 발급 응답에서 1회만 노출한다.
- `api_key`·`api_usage_daily`는 RLS 활성화, anon/authenticated 권한 회수, `service_role`만 접근한다.
- `teojabi_agent_search_listings`, `teojabi_agent_api_key_verify`는 PUBLIC/anon/authenticated 실행 권한을 회수하고 `service_role`만 실행한다.
- 에이전트 데이터 API는 모두 API 키를 요구한다. 공개되는 것은 `health`, `openapi.json`, `llms.txt`, MCP `initialize`/`tools/list`뿐이며 이들에는 데이터가 없다.
- API 키는 `Authorization: Bearer` 또는 `X-API-Key` 헤더로만 받는다. 쿼리스트링에 키를 넣지 않는다.
- 키별 분당 60회·하루 1,000회, IP 분당 300회(백엔드 기본), 목록 최대 50건, 검색 입력 길이/배열 상한으로 남용을 제한한다.
- 검색 RPC 입력은 검색어 80자, 동 40자, 자치구 25개, 용도지역 10개, 페이지 500으로 제한한다.
- 응답에서 경매/공매 `raw` 컬럼과 내부 파일 경로(`raw_file`)는 제외한다.
- 남은 확인 사항: 기존 `teojabi_*` RPC 다수가 아직 `anon` 실행 권한을 갖고 있다(기존 구조). 새 키 기반 접근제어를 우회하지 못하도록 별도로 `service_role` 전용으로 정리하는 것을 권장한다. 계정 삭제 시 API 키 자동 폐기(FK 또는 검증 시 사용자 존재 확인)도 추가 권장한다.

## 6. 주의사항

- 기존 NestJS `/api/v1/public-data`(가짜 공시지가·실거래가 반환)는 에이전트에 노출하지 않는다.
- `data` Edge의 기존 `PREMIUM_PREFIXES` 403 정책은 유지한다. 에이전트는 `/agent/*`만 사용한다.
- `naver`의 `pnu`는 매물-필지 연결값이며 `location_status: pin-estimated`일 수 있다. `pnu_status`를 함께 본다.
- 디스코 거래는 제3자 수집이며 `cancellation_status: unconfirmed`가 가능하다. "확정 실거래"로 표현하지 않는다.
- 지구단위계획 필지값은 `method`/`confidence`/`source_url`이 있는 추출값이며 법적 적용 확정이 아니다.
- API 키 원문은 발급 직후 한 번만 표시한다. DB·로그·프론트에 저장하지 않는다.
