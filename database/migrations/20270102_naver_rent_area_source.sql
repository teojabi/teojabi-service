-- 전용면적 출처 기록: api(원천 제공), description(매물 설명에서 파싱)
ALTER TABLE public.naver_rent
  ADD COLUMN IF NOT EXISTS "전용면적_출처" varchar(20);
