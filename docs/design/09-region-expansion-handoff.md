# 서울 → 경기도 지역 확장 인수인계

작성일: 2027-01-02 KST
목적: 다른 세션에서 이어서 경기도(이후 전국)로 수집·API·화면 범위를 확장할 때 필요한 현재 상태와 주의사항.

## 1. 현재 완료 상태

### 데이터·수집
- 매매: `public.naver` (서울 25개 구, 건물 매매 + 토지 매매). 로컬/Supabase 스키마 38컬럼.
  - 2027-01-02 기준 preflight: 로컬 32,245행 / Supabase 30,699행(기존 차이, 원인 미조사).
  - 일별 수집: `웹설계_v1/automation/daily_naver.py` → `naver_crawl.py` (kind=`building`,`land`) → 로컬/Supabase merge.
- 임대: `public.naver_rent` (서울 25개 구, 전세 B1·월세 B2). `20270102_naver_rent.sql` 적용 완료.
  - 2027-01-02 전체 테스트: 전체 1,986행(활성 1,983, `삭제후보` 3). 전세 5·월세 1,981(삭제후보 포함 집계).
  - 금액은 원(KRW) 정수: `보증금`, `월세`, `관리비`; `전용면적`, `연면적`, `대지면적`; `층정보`; `구`, `동`; `lat`,`lng`,`geom`(EPSG:5174); `상태`; `pnu`(현재 미채움); `first_seen_at`, `updated_at`.
  - `public.teojabi_naver_rent_sync_state`에 배치 완료 시각 저장.
  - 일별 수집: `웹설계_v1/automation/daily_naver_rent.py` (매매 수집 성공 후 `run-daily-naver.ps1`이 자동 실행).
  - `--check`, `--dry-run`, `--district 강남구`(부분 테스트, 성공 기록 미갱신) 지원.
- 예약: Windows 작업 스케줄러 `Teojabi-Naver-Daily`가 `웹설계_v1/automation/run-daily-naver.ps1` 실행. 현재 `-Check`는 매매·임대 둘 다 검사.
- 수동 실행 예:
  ```powershell
  powershell.exe -NoProfile -File "D:\문서\ChatGPT\터잡이 베타버전\웹설계_v1\automation\run-daily-naver.ps1" -Check
  powershell.exe -NoProfile -File "D:\문서\ChatGPT\터잡이 베타버전\웹설계_v1\automation\run-daily-naver.ps1" -DryRun
  ```
- 원본 도우미: `C:/opencode/네이버매물크롤링/crawl_seoul_final.py`의 `API`·`SIZE`·`SEOUL`(25개 bbox)·`mkpayload`를 AST로 읽어 사용. 원본 파일은 수정하지 않음.

### API·화면
- 에이전트 API: `https://api.teojabi.com/api/v1/agent` (NestJS) + Supabase Edge `data` 함수 `/agent/*` 미러.
  - 도구 11개: `search_listings`, `search_rentals`, `list_auctions`, `get_auction`, `list_onbid`, `get_onbid`, `get_parcel_basic`, `get_parcel_details`, `get_nearby_transactions`, `get_commercial`, `save_to_favorites`.
  - 매매 검색 RPC: `public.teojabi_agent_search_listings`.
  - 임대 검색 RPC: `public.teojabi_agent_search_rentals` (20270102_agent_search_rentals.sql). `public.teojabi_won_text` 표시 헬퍼 포함. 두 RPC 모두 `service_role`만 실행.
  - 임대 REST: `GET /api/v1/agent/api/rentals`(API 키 필요, NestJS) / Edge `/agent/api/rentals`(API 키) / 공개 웹용 Edge `/api/rentals`(Origin·봇 가드·IP rate limit 적용).
  - 임대 응답: `id=rental:<매물번호>`, `deal_type`, `deposit_won/monthly_rent_won/management_fee_won` + `*_display`, 면적, `address`(동 단위), `address_precision=neighborhood`, `lat`,`lng`, `location_status=pin-estimated`, `source=external_listing`, `freshness_status`(72시간), `provenance`.
  - 임대는 `삭제후보` 제외, `유지`/`신규`만 반환. `save_to_favorites`는 현재 임대 ID 미지원(매매·경매·공매만).
