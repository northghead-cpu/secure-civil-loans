BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- Customer Support and Compliance are compatible operational functions.
-- Keep Super Admin and legacy Super User assignments mutually exclusive
-- with all operational staff roles and with one another.
CREATE OR REPLACE FUNCTION private.has_conflicting_staff_roles(_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  WITH role_groups AS (
    SELECT
      bool_or(role::text IN ('admin','data_entry_team','compliance_team')) AS operational_staff,
      bool_or(role::text = 'super_admin') AS super_admin,
      bool_or(role::text = 'super_user') AS legacy_super_user
    FROM public.user_roles
    WHERE user_id = _user_id
  )
  SELECT
    (CASE WHEN COALESCE(operational_staff,false) THEN 1 ELSE 0 END
     + CASE WHEN COALESCE(super_admin,false) THEN 1 ELSE 0 END
     + CASE WHEN COALESCE(legacy_super_user,false) THEN 1 ELSE 0 END) > 1
  FROM role_groups;
$function$;
REVOKE ALL ON FUNCTION private.has_conflicting_staff_roles(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.enforce_staff_role_separation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_new_group text;
BEGIN
  v_new_group := CASE NEW.role::text
    WHEN 'admin' THEN 'operational_staff'
    WHEN 'data_entry_team' THEN 'operational_staff'
    WHEN 'compliance_team' THEN 'operational_staff'
    WHEN 'super_admin' THEN 'super_admin'
    WHEN 'super_user' THEN 'super_user'
    ELSE NULL
  END;
  IF v_new_group IS NULL THEN RETURN NEW; END IF;

  IF EXISTS (
    SELECT 1
    FROM public.user_roles r
    WHERE r.user_id = NEW.user_id
      AND r.id IS DISTINCT FROM NEW.id
      AND r.role::text IN ('super_admin','super_user','admin','data_entry_team','compliance_team')
      AND CASE r.role::text
        WHEN 'admin' THEN 'operational_staff'
        WHEN 'data_entry_team' THEN 'operational_staff'
        WHEN 'compliance_team' THEN 'operational_staff'
        ELSE r.role::text
      END IS DISTINCT FROM v_new_group
  ) THEN
    RAISE EXCEPTION 'Super Admin roles cannot be combined with operational staff roles or one another.';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION private.enforce_staff_role_separation() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS enforce_staff_role_separation ON public.user_roles;
CREATE TRIGGER enforce_staff_role_separation
  BEFORE INSERT OR UPDATE ON public.user_roles
  FOR EACH ROW EXECUTE FUNCTION private.enforce_staff_role_separation();

COMMIT;
