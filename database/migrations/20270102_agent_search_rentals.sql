-- 2027-01-02 에이전트 임대 매물 검색 RPC
-- public.naver_rent의 활성 매물(유지/신규)을 읽기 전용으로 반환한다.
-- 금액은 원(KRW) 정수, 표시 문자열은 *_display로 함께 제공한다.

CREATE OR REPLACE FUNCTION public.teojabi_won_text(v bigint)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $function$
  SELECT CASE
    WHEN v IS NULL OR v <= 0 THEN NULL
    WHEN v >= 100000000 THEN
      (v / 100000000)::text || '억' ||
      CASE
        WHEN v % 100000000 = 0 THEN '원'
        WHEN v % 100000000 < 10000 THEN ' ' || to_char(v % 100000000, 'FM999,999,999') || '원'
        ELSE ' ' || to_char((v % 100000000) / 10000, 'FM999,999,999') || '만원'
      END
    WHEN v >= 10000 THEN to_char(v / 10000, 'FM999,999,999') || '만원'
    ELSE to_char(v, 'FM999,999,999') || '원'
  END
$function$;

DROP FUNCTION IF EXISTS public.teojabi_agent_search_rentals(
  text[], text, text, text, bigint, bigint, bigint, bigint, numeric, numeric, text, integer, integer
);