- 웹:
  - 임대는 별도 페이지를 두지 않고 기존 `건물 찾기`에 통합했다. 홈 상단 네비는 `매물` 하나이며, 거래 유형에서 `매매`/`임대`를 선택한다.
  - 임대 검색은 기존 결과 화면(`explore.mjs`)과 상세 패널을 그대로 사용한다. 공개 Edge `/api/rentals` 호출, 자치구·동·거래유형·보증금·월세·전용면적·검색어·정렬·더 보기 지원.
  - 빠른 조건(`quick-filters.mjs`)에서 `거래 유형`과 `임대 조건`을 바꿀 수 있다.
  - `frontend/api-client.mjs`에서 `/api/rentals`를 `CORE_API_BASE`(Edge data)로 라우팅.
  - `agent.html`·`about.html`에 `search_rentals` 안내 추가, 임대 REST 예시 추가.

### 기타
- 관광특구/zone flags는 서울 중심 데이터(`parcel_zone_flags`, `tourist_special_zones`). 경기도 확장 시 별도 데이터 필요.
- `auction_item`, `onbid_item` 및 경매/공매 목록은 서울 필터·`deal_type_final IN ('whole','land')`·호실 제외 로직이 남아 있음. 이번 지역 확장과 별개 트랙.
- 경매 호실/층 물건 단위 확장도 아직 미완료.

## 2. 지역 확장 시 손대야 할 하드코딩

검색하면 빠르게 찾을 수 있는 지점:

1. `웹설계_v1/automation/naver_crawl.py`
   - `source_helpers(kind)`: `len(namespace['SEOUL']) != 25` 검증 (경기도 bbox를 쓰면 실패).
   - `collect()`: `helpers['SEOUL']` 순회, `rep.address.division == name`로 구 필터.
   - `extract()`: `구`를 `address.division`에서 그대로 저장. 경기도는 `division` 값이 시/구 형태인지 probe 필요.
   - 임대는 `source_helpers('rent')`에서 `tradeTypes=['B1','B2']`로 변형.
2. `웹설계_v1/automation/daily_naver.py`
   - `validate_batch()`: expected 25개 구, 최소 `building 20000`/`land 1000`, 서울 좌표 범위(37.4~37.75, 126.7~127.25).
   - `seoul_bounds()`: 25개 구 코드 하드코딩, `master_land.pnu LIKE '11%'`만 사용.
   - `run()`/manifest: `scheduledDate`, `scope=['building','land']`; 지역 인자 없음.
3. `웹설계_v1/automation/daily_naver_rent.py`
   - `validate_batch()`: expected 서울 25개 구, 최소 500행, 서울 좌표 범위.
   - 부분 테스트용 `--district`는 있으나 전체 경기도 실행 시 25개 구 검증을 완화해야 함.
4. `웹설계_v1/automation/refresh_zone_flags.py`
   - 서울 필지/관광특구 중심. 경기도 적용 범위(교육·문화재·관광 등) 결정 필요.
5. `웹설계_v1/automation/README.md`
   - 서울 25개 구 전제 설명 다수.
6. API·RPC
   - `database/migrations/20270102_agent_search_listings.sql`: `p_districts` 최대 25개, `version` 등 서울 전용 문구. 주소/지역 검색은 `district` 기준.
   - `database/migrations/20270102_agent_search_rentals.sql`: `p_districts` 최대 25개.
   - `backend/src/agent/agent.service.ts` / `supabase/functions/data/index.ts`: 도구 description·OpenAPI·`llms.txt`가 "서울"로 명시됨. `save_to_favorites`는 매매만.
   - `backend/src/discovery/discovery.validation.ts`: 조건 저장 자치구 목록 25개, `naver-rent` 키 미지원.
7. 프론트엔드
   - `frontend/app.mjs`·`criteria-ui.mjs`·`explore.mjs`·`quick-filters.mjs`의 임대 조건과 `DISTRICTS` 25개 하드코딩(임대 검색도 같은 자치구 목록 사용).
   - `frontend/policy.mjs`의 `DISTRICTS`, `beta-service/catalog.mjs`(정적 스냅샷 카탈로그), `frontend/app.mjs`/`explore.mjs`의 검색 UI·지도 범위가 서울 전제.
   - 메인 검색(`index.html`/`app.mjs`/`explore.mjs`)은 현재 다른 에이전트가 수정 중인 파일이므로 충돌 주의.
   - `frontend/api-client.mjs`, `runtime-config.mjs` 경로 매핑은 지역 무관.

## 3. 권장 접근 순서

