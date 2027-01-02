-- 2027-01-02 에이전트 API 키 / 사용량 (무료 개방, 가입 사용자 전용)
-- 초기 출시 정책: 모든 도구 무료. 가입 기반 키 발급 + 호출량 제한으로만 남용을 막는다.
-- 과금/결제/크레딧 차감 로직은 넣지 않는다. tier는 향후 전환을 위한 예약 컬럼이다.
-- 원칙: API 키는 해시만 저장하고, 발급 응답에서만 원문을 1회 노출한다.

CREATE TABLE IF NOT EXISTS public.api_key (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  key_prefix text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  label text,
  scopes text[] NOT NULL DEFAULT '{read}',
  tier text NOT NULL DEFAULT 'free',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
ALTER TABLE public.api_key ADD COLUMN IF NOT EXISTS tier text NOT NULL DEFAULT 'free';
CREATE INDEX IF NOT EXISTS api_key_user_idx ON public.api_key(user_id);
CREATE INDEX IF NOT EXISTS api_key_status_idx ON public.api_key(status);

CREATE TABLE IF NOT EXISTS public.api_usage_daily (
  api_key_id uuid NOT NULL REFERENCES public.api_key(id) ON DELETE CASCADE,
  usage_date date NOT NULL DEFAULT ((now() AT TIME ZONE 'Asia/Seoul')::date),
  calls integer NOT NULL DEFAULT 0,
  unique_targets integer NOT NULL DEFAULT 0,
  PRIMARY KEY (api_key_id, usage_date)
);

ALTER TABLE public.api_key ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.api_usage_daily ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.api_key, public.api_usage_daily FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.api_key, public.api_usage_daily FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON public.api_key, public.api_usage_daily TO service_role';
  END IF;
END $$;

-- 키 해시 검증 + 마지막 사용 시각/일별 호출 수를 한 트랜잭션으로 갱신한다.
-- Edge Function은 service_role로만 이 함수를 호출한다.
CREATE OR REPLACE FUNCTION public.teojabi_agent_api_key_verify(p_key_hash text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
AS $function$
DECLARE
  v_key public.api_key%ROWTYPE;
  v_today date := (now() AT TIME ZONE 'Asia/Seoul')::date;
  v_calls integer;
BEGIN
  IF p_key_hash IS NULL OR length(trim(p_key_hash)) <> 64 THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;

  SELECT * INTO v_key
  FROM public.api_key
  WHERE key_hash = p_key_hash AND status = 'active'
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;

  UPDATE public.api_key SET last_used_at = now() WHERE id = v_key.id;

  INSERT INTO public.api_usage_daily (api_key_id, usage_date, calls)
  VALUES (v_key.id, v_today, 1)
  ON CONFLICT (api_key_id, usage_date)
  DO UPDATE SET calls = public.api_usage_daily.calls + 1
  RETURNING calls INTO v_calls;

  RETURN jsonb_build_object(
    'status', 'ok',
    'key_id', v_key.id::text,
    'user_id', v_key.user_id,
    'tier', v_key.tier,
    'calls_today', v_calls
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.teojabi_agent_api_key_verify(text) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.teojabi_agent_api_key_verify(text) FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.teojabi_agent_api_key_verify(text) FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.teojabi_agent_api_key_verify(text) TO service_role';
  END IF;
END $$;
