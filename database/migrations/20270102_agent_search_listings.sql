-- 2027-01-02 에이전트 공개 매물 검색 RPC (Phase 1)
-- 승인 범위: 읽기 전용 RPC 1개. 프론트엔드 UI 변경 없음.
-- 계약:
--   - 공개 매물: public.naver 중 상태가 '유지'/'신규'인 행만
--   - 주소·PNU·원 단위 가격 포함 (무료 공개 범위)
--   - 외부 출처 메타데이터(source, retrieved_at, updated_at, freshness_status) 포함
--   - verification_required + disclaimer 기본 포함
--   - 페이지 크기 1~50으로 제한
-- Supabase 운영 DB와 로컬 검증 DB에 적용한다. (실제 적용은 배포 절차에서 수행)

DROP FUNCTION IF EXISTS public.teojabi_agent_search_listings(
  text[], text, text, bigint, text, numeric, numeric, text[], numeric, text, integer, integer
);
DROP FUNCTION IF EXISTS public.teojabi_agent_search_listings(
  text[], text, text, bigint, text, numeric, numeric, text[], numeric, text, integer, integer, boolean, boolean, boolean
);

CREATE OR REPLACE FUNCTION public.teojabi_agent_search_listings(
  p_districts text[] DEFAULT NULL,
  p_dong text DEFAULT NULL,
  p_q text DEFAULT NULL,
  p_budget_won bigint DEFAULT NULL,
  p_kind text DEFAULT NULL,
  p_min_area_m2 numeric DEFAULT NULL,
  p_max_area_m2 numeric DEFAULT NULL,
  p_zones text[] DEFAULT NULL,
  p_min_road_width_m numeric DEFAULT NULL,
  p_sort text DEFAULT 'price',
  p_page integer DEFAULT 1,
  p_size integer DEFAULT 20,
  p_exclude_education boolean DEFAULT false,
  p_exclude_heritage boolean DEFAULT false,
  p_only_tourism boolean DEFAULT false,
  p_only_tourist_special boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
AS $function$
DECLARE
  v_page integer := least(greatest(coalesce(p_page, 1), 1), 500);
  v_size integer := least(greatest(coalesce(p_size, 20), 1), 50);
  v_sort text := lower(coalesce(nullif(trim(p_sort), ''), 'price'));
  v_q text := left(nullif(trim(coalesce(p_q, '')), ''), 80);
  v_dong text := left(nullif(trim(coalesce(p_dong, '')), ''), 40);
  v_kind text := nullif(lower(trim(coalesce(p_kind, ''))), '');
  v_districts text[] := array(
    select trim(x) from unnest(coalesce(p_districts, '{}'::text[])) x where trim(x) <> '' limit 25
  );
  v_zones text[] := array(
    select trim(x) from unnest(coalesce(p_zones, '{}'::text[])) x where trim(x) <> '' limit 10
  );
  v_batch_at timestamptz;
  v_top_updated_at timestamptz;
  v_top_freshness text;
  v_result jsonb;
BEGIN
  if v_sort not in ('price', 'area', 'recent') then
    v_sort := 'price';
  end if;
  if v_kind not in ('land', 'building') then
    v_kind := null;
  end if;

  -- naver에는 행별 마지막 수집 시각이 없어, 일일 수집 배치 완료 시각을
  -- 현재 재고의 retrieved_at/updated_at 기준으로 사용한다.
  if to_regclass('public.teojabi_naver_sync_state') is not null then
    execute 'select completed_at from public.teojabi_naver_sync_state where id = 1 limit 1'
      into v_batch_at;
  end if;

  with base as (
    select
      n."매물번호"::text as source_id,
      n."상태"::text as listing_status,
      n."구"::text as district,
      n."동"::text as neighborhood,
      n."대지위치"::text as address,
      case when n.pnu ~ '^[0-9]{19}$' then n.pnu else null end as pnu,
      case
        when n.pnu is null or n.pnu = '' then 'missing'
        when n.pnu ~ '^[0-9]{19}$' then 'valid'
        else 'invalid'
      end as pnu_status,
      n.lat as lat,
      n.lng as lng,
      n."거래가격" as price_source_value,
      case
        when n."거래가격" is not null and n."거래가격" > 0
        then round(n."거래가격" * 100000000)::bigint
      end as price_won,
      n."대지면적" as land_area_m2,
      n."연면적" as floor_area_m2,
      n."층정보"::text as floor_info,
      n."주용도코드명"::text as usage_name,
      case when n."주용도코드명" = '토지' then 'land' else 'building' end as kind,
      n."용도지역"::text as zoning,
      n."도로폭_m" as road_width_m,
      n."사용승인일자"::text as approval_date,
      n."매물특징"::text as description,
      zf.education as zone_education,
      zf.heritage as zone_heritage,
      zf.tourism as zone_tourism,
      zf.tourist_special as zone_tourist_special,
      (zf.pnu is not null) as flags_found,
      n.first_seen_at,
      coalesce(v_batch_at, n.first_seen_at) as updated_at,
      case
        when v_batch_at is null then 'unknown'
        when v_batch_at > now() + interval '1 hour' then 'unknown'
        when now() - v_batch_at <= interval '72 hours' then 'fresh'
        else 'stale'
      end as freshness_status,
      case when v_batch_at is null then 'first_seen_at' else 'batch_completed_at' end as freshness_basis
    from public.naver n
    left join public.parcel_zone_flags zf on zf.pnu = n.pnu
    where n."상태" in ('유지', '신규')
      and n.lat is not null
      and n.lng is not null
      and n."거래가격" is not null
      and n."거래가격" > 0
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
        or b.usage_name ilike '%' || v_q || '%'
        or b.source_id = v_q
        or (b.pnu is not null and b.pnu = v_q)
      )
      and (p_budget_won is null or b.price_won <= p_budget_won)
      and (v_kind is null or b.kind = v_kind)
      and (p_min_area_m2 is null or b.land_area_m2 >= p_min_area_m2)
      and (p_max_area_m2 is null or b.land_area_m2 <= p_max_area_m2)
      and (
        cardinality(v_zones) = 0
        or exists (
          select 1 from unnest(v_zones) z
          where b.zoning ilike '%' || z || '%'
        )
      )
      and (p_min_road_width_m is null or b.road_width_m >= p_min_road_width_m)
      and (not coalesce(p_exclude_education, false) or b.zone_education is false)
      and (not coalesce(p_exclude_heritage, false) or b.zone_heritage is false)
      and (not coalesce(p_only_tourism, false) or b.zone_tourism is true)
      and (not coalesce(p_only_tourist_special, false) or b.zone_tourist_special is true)
  ),
  counted as (
    select count(*)::int as total from filtered
  ),
  ordered as (
    select
      f.*,
      row_number() over (
        order by
          case when v_sort = 'area' then f.land_area_m2 end desc nulls last,
          case when v_sort = 'recent' then f.updated_at end desc nulls last,
          f.price_won asc nulls last,
          f.source_id asc
      ) as rn
    from filtered f
  ),
  page_rows as (
    select *
    from ordered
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
          'source_id', 'address', 'pnu', 'land_area_m2', 'floor_area_m2',
          'district', 'neighborhood', 'lat', 'lng', 'zoning', 'road_width_m',
          'approval_date', 'usage_name'
        ),
        'derived_fields', jsonb_build_object(
          'id', 'listing:<매물번호>',
          'price_won', '거래가격(억원) × 100,000,000 반올림',
          'price_display', 'price_won 표시용 문자열',
          'pnu_status', 'pnu 19자리 형식 검사',
          'zone_flags', 'parcel_zone_flags 공간 플래그(교육보호구역·문화재보존구역·관광숙박특화구역·관광특구)',
          'freshness_status', '일일 수집 배치 완료 시각 기준 72시간'
        ),
        'units', jsonb_build_object(
          'price_won', 'KRW',
          'price_source_value', '억원',
          'land_area_m2', '㎡',
          'floor_area_m2', '㎡',
          'road_width_m', 'm'
        ),
        'retrieved_at_basis', case when v_batch_at is null then 'first_seen_at' else 'batch_completed_at' end
      ),
      'rows', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', 'listing:' || p.source_id,
            'source', 'external_listing',
            'source_type', 'external_listing',
            'source_id', p.source_id,
            'listing_status', p.listing_status,
            'address', p.address,
            'pnu', p.pnu,
            'pnu_status', p.pnu_status,
            'district', p.district,
            'neighborhood', p.neighborhood,
            'lat', p.lat,
            'lng', p.lng,
            'location_status', 'pin-estimated',
            'price_won', p.price_won,
            'price_display', case
              when p.price_won is null then null
              when p.price_won >= 100000000 then
                (p.price_won / 100000000)::text || '억' ||
                case
                  when p.price_won % 100000000 = 0 then '원'
                  when p.price_won % 100000000 < 10000 then
                    ' ' || to_char(p.price_won % 100000000, 'FM999,999,999') || '원'
                  else
                    ' ' || to_char((p.price_won % 100000000) / 10000, 'FM999,999,999') || '만원'
                end
              when p.price_won >= 10000 then
                to_char(p.price_won / 10000, 'FM999,999,999') || '만원'
              else
                to_char(p.price_won, 'FM999,999,999') || '원'
            end,
            'price_source_value', p.price_source_value,
            'price_source_unit', '억원',
            'land_area_m2', p.land_area_m2,
            'floor_area_m2', p.floor_area_m2,
            'kind', p.kind,
            'usage_name', p.usage_name,
            'floor_info', p.floor_info,
            'zoning', p.zoning,
            'road_width_m', p.road_width_m,
            'approval_date', p.approval_date,
            'description', left(coalesce(p.description, ''), 300),
            'zone_flags', jsonb_build_object(
              'education', p.zone_education,
              'heritage', p.zone_heritage,
              'tourism_accommodation', p.zone_tourism,
              'tourism', p.zone_tourism,
              'tourist_special', p.zone_tourist_special
            ),
            'zone_flag_labels', to_jsonb(array_remove(ARRAY[
              case when p.zone_education is true then '교육보호구역' end,
              case when p.zone_heritage is true then '문화재보존구역' end,
              case when p.zone_tourism is true then '관광숙박특화구역' end,
              case when p.zone_tourist_special is true then '관광특구' end
            ], NULL)),
            'zone_flags_status', case when p.flags_found then 'known' else 'unknown' end,
            'first_seen_at', p.first_seen_at,
            'retrieved_at', p.updated_at,
            'updated_at', p.updated_at,
            'freshness_status', p.freshness_status,
            'freshness_basis', p.freshness_basis,
            'verification_required', true
          )
          order by p.rn
        )
        from page_rows p
      ), '[]'::jsonb)
    )
  into v_top_updated_at, v_top_freshness, v_result;

  return v_result;
END;
$function$;

-- 공개 Edge Function/백엔드는 service_role로만 이 함수를 호출한다.
-- Supabase 기본값은 public 스키마 함수에 anon/authenticated 실행 권한을 줄 수 있으므로
-- PUBLIC뿐 아니라 anon/authenticated에서도 명시적으로 회수한다.
REVOKE ALL ON FUNCTION public.teojabi_agent_search_listings(
  text[], text, text, bigint, text, numeric, numeric, text[], numeric, text, integer, integer, boolean, boolean, boolean, boolean
) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.teojabi_agent_search_listings(text[], text, text, bigint, text, numeric, numeric, text[], numeric, text, integer, integer, boolean, boolean, boolean, boolean) FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.teojabi_agent_search_listings(text[], text, text, bigint, text, numeric, numeric, text[], numeric, text, integer, integer, boolean, boolean, boolean, boolean) FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.teojabi_agent_search_listings(text[], text, text, bigint, text, numeric, numeric, text[], numeric, text, integer, integer, boolean, boolean, boolean, boolean) TO service_role';
  END IF;
END $$;
