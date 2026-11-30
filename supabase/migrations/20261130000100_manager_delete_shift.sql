-- ShiftClock: manager-only shift deletion with a durable audit archive.
-- Apply to DEVELOPMENT first; then PRODUCTION after testing.
-- This migration does not modify or delete any existing shifts.
BEGIN;

CREATE TABLE IF NOT EXISTS public.deleted_time_entries (
  time_entry_id uuid PRIMARY KEY,
  original_entry jsonb NOT NULL,
  employee_id uuid,
  employee_name text NOT NULL,
  original_clock_in timestamptz NOT NULL,
  original_clock_out timestamptz NOT NULL,
  deleted_at timestamptz NOT NULL DEFAULT now(),
  deleted_by uuid NOT NULL REFERENCES public.employees(id),
  delete_reason text NOT NULL CHECK (char_length(btrim(delete_reason)) BETWEEN 3 AND 500)
);

CREATE INDEX IF NOT EXISTS deleted_time_entries_deleted_at_idx
  ON public.deleted_time_entries(deleted_at DESC);

ALTER TABLE public.deleted_time_entries ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.deleted_time_entries FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.deleted_time_entries TO service_role;

CREATE OR REPLACE FUNCTION public.manager_delete_shift(
  p_manager_id uuid,
  p_manager_pin text,
  p_time_entry_id uuid,
  p_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_entry public.time_entries%ROWTYPE;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_offline_linked boolean := false;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.employees manager
    WHERE manager.id = p_manager_id
      AND manager.active = true
      AND manager.role = 'manager'
      AND manager.pin_hash = extensions.crypt(p_manager_pin, manager.pin_hash)
  ) THEN
    RAISE EXCEPTION 'Invalid manager credentials';
  END IF;

  IF char_length(v_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION 'Deletion reason must contain 3 to 500 characters';
  END IF;

  SELECT * INTO v_entry
  FROM public.time_entries
  WHERE id = p_time_entry_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Time entry not found';
  END IF;

  IF v_entry.clock_out IS NULL THEN
    RAISE EXCEPTION 'Shift is still clocked in';
  END IF;

  -- The existing FK uses ON DELETE CASCADE. Refuse any deletion that
  -- could erase an employee's correction-request history.
  IF EXISTS (
    SELECT 1 FROM public.shift_correction_requests
    WHERE time_entry_id = p_time_entry_id
  ) THEN
    RAISE EXCEPTION 'Shift has correction history; review before deleting';
  END IF;

  -- Optional offline-punch table (not installed in every environment).
  -- Do not delete a shift referenced by its review/audit history.
  IF to_regclass('public.offline_punch_events') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM public.offline_punch_events WHERE linked_time_entry_id = $1)'
      INTO v_offline_linked USING p_time_entry_id;
    IF v_offline_linked THEN
      RAISE EXCEPTION 'Shift is linked to an offline punch; review before deleting';
    END IF;
  END IF;

  -- Insert audit copy first. An error rolls back BOTH statements.
  INSERT INTO public.deleted_time_entries (
    time_entry_id, original_entry, employee_id, employee_name,
    original_clock_in, original_clock_out, deleted_by, delete_reason
  ) VALUES (
    v_entry.id, to_jsonb(v_entry), v_entry.employee_id, v_entry.employee_name,
    v_entry.clock_in, v_entry.clock_out, p_manager_id, v_reason
  );

  DELETE FROM public.time_entries
  WHERE id = v_entry.id;

  -- The existing time_entry_audit_log trigger also records this DELETE.
  RETURN v_entry.id;
END;
$function$;

-- Keep direct browser RPC access disabled; only the service-role-backed
-- Edge Function may call this manager-verified SQL function.
REVOKE ALL ON FUNCTION public.manager_delete_shift(uuid, text, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.manager_delete_shift(uuid, text, uuid, text)
  TO service_role;

COMMIT;
