-- 2027-01-02 네이버 부동산 임대 매물(전세/월세) 수집 테이블
-- 금액은 원(KRW) 정수. 매매 public.naver와 분리해 기존 매매 검색에 영향을 주지 않는다.

CREATE TABLE IF NOT EXISTS public.naver_rent (
  "매물번호" varchar(50) PRIMARY KEY,
  "거래유형" varchar(10) NOT NULL CHECK ("거래유형" IN ('전세','월세')),
  "보증금" bigint NOT NULL DEFAULT 0,
  "월세" bigint NOT NULL DEFAULT 0,
  "관리비" bigint,
  "대지면적" numeric(10,2),
  "연면적" numeric(10,2),
  "전용면적" numeric(10,2),
  "층정보" varchar(40),
  "구" varchar(50),
  "동" varchar(50),
  lat numeric(10,6),
  lng numeric(10,6),
  geom geometry(Point,5174),
  "매물특징" varchar,
  "상태" varchar(10) NOT NULL DEFAULT '유지',
  pnu varchar(20),
  first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS naver_rent_status_idx ON public.naver_rent ("상태");
CREATE INDEX IF NOT EXISTS naver_rent_gu_dong_idx ON public.naver_rent ("구", "동");
CREATE INDEX IF NOT EXISTS naver_rent_geom_idx ON public.naver_rent USING gist (geom);

CREATE TABLE IF NOT EXISTS public.teojabi_naver_rent_sync_state (
  id integer PRIMARY KEY,
  completed_at timestamptz NOT NULL DEFAULT now(),
  deletion_allowed boolean NOT NULL DEFAULT false,
  run_id text
);

ALTER TABLE public.naver_rent ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.teojabi_naver_rent_sync_state ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.naver_rent, public.teojabi_naver_rent_sync_state FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.naver_rent, public.teojabi_naver_rent_sync_state FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON public.naver_rent, public.teojabi_naver_rent_sync_state TO service_role';
  END IF;
END $$;
