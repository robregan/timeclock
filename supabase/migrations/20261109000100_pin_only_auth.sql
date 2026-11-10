-- ShiftClock PIN-only authentication foundation.
-- Reproduces objects initially developed through the Supabase SQL Editor.
-- Does NOT revoke permissions from legacy PIN-based RPCs, enforce unique PINs,
-- or complete the production security migration. Review before deployment.

CREATE SCHEMA IF NOT EXISTS private;

CREATE TABLE IF NOT EXISTS private.employee_pin_login_limits (
  bucket_key text PRIMARY KEY,
  window_start timestamptz NOT NULL,
  attempts integer NOT NULL
);

ALTER TABLE private.employee_pin_login_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE private.employee_pin_login_limits FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.lookup_clockable_employee_by_pin(
  p_pin text
)
RETURNS TABLE (
  id uuid,
  name text,
  role text,
  can_clock boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  WITH matches AS (
    SELECT
      e.id,
      e.name,
      e.role,
      e.can_clock,
      COUNT(*) OVER () AS match_count
    FROM public.employees AS e
    WHERE e.active = true
      AND e.can_clock = true
      AND p_pin ~ '^[0-9]{4}$'
      AND e.pin_hash IS NOT NULL
      AND e.pin_hash = extensions.crypt(p_pin, e.pin_hash)
  )
  SELECT
    m.id,
    m.name,
    m.role,
    m.can_clock
  FROM matches AS m
  WHERE m.match_count = 1;
$function$;

REVOKE ALL ON FUNCTION public.lookup_clockable_employee_by_pin(text)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lookup_clockable_employee_by_pin(text)
TO service_role;

CREATE OR REPLACE FUNCTION public.rate_limited_employee_pin_login(
  p_pin text,
  p_client_hash text
)
RETURNS TABLE (
  id uuid,
  name text,
  role text,
  can_clock boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_bucket text;
  v_limit integer;
  v_window interval;
  v_attempts integer;
BEGIN
  IF p_client_hash IS NULL
     OR p_client_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid login context';
  END IF;

  FOR v_bucket, v_limit, v_window IN
    SELECT *
    FROM (
      VALUES
        ('client:' || p_client_hash, 10, interval '5 minutes'),
        ('global', 100, interval '1 hour')
    ) AS limits(bucket_key, max_attempts, window_size)
  LOOP
    INSERT INTO private.employee_pin_login_limits AS rl (
      bucket_key,
      window_start,
      attempts
    )
    VALUES (v_bucket, v_now, 1)
    ON CONFLICT (bucket_key)
    DO UPDATE SET
      window_start = CASE
        WHEN rl.window_start <= v_now - v_window
        THEN v_now
        ELSE rl.window_start
      END,
      attempts = CASE
        WHEN rl.window_start <= v_now - v_window
        THEN 1
        ELSE rl.attempts + 1
      END
    WHERE
      rl.window_start <= v_now - v_window
      OR rl.attempts < v_limit
    RETURNING attempts INTO v_attempts;

    IF v_attempts IS NULL THEN
      RAISE EXCEPTION 'Too many login attempts';
    END IF;
  END LOOP;

  IF p_pin IS NULL OR p_pin !~ '^[0-9]{4}$' THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    e.id,
    e.name,
    e.role,
    e.can_clock
  FROM public.lookup_clockable_employee_by_pin(p_pin) AS e;
END;
$function$;

REVOKE ALL ON FUNCTION public.rate_limited_employee_pin_login(text, text)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rate_limited_employee_pin_login(text, text)
TO service_role;

CREATE OR REPLACE FUNCTION public.verify_clock_actor(
  p_actor_id uuid,
  p_pin text
)
RETURNS TABLE (
  id uuid,
  role text,
  can_clock boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT
    e.id,
    e.role,
    e.can_clock
  FROM public.employees AS e
  WHERE e.id = p_actor_id
    AND e.active = true
    AND p_pin ~ '^[0-9]{4}$'
    AND e.pin_hash IS NOT NULL
    AND e.pin_hash = extensions.crypt(p_pin, e.pin_hash);
$function$;

REVOKE ALL ON FUNCTION public.verify_clock_actor(uuid, text)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_clock_actor(uuid, text)
TO service_role;

CREATE OR REPLACE FUNCTION public.rate_limited_verify_clock_actor(
  p_actor_id uuid,
  p_pin text,
  p_client_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_bucket text;
  v_max integer;
  v_window interval;
  v_attempts integer;
  v_started timestamptz;
  v_id uuid;
  v_role text;
  v_can_clock boolean;
BEGIN
  IF p_client_hash IS NULL
     OR p_client_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('status', 'invalid_context');
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended('shiftclock-actor-auth-global', 0)
  );

  FOR v_bucket, v_max, v_window IN
    SELECT *
    FROM (
      VALUES
        ('actor-client:' || p_client_hash, 10, interval '5 minutes'),
        ('actor-global', 100, interval '1 hour')
    ) AS limits(bucket_key, max_failures, window_size)
  LOOP
    SELECT attempts, window_start
    INTO v_attempts, v_started
    FROM private.employee_pin_login_limits
    WHERE bucket_key = v_bucket;

    IF FOUND
       AND v_started > v_now - v_window
       AND v_attempts >= v_max THEN
      RETURN jsonb_build_object('status', 'rate_limited');
    END IF;
  END LOOP;

  IF p_actor_id IS NOT NULL
     AND p_pin ~ '^[0-9]{4}$' THEN
    SELECT a.id, a.role, a.can_clock
    INTO v_id, v_role, v_can_clock
    FROM public.verify_clock_actor(
      p_actor_id,
      p_pin
    ) AS a;

    IF FOUND THEN
      RETURN jsonb_build_object(
        'status', 'ok',
        'id', v_id,
        'role', v_role,
        'can_clock', v_can_clock
      );
    END IF;
  END IF;

  FOR v_bucket, v_max, v_window IN
    SELECT *
    FROM (
      VALUES
        ('actor-client:' || p_client_hash, 10, interval '5 minutes'),
        ('actor-global', 100, interval '1 hour')
    ) AS limits(bucket_key, max_failures, window_size)
  LOOP
    INSERT INTO private.employee_pin_login_limits AS r (
      bucket_key,
      window_start,
      attempts
    )
    VALUES (v_bucket, v_now, 1)
    ON CONFLICT (bucket_key)
    DO UPDATE SET
      window_start = CASE
        WHEN r.window_start <= v_now - v_window
        THEN v_now
        ELSE r.window_start
      END,
      attempts = CASE
        WHEN r.window_start <= v_now - v_window
        THEN 1
        ELSE r.attempts + 1
      END;
  END LOOP;

  RETURN jsonb_build_object('status', 'invalid');
END;
$function$;

REVOKE ALL ON FUNCTION public.rate_limited_verify_clock_actor(uuid, text, text)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rate_limited_verify_clock_actor(uuid, text, text)
TO service_role;