CREATE OR REPLACE FUNCTION public.teojabi_agent_search_rentals(
  p_districts text[] DEFAULT NULL,
  p_dong text DEFAULT NULL,
  p_q text DEFAULT NULL,
  p_deal_type text DEFAULT NULL,
  p_min_deposit_won bigint DEFAULT NULL,
  p_max_deposit_won bigint DEFAULT NULL,
  p_min_monthly_rent_won bigint DEFAULT NULL,
  p_max_monthly_rent_won bigint DEFAULT NULL,
  p_min_area_m2 numeric DEFAULT NULL,
  p_max_area_m2 numeric DEFAULT NULL,
  p_sort text DEFAULT 'deposit',
  p_page integer DEFAULT 1,
  p_size integer DEFAULT 20
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $function$
DECLARE
  v_page integer := least(greatest(coalesce(p_page, 1), 1), 500);
  v_size integer := least(greatest(coalesce(p_size, 20), 1), 50);
  v_sort text := lower(coalesce(nullif(trim(p_sort), ''), 'deposit'));
  v_q text := left(nullif(trim(coalesce(p_q, '')), ''), 80);
  v_dong text := left(nullif(trim(coalesce(p_dong, '')), ''), 40);
  v_deal_type text := CASE lower(trim(coalesce(p_deal_type, '')))
    WHEN '전세' THEN '전세'
    WHEN '월세' THEN '월세'
    WHEN 'jeonse' THEN '전세'
    WHEN 'monthly' THEN '월세'
    ELSE NULL
  END;
  v_districts text[] := array(
    select trim(x) from unnest(coalesce(p_districts, '{}'::text[])) x where trim(x) <> '' limit 25
  );
  v_batch_at timestamptz;
  v_updated_at timestamptz;
  v_freshness text;
  v_freshness_basis text;
  v_result jsonb;
BEGIN
  if v_sort not in ('deposit', 'rent', 'area', 'recent') then
    v_sort := 'deposit';
  end if;

  if to_regclass('public.teojabi_naver_rent_sync_state') is not null then
    execute 'select completed_at from public.teojabi_naver_rent_sync_state where id = 1 limit 1'
      into v_batch_at;
  end if;

  with base as (
    select
      n."매물번호"::text as source_id,
      n."상태"::text as listing_status,
      n."거래유형"::text as deal_type,
      n."구"::text as district,
      n."동"::text as neighborhood,
      trim(concat_ws(' ', '서울특별시', nullif(n."구"::text, ''), nullif(n."동"::text, ''))) as address,
      case when n.pnu ~ '^[0-9]{19}$' then n.pnu else null end as pnu,
      n.lat as lat,
      n.lng as lng,
      coalesce(n."보증금", 0)::bigint as deposit_won,
      coalesce(n."월세", 0)::bigint as monthly_rent_won,
      n."관리비"::bigint as management_fee_won,
      nullif(n."전용면적", 0) as exclusive_area_m2,
      n."대지면적" as land_area_m2,
      n."연면적" as floor_area_m2,
      greatest(coalesce(nullif(n."전용면적", 0), n."연면적", n."대지면적", 0), 0) as area_m2,
      case
        when nullif(n."전용면적", 0) is not null then 'exclusive'
        when n."연면적" is not null then 'floor'
        when n."대지면적" is not null then 'land'
        else 'unknown'
      end as area_basis,
      n."층정보"::text as floor_info,
      n."매물특징"::text as description,
      n.first_seen_at,
      coalesce(v_batch_at, n.updated_at, n.first_seen_at) as updated_at,
      case
        when v_batch_at is null then 'unknown'
        when v_batch_at > now() + interval '1 hour' then 'unknown'
        when now() - v_batch_at <= interval '72 hours' then 'fresh'
        else 'stale'
      end as freshness_status
    from public.naver_rent n
    where n."상태" in ('유지', '신규')
      and (coalesce(n."보증금", 0) > 0 or coalesce(n."월세", 0) > 0)
  ),
  filtered as (
    select b.*
    from base b
    where (cardinality(v_districts) = 0 or b.district = any(v_districts))
      and (v_dong is null or b.neighborhood ilike '%' || v_dong || '%')
      and (
        v_q is null
        or b.address ilike '%' || v_q || '%'
        or b.neighborhood ilike '%' || v_q || '%'
        or b.description ilike '%' || v_q || '%'
        or b.source_id = v_q
        or (b.pnu is not null and b.pnu = v_q)
      )
      and (v_deal_type is null or b.deal_type = v_deal_type)
      and (p_min_deposit_won is null or b.deposit_won >= p_min_deposit_won)
      and (p_max_deposit_won is null or b.deposit_won <= p_max_deposit_won)
      and (p_min_monthly_rent_won is null or b.monthly_rent_won >= p_min_monthly_rent_won)
      and (p_max_monthly_rent_won is null or b.monthly_rent_won <= p_max_monthly_rent_won)
      and (p_min_area_m2 is null or b.area_m2 >= p_min_area_m2)
      and (p_max_area_m2 is null or b.area_m2 <= p_max_area_m2)
  ),
  counted as (
    select count(*)::int as total from filtered
  ),
  ordered as (
    select
      f.*,
      row_number() over (
        order by
          case when v_sort = 'rent' then f.monthly_rent_won end asc nulls last,
          case when v_sort = 'area' then f.area_m2 end desc nulls last,
          case when v_sort = 'recent' then f.updated_at end desc nulls last,
          case when v_sort = 'deposit' then f.deposit_won end asc nulls last,
          f.monthly_rent_won asc nulls last,
          f.deposit_won asc nulls last,
          f.source_id asc
      ) as rn
    from filtered f
  ),
  page_rows as (
    select * from ordered
    where rn > (v_page - 1) * v_size and rn <= v_page * v_size
  )
  select
    coalesce(v_batch_at, (select max(first_seen_at) from base)),
    case
      when v_batch_at is null then 'unknown'
      when v_batch_at > now() + interval '1 hour' then 'unknown'
      when now() - v_batch_at <= interval '72 hours' then 'fresh'
      else 'stale'
    end,
    case when v_batch_at is null then 'first_seen_at' else 'batch_completed_at' end,
    jsonb_build_object(
      'status', 'ready',
      'source', 'external_listing',
      'source_type', 'external_listing',
      'retrieved_at', coalesce(v_batch_at, (select max(first_seen_at) from base)),
      'updated_at', coalesce(v_batch_at, (select max(first_seen_at) from base)),
      'freshness_status', case
        when v_batch_at is null then 'unknown'
        when v_batch_at > now() + interval '1 hour' then 'unknown'
        when now() - v_batch_at <= interval '72 hours' then 'fresh'
        else 'stale'
      end,
      'freshness_basis', case when v_batch_at is null then 'first_seen_at' else 'batch_completed_at' end,
      'verification_required', true,
      'disclaimer', '공시·원문 기반 사실 요약이며, 실제 거래·입찰 전 공식 등기/현장 확인이 필요합니다.',
      'total', (select total from counted),
      'page', v_page,
      'size', v_size,
      'has_more', (select total from counted) > v_page * v_size,
      'provenance', jsonb_build_object(
        'source', 'external_listing',
        'source_type', 'external_listing',
        'original_fields', jsonb_build_array(
          'source_id', 'deal_type', 'deposit_won', 'monthly_rent_won', 'management_fee_won',
          'exclusive_area_m2', 'land_area_m2', 'floor_area_m2', 'floor_info',
          'district', 'neighborhood', 'lat', 'lng', 'description'
        ),
        'derived_fields', jsonb_build_object(
          'id', 'rental:<매물번호>',
          'address', '서울특별시 + 자치구 + 법정동 (동 단위 주소)',
          'deposit_display', '보증금 원 단위 표시 문자열',
          'monthly_rent_display', '월세 원 단위 표시 문자열',
          'management_fee_display', '관리비 원 단위 표시 문자열',
          'area_m2', '전용면적 → 연면적 → 대지면적 순 우선값',
          'freshness_status', '임대 일일 수집 배치 완료 시각 기준 72시간'
        ),
        'units', jsonb_build_object(
          'deposit_won', 'KRW',
          'monthly_rent_won', 'KRW',
          'management_fee_won', 'KRW',
          'exclusive_area_m2', '㎡',
          'land_area_m2', '㎡',
          'floor_area_m2', '㎡',
          'area_m2', '㎡'
        ),
        'retrieved_at_basis', case when v_batch_at is null then 'first_seen_at' else 'batch_completed_at' end
      ),
      'rows', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', 'rental:' || p.source_id,
            'source', 'external_listing',
            'source_type', 'external_listing',
            'source_id', p.source_id,
            'listing_status', p.listing_status,
            'deal_type', p.deal_type,
            'deposit_won', p.deposit_won,
            'deposit_display', public.teojabi_won_text(p.deposit_won),
            'monthly_rent_won', p.monthly_rent_won,
            'monthly_rent_display', public.teojabi_won_text(p.monthly_rent_won),
            'management_fee_won', p.management_fee_won,
            'management_fee_display', public.teojabi_won_text(p.management_fee_won),
            'exclusive_area_m2', p.exclusive_area_m2,
            'land_area_m2', p.land_area_m2,
            'floor_area_m2', p.floor_area_m2,
            'area_m2', p.area_m2,
            'area_basis', p.area_basis,
            'floor_info', p.floor_info,
            'address', p.address,
            'address_precision', 'neighborhood',
            'district', p.district,
            'neighborhood', p.neighborhood,
            'pnu', p.pnu,
            'lat', p.lat,
            'lng', p.lng,
            'location_status', 'pin-estimated',
            'description', left(coalesce(p.description, ''), 300),
            'first_seen_at', p.first_seen_at,
            'retrieved_at', p.updated_at,
            'updated_at', p.updated_at,
            'freshness_status', p.freshness_status,
            'freshness_basis', case when v_batch_at is null then 'first_seen_at' else 'batch_completed_at' end,
            'verification_required', true
          )
          order by p.rn
        )
        from page_rows p
      ), '[]'::jsonb)
    )
  into v_updated_at, v_freshness, v_freshness_basis, v_result;

  return v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.teojabi_won_text(bigint) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.teojabi_won_text(bigint) FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.teojabi_won_text(bigint) FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.teojabi_won_text(bigint) TO service_role';
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.teojabi_agent_search_rentals(
  text[], text, text, text, bigint, bigint, bigint, bigint, numeric, numeric, text, integer, integer
) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.teojabi_agent_search_rentals(text[], text, text, text, bigint, bigint, bigint, bigint, numeric, numeric, text, integer, integer) FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.teojabi_agent_search_rentals(text[], text, text, text, bigint, bigint, bigint, bigint, numeric, numeric, text, integer, integer) FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.teojabi_agent_search_rentals(text[], text, text, text, bigint, bigint, bigint, bigint, numeric, numeric, text, integer, integer) TO service_role';
  END IF;
END $$;
