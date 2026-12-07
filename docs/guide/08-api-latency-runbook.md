# API 지연 재발 대응 런북

이 문서는 `teojabi.com` / `api.teojabi.com`이 갑자기 느려질 때 원인을 빠르게 분리하고, 이미 적용한 완화책을 재적용하거나 대안으로 전환하기 위한 운영 문서입니다.

- 최초 작성: 2026-12-01
- 최근 갱신: 2026-12-07
- 대상: 프론트엔드, NCP API, Cloudflare, Cloudflare Tunnel
- 관련 워크플로: `Server Diagnostics`, `Cloudflare Tunnel Setup`, `API Latency Check`
- 관련 스크립트: `scripts/check_api_latency.py`

---

## 1. 현재 구조 (2026-12-01 기준)

```text
사용자
  ├─ https://teojabi.com
  │    └─ Cloudflare (정적 캐시) → GitHub Pages
  │         ├─ HTML: 동적
  │         └─ .mjs/.js/.css/이미지/폰트: Cache Rule 적용
  │
  └─ https://api.teojabi.com
       └─ Cloudflare (WAF/캐시 없음)
            └─ Cloudflare Tunnel: teojabi-api
                 └─ NCP localhost:443 (nginx)
                      ├─ /api/v1/*  → 127.0.0.1:3001 (NestJS backend)
                      └─ /beta/*    → 127.0.0.1:4173 (beta-service)

Supabase Edge Functions / DB는 별도 경로이며, 이 런북의 1차 대상이 아니다.
```

### 핵심 리소스

| 항목 | 값 |
|---|---|
| Cloudflare Zone | `teojabi.com` / `e176586bbb0a2c68101640ad2e5a0150` |
| Cloudflare Account | `4d9c0433ae50225961c0366c7eb89cd4` |
| Tunnel 이름 / ID | `teojabi-api` / `02b5e7bb-8339-4d31-a3fa-9be9026d4654` |
| API DNS | `api.teojabi.com` CNAME → `<tunnel-id>.cfargotunnel.com` (proxied) |
| 정적 Cache Rule ID | `740fc59d1b04414bb147049ceed1f643` |
| 정적 Cache Rule TTL | Edge 1일 / Browser 1시간 |
| NCP nginx 포트 | 443 (Tunnel origin), 80 (기존 HTTP) |
| NCP API 포트 | 3001 (backend), 4173 (beta-service) |
| Tunnel 재설치 Secret | GitHub Actions `CF_TUNNEL_TOKEN` |
| NCP SSH Secret | `NCP_SSH_HOST`, `NCP_SSH_USER`, `NCP_SSH_PASSWORD` |

> `cloudflare.txt`, `cloudflare-tunnel.txt` 같은 토큰 파일은 절대 커밋하지 않는다. `.gitignore`에 `cloudflare*.txt`가 포함되어 있다. Cloudflare API 토큰은 작업 후 Revoke한다.

---

## 2. 2026-12-01 장애 요약

### 증상

- 사이트 전체가 갑자기 느려짐. 회원 수 증가(약 10명)나 앱 배포 외 특별한 변경 없음.
- 정적 `.mjs`가 `cf-cache-status: DYNAMIC`으로 캐시되지 않음.
- API가 공인 도메인에서 1~8초, 간헐적으로 20초까지 지연.
- 같은 시각 NCP 서버 내부는 정상.

### 확인된 사실

| 측정 | 결과 |
|---|---|
| NCP localhost `/api/health` | 0.5~1.7ms |
| NCP localhost `/api/activity` | 1.2~2.1ms |
| NCP localhost `/api/v1/users/me` (401) | 1.0~2.1ms |
| NCP nginx 로컬 HTTPS | 6~8ms |
| NCP load average | 0.03 |
| NCP 메모리 | 961MB 중 629MB 사용, 332MB available |
| OOM / killed process | 없음 |
| Supabase Edge | 0.28~0.46s |
| 공인 API | 1~8초 |
| 공인 정적 `.mjs` | 캐시 MISS/DYNAMIC, 0.5s 안팎 |

### 결론

- **NCP 서버 CPU/RAM/DB 문제가 아니다.**
- 요청이 NCP에 도착하기 전, **Cloudflare → NCP 공인 인바운드 경로**에서 지연됐다.
- 정적 자산은 별도로 **Cloudflare 캐시가 안 되고 있던 문제**가 있었다.
- 해결:
  1. `.mjs/.js/.css/이미지/폰트` Cache Rule 적용
  2. `api.teojabi.com`을 **Cloudflare Tunnel**로 전환 (NCP → Cloudflare ICN 상시 연결)
  3. NCP nginx `real_ip`에 터널 로컬(`127.0.0.1`, `::1`) 추가