1. **경기도 원천 probe 먼저**
   - 기존 Chrome CDP(9222)·`crawler_browser`/`fetch_original` 패턴으로 경기도 대표 시군구 bbox를 여러 개 질의.
   - 확인할 것: `address.city`, `address.division`, `address.sector`, bbox가 시군구별로 분리 가능한지, `totalCount` 규모, 좌표 존재율, `realEstateTypes`·임대 B1/B2 응답.
   - `division`은 "수원시 영통구"처럼 구가 붙을 수 있으므로, 저장 키를 `시군구` 단위로 정규화할지 먼저 결정. 원본 `SEOUL`을 수정하지 말고 별도 `GYEONGGI`/`REGIONS` 설정을 추가하는 편이 안전.
2. **스키마·식별자 설계**
   - 기존 `"구"` 컬럼을 그대로 쓸지, `"시도"`/`"시군구"`/`"지역코드"`를 추가할지 결정. 기존 서울 쿼리·정적 카탈로그 호환성을 우선.
   - 경기도 PNU(예: `41...`)가 `master_land`·`building_info`·`parcel_zone_flags`에 얼마나 있는지 먼저 count 확인. 없으면 필지 매칭·zone flags는 서울만 가능한 상태로 두고 단계 분리.
   - `geom` SRID(5174)·좌표 범위 검증을 지역별 범위로 파라미터화.
3. **수집기 일반화**
   - `SEOUL` 고정 검증을 `REGIONS`/설정 파일 기반으로 변경. 서울·경기 실행을 분리하거나 `--region` 인자 추가.
   - `validate_batch`의 최소 건수·구별 감소 가드·좌표 범위를 지역별 설정으로. 경기도는 초기 최소 건수를 낮게 두고 실측 후 조정(서울 기준 20,000/1,000/500을 그대로 쓰면 대부분 실패).
   - `seoul_bounds()` → `region_bounds(region)`로 일반화. `master_land.pnu LIKE '11%'` 하드코딩 제거.
   - 일별 수집은 초기에는 서울과 경기도를 별도 실행·별도 상태 파일로 분리해 실패 격리. 검증 후 `Teojabi-Naver-Daily`에 추가.
   - 임대 `--district` 같은 부분 실행 옵션을 매매에도 추가해 먼저 2~3개 시군구로 dry-run.
4. **API·화면 확장**
   - RPC `p_districts` 상한 확대(예: 100~200) 및 지역 필터 추가, `서울` 문구를 `서울·경기도`로 갱신.
   - 에이전트 도구·OpenAPI·REST·`agent.html`·`about.html`·`index.html` 문구 갱신.
   - `app.mjs`·`criteria-ui.mjs`·`explore.mjs`·`quick-filters.mjs`의 임대 조건과 자치구 목록을 경기도 시군구까지 확장(또는 `시도` 선택 + 시군구 연동).
   - 메인 검색은 다른 트랙에서 정적 스냅샷/지도·카탈로그와 함께 별도 작업. 현재 `frontend/app.mjs` 등은 동시 수정 중이므로 그대로 덮어쓰지 말 것.
5. **검증·배포**
   - 로컬 DB와 Supabase 스키마 비교, `run-daily-naver.ps1 -Check`(현재 매매+임대 둘 다), 경기도 부분 `--dry-run` → 소규모 실반영 → 전체 반영.
   - RPC는 `service_role` 권한 유지. Edge data 함수는 아래 방법으로 수동 배포(또는 정상화된 workflow).
   - 프론트·백엔드 배포는 `main` push 시 GitHub Actions. Edge는 GitHub Secret 토큰 만료 이력이 있어 로컬 토큰 파일로 수동 배포가 확실함.
   - 배포 후 `https://teojabi.com/`의 `매물` → `임대` 검색·상세, `/api/v1/agent/api/rentals`, MCP `tools/call(search_rentals)` 확인.

## 4. 실행 환경·자격증명 위치 (비밀값은 문서에 쓰지 않음)

- 저장소: `D:\문서\ChatGPT\터잡이 베타버전\teojabi-service` (`main`).
- 자동화 작업 루트: `D:\문서\ChatGPT\터잡이 베타버전\웹설계_v1` (서비스 git과 별도).
- 로컬 DB: `localhost:5433`, DSN은 `C:/opencode/database/build_master_land.py`의 `DB`.
- 운영 Supabase project ref: `tvrfrgozfoiucoeojrta`; DB host `db.tvrfrgozfoiucoeojrta.supabase.co`.
- 운영 DB 비밀번호: `D:\문서\ChatGPT\터잡이 베타버전\웹설계_v1\.local\naver-daily\supabase-password.dpapi` (Windows DPAPI).
- Supabase access token: `D:\문서\ChatGPT\터잡이 베타버전\웹설계_v1\.local\SUPABASE_ACCESS_TOKEN.TXT` (env로만 사용).
- Edge 수동 배포:
  ```powershell
  cd D:\문서\ChatGPT\터잡이 베타버전\teojabi-service
  $env:SUPABASE_ACCESS_TOKEN = (Get-Content -LiteralPath '..\웹설계_v1\.local\SUPABASE_ACCESS_TOKEN.TXT' -Raw).Trim()
  npx --yes supabase@latest functions deploy data --project-ref tvrfrgozfoiucoeojrta --no-verify-jwt --yes
  Remove-Item Env:SUPABASE_ACCESS_TOKEN
  ```
  프로젝트 ref는 `tvrfrgozfoiucoeojrta`임에 주의.