### 해결 후 측정

| 경로 | 결과 |
|---|---|
| `/beta/api/health` (Origin 포함) | 0.32~0.75s |
| `/beta/api/activity` (Origin 포함) | 0.26~0.30s |
| `/api/v1/users/me` (401) | 0.26~0.75s |
| `app.mjs` / `explore.mjs` | `cf-cache-status: HIT`, 0.22~0.28s |
| Tunnel | healthy, ICN05/ICN06 연결 |

> `/beta/api/*`를 `Origin` 없이 curl하면 403이 날 수 있다. 이는 beta-service의 CORS 차단이며 장애가 아니다. 브라우저는 `Origin: https://teojabi.com`을 보낸다.

---

## 3. 5분 분류 절차

### 3-1. 증상이 정적 파일인지 API인지 확인

```bash
# 정적 자산
curl -sS -D - -o /dev/null -A "Mozilla/5.0" "https://teojabi.com/app.mjs"
# cf-cache-status: HIT 이면 정상

# API (Origin 필수)
curl -sS -o /dev/null -w "http=%{http_code} total=%{time_total}s\n" \
  -A "Mozilla/5.0" -H "Origin: https://teojabi.com" \
  "https://api.teojabi.com/beta/api/health"
```

### 3-2. 공인 vs 로컬 비교

GitHub Actions에서 **Server Diagnostics**를 수동 실행한다.

- Actions → `Server Diagnostics` → Run workflow
- 결과: `server-report` 브랜치의 `.diagnostics/server-report.txt`
- 확인 항목:
  - `LOCAL API TIMING`
  - `LOCAL NGINX HTTPS TIMING`
  - `NGINX REALIP CONFIG`
  - `NGINX LIMIT LOGS`
  - `RUNNER -> PUBLIC API`

해석:

| 로컬 | 공인 | 판단 |
|---|---|---|
| 빠름 (수 ms) | 느림 (1초+) | Cloudflare/Tunnel/NCP 인바운드 경로 문제 |
| 느림 | 느림 | NCP 앱/DB/nginx 문제 |
| 정상 | 정상 | 일시적 네트워크 또는 브라우저 캐시 |

### 3-3. Tunnel 상태 확인

```bash
# NCP에서
systemctl status cloudflared --no-pager
journalctl -u cloudflared -n 100 --no-pager

# Cloudflare API (권한 있는 임시 토큰)
curl -sS -H "Authorization: Bearer $CF_API_TOKEN" \
  "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/cfd_tunnel/$CF_TUNNEL_ID"
```

정상: `status=healthy`, `remote_config=true`, `conns_active_at` 최근.

### 3-4. DNS 확인

```bash
nslookup api.teojabi.com
```

Cloudflare 프록시(CNAME)라서 일반 DNS 조회에는 Cloudflare A 레코드가 보일 수 있다. 정확한 타입은 Cloudflare Dashboard → DNS 또는 API로 확인한다.

---

## 4. 재발 시 복구 플레이북

### 시나리오 A. 정적 파일이 느리다

1. `cf-cache-status` 확인
2. `DYNAMIC`/`MISS`면 Cache Rule 존재 확인:

```bash
curl -sS -H "Authorization: Bearer $CF_API_TOKEN" \
  "https://api.cloudflare.com/client/v4/zones/$CF_ZONE_ID/rulesets/phases/http_request_cache_settings/entrypoint"
```

3. 규칙이 없으면 `scripts/apply_static_cache_rule.py`로 재적용
   - `CF_API_TOKEN`에 **Zone → Cache Rules → Edit** 권한이 필요하다.
   - 현재 Tunnel/DNS용 토큰에는 Cache Rules 권한이 없을 수 있으므로, 캐시 규칙 재적용 시에만 1일 토큰을 따로 만든다.
4. Cloudflare Dashboard → Caching → Purge Cache (필요 시)
5. `app.mjs`, `explore.mjs`, `styles.css`를 두 번 요청해 두 번째 `HIT` 확인

Cache Rule 조건:

- host: `teojabi.com`, `www.teojabi.com`
- path ends: `.mjs`, `.js`, `.css`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.svg`, `.webp`, `.ico`, `.woff`, `.woff2`, `.ttf`
- 또는 `/assets/` 시작
- Edge TTL 86400초, Browser TTL 3600초

### 시나리오 B. API가 느리다 (Tunnel은 정상)

1. 3-2에서 로컬은 빠른지 확인
2. 로컬이 빠르면 Cloudflare→Tunnel 구간 또는 NCP 아웃바운드 품질 문제
3. `journalctl -u cloudflared`에서 재연결/에러 확인
4. Cloudflare Dashboard → Networking → Tunnels에서 `teojabi-api` healthy 확인
5. NCP에서 Cloudflare ICN으로의 아웃바운드 확인:

```bash
curl -sS -o /dev/null -w "%{http_code} %{time_total}s\n" https://www.cloudflare.com/cdn-cgi/trace
```

6. 임시 완화:
   - `systemctl restart cloudflared`
   - 필요 시 `Cloudflare Tunnel Setup` 워크플로 재실행 (idempotent)
7. 그래도 지속되면 아래 대안 검토 (Argo / direct / NCP 네트워크)

### 시나리오 C. Tunnel이 죽었거나 502/1033

1. `systemctl restart cloudflared`
2. 실패 시 서비스 재설치:

```bash
sudo cloudflared service uninstall
sudo cloudflared service install "$CF_TUNNEL_TOKEN"
sudo systemctl enable --now cloudflared
```

`CF_TUNNEL_TOKEN`은 GitHub Secret에만 있다. 터미널 히스토리/로그에 남기지 않는다.
가장 안전한 방법은 **Actions → Cloudflare Tunnel Setup → Run workflow** 재실행이다.

> **2026-12-07 재발 사례**: NCP의 `/etc/cloudflared/token`이 없어져 `cloudflared`가 5초마다 재시작했고, API는 1033/530, 로그인은 실패했다. `Cloudflare Tunnel Setup` 재실행으로 GitHub Secret에서 토큰을 복원해 해결했다. **이 파일은 절대 삭제하지 않는다.** 삭제된 경우 위 워크플로가 자동으로 다시 만든다.

3. 즉시 복구가 필요하면 DNS를 기존 A 레코드로 임시 롤백:

```text
api.teojabi.com A 49.50.130.137 (proxied)
```

- 기존 경로는 다시 느릴 수 있지만 서비스는 살아난다.
- Tunnel을 고친 뒤 다시 CNAME으로 전환한다.
- NCP 443이 열려 있어야 A 레코드 롤백이 동작한다.

### 시나리오 D. NCP 로컬도 느리다

1. `pm2 list`, `pm2 logs --lines 100`
2. `free -m`, `df -h`, `uptime`
3. `/api/health`는 빠른데 `/api/v1/users/me`가 느리면 DB/인증 경로
4. Supabase 대시보드에서 DB CPU/connection/temp 확인
5. 임시: PM2 재시작, 느린 쿼리 확인
6. 근본: 인증 캐시, 커넥션 풀, 인덱스, 필요 시 compute 업그레이드 (비용 승인 후)

### 시나리오 E. 403 Forbidden

- `/beta/api/*`를 Origin 없이 호출한 경우 정상적인 CORS 차단
- 브라우저 요청인데 403이면:
  - `Origin: https://teojabi.com` 포함 여부
  - Cloudflare WAF/Security Events
  - beta-service 로그
- `cf-mitigated: challenge`가 있으면 Cloudflare Bot/WAF 이슈

---

## 5. 대안 비교

| 대안 | 비용 | 장점 | 단점 | 사용 시점 |
|---|---|---|---|---|
| **Cloudflare Tunnel (현재)** | 무료 | 공인 인바운드 경로 우회, origin IP 숨김, 무료 | cloudflared 데몬/토큰 관리 | 기본값 |
| **Argo Smart Routing** | 유료 (소액 + 트래픽) | 데몬 없이 경로 최적화, 설정 간단 | 비용, 효과는 경로 상태에 따라 다름 | Tunnel이 부담스럽거나 함께 쓸 때 |
| **DNS-only 직결** | 무료 | 한국 사용자 지연 최소 가능 | WAF/DDoS/origin 숨김 포기, 443 공개 | Tunnel/Cloudflare 경로가 모두 나쁠 때 임시 |
| **NCP 네트워크/플랜 업그레이드** | 유료 | 근본 네트워크 품질 개선 가능 | 비용, 효과 불확실 | Tunnel도 느릴 때 |
| **Cloudflare Worker + Smart Placement** | 무료/유료 | Tunnel 불가 시 대안, 코드 제어 | 인증/쿠키/CORS 프록시 복잡 | Tunnel 장기 장애 |
| **Cloudflare Load Balancer / 다중 origin** | 유료 | 장애 조치/HA | 구성 복잡, 비용 | 서비스 중요도 상승 시 |
| **앱 레벨 캐시/인증 캐시** | 무료 | DB/API 호출 감소 | 네트워크 지연은 못 고침 | NCP 로컬이 느릴 때 |
| **API를 Supabase Edge로 이전** | 비용/공수 큼 | Edge 지연 낮음 | 인증/DB/코드 이전 | 장기 아키텍처 변경 |

### 권장 순서

1. 현재 **Cloudflare Tunnel 유지**
2. Tunnel 경로 자체가 나빠지면 **Argo** 검토
3. Cloudflare를 우회해야 하면 **DNS-only 직결**을 임시 적용하되 보안 영향 승인
4. NCP 로컬이 느리면 **앱 캐시/DB 최적화** 후 compute
5. 트래픽/중요도가 커지면 **Load Balancer + 다중 origin**

---

## 6. 모니터링 / 조기 경보

### 6-1. 수동 스크립트

```bash
python scripts/check_api_latency.py
python scripts/check_api_latency.py --samples 10 --threshold 1.0
```

- `health 200`, `activity 200`, `users/me 401`, `app.mjs 200` 기대
- 중앙값이 threshold를 넘으면 exit 1
- `app.mjs`가 `HIT`가 아니면 경고

### 6-2. GitHub Actions 예약 점검

`.github/workflows/api-latency-check.yml`

- 30분마다 공인 API/정적 지연 측정
- 임계값 초과 시 워크플로 실패 → GitHub 알림
- 수동 실행도 가능

> 알림을 받으려면 GitHub 알림 설정에서 Actions 실패 알림을 켜둔다. 불필요하면 schedule을 주석 처리한다.

### 6-3. Cloudflare / NCP

- Cloudflare Analytics: 요청 수, 캐시 비율, 5xx
- Cloudflare Security Events: Challenge/Block 급증
- NCP 모니터링: 네트워크 in/out, CPU, disk
- nginx `$request_time` / `$upstream_response_time` 로그 추가 권장

nginx timing log 예시:

```nginx
log_format timed '$remote_addr - $request $status '
                 'rt=$request_time urt=$upstream_response_time '
                 'ua="$http_user_agent"';
access_log /var/log/nginx/access.log timed;
```

적용 후 `nginx -t && systemctl reload nginx`.

---

## 7. 보안 / 운영 규칙

- Cloudflare API 토큰은 필요한 권한만, **1일 TTL**, 작업 후 Revoke
- 토큰 파일은 `.gitignore` 대상 (`cloudflare*.txt`)이며 커밋 금지
- **삭제해도 되는 것**: Cloudflare API 토큰(`cloudflare.txt`)
- **삭제하면 안 되는 것**: GitHub Secret `CF_TUNNEL_TOKEN`, NCP `/etc/cloudflared/token` (터널 토큰)
- Tunnel 토큰은 GitHub Secret `CF_TUNNEL_TOKEN`과 NCP `/etc/cloudflared/token`에만 존재
- Tunnel 토큰이 의심되면 Cloudflare Dashboard에서 터널 토큰 회전 후 워크플로 재실행
- NCP nginx `real_ip`는 Cloudflare 대역 + `127.0.0.1`/`::1`만 신뢰
- Tunnel 안정화 후 NCP 443/80 공인 인바운드를 닫는 것을 권장 (A 레코드 롤백을 당분간 유지하려면 443 유지)
- `/beta/api/*`는 Origin 헤더가 없으면 403이 정상

---

## 8. 변경 이력

| 날짜 | 변경 |
|---|---|
| 2026-12-01 | 정적 `.mjs` Cache Rule 적용, Cloudflare Tunnel 전환, nginx real IP 보정, 런북/점검 스크립트 추가 |
| 2026-12-07 | `/etc/cloudflared/token` 유실로 Tunnel 1033/530 발생. Tunnel Setup 강제 재설치로 복구. 점검 스크립트에 Tunnel 장애 힌트 추가 |