- 마이그레이션 적용: repo의 `database/migrations/*.sql`을 로컬/Supabase에 psycopg2로 실행. Supabase는 service_role 권한 정리 포함.
- 테스트용 임대 수집: `python -X utf8 daily_naver_rent.py --check` / `--dry-run --district 강남구` / `--district 강남구`(부분 반영은 `last-success.json` 미갱신).
- MCP 재테스트: 루트 `MCP_추가체크리스트.txt` (Python 기본 UA 사용; P0-3 Cloudflare 차단 이슈 별도).

## 5. 알려진 이슈·주의사항

- **동시 작업**: `frontend/app.mjs`, `frontend/assistant-parse.mjs`, `frontend/assistant.mjs`, `frontend/explore.mjs`, `frontend/map-controller.mjs`, `beta-service/neighborhoods.json`이 다른 에이전트에 의해 수정 중. 지역 확장 시 이 파일들을 먼저 덮어쓰거나 함께 커밋하지 말 것. `git status` 확인 후 내 파일만 stage.
- **Cloudflare P0-3**: `api.teojabi.com`에서 Python 기본 `urllib` UA가 403(`error code: 1010`)으로 막힘. Node/curl/커스텀 UA는 200. 에이전트 `/api/v1/agent`는 백엔드에서 예외 처리했지만 공개 웹 API 확인 시 curl/브라우저 UA 사용.
- **Supabase Edge GitHub Actions** `Deploy Supabase Functions`는 과거 토큰 만료로 실패. Edge는 위 수동 배포로 반영.
- **임대 데이터 품질**:
  - `월세`에 비정상적으로 큰 값(예: `389,620,000,000원`)이 1건 존재. 원천 데이터 이상 가능성. API/화면에서 이상치 처리 정책 결정 필요.
  - 임대 주소는 `구·동`만 제공(번지 없음). `address_precision: neighborhood`, 지도 위치는 추정 좌표.
  - 일부 임대 좌표 누락(서울 좌표 80% 기준 통과), 전세 5건뿐.
  - `naver_rent.pnu`는 아직 채우지 않음. 필요하면 `daily_naver_rent.py`에 매매처럼 `master_land` 공간 매칭 추가.
- **임대 찜**: 현재 `save_to_favorites`/프론트 보관함은 임대 ID(`rental:`/`naver-rent:`)를 지원하지 않음. 지원 시 `discovery.validation.ts`, `agent.service.ts`, `member.mjs`, `inbox-view.mjs`, `app.mjs`/`explore.mjs` 상세 열기까지 함께 수정해야 함.
- **경매·공매**: `detail_address` 호실 제외, `deal_type_final IN ('whole','land')` 필터가 Edge/`activity` 등에 남아 있음. 경기도 확장만으로 자동 확장되지 않음.
- **정적 카탈로그**: 메인 검색 UI는 `beta-service` 스냅샷 기반이라 DB에 경기도 데이터를 넣는다고 자동 표시되지 않음. 임대 전용 화면은 Edge `/api/rentals` 실시간 조회로 연결되어 있음.

## 6. 다음 세션이 바로 할 일

1. `git log -5 --oneline` 및 `git status --short`로 다른 에이전트 변경 확인.
2. `naver_crawl.py`의 bbox 도우미로 경기도 대표 3개 시군구 probe → `division`/`totalCount`/좌표/임대 응답 확인.
3. `master_land`에서 `pnu LIKE '41%'` 및 시군구별 필지·건축물·zone flags 보유 현황 count.
4. `SEOUL` 고정 검증·좌표 범위·최소 건수·bounds를 지역 설정으로 분리하는 PR 준비.
5. 경기도 부분 dry-run → 소규모 반영 → API RPC/화면 목록 확장 순으로 진행. 전체 반영은 커버리지·감소 가드 통과 후.
