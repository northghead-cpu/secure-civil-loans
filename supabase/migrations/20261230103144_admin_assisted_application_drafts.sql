-- Allow authorized Riverbanc staff to save a borrower application before a lender is selected.
-- Drafts remain ordinary loan_applications records, but do not authorize information sharing or create a lender handoff.

BEGIN;

ALTER TABLE public.loan_applications
  ADD COLUMN IF NOT EXISTS assisted_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS staff_request_id uuid;

CREATE UNIQUE INDEX IF NOT EXISTS loan_applications_staff_request_unique
  ON public.loan_applications (assisted_by, staff_request_id)
  WHERE assisted_by IS NOT NULL AND staff_request_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.create_assisted_application_draft(
  _user_id uuid,
  _requested_amount numeric,
  _term_months integer,
  _request_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_profile public.profiles;
  v_existing public.loan_applications;
  v_application public.loan_applications;
BEGIN
  PERFORM private.require_interactive_session();

  IF auth.uid() IS NULL
    OR NOT private.is_account_active()
    OR COALESCE(auth.jwt()->>'aal', '') <> 'aal2'
    OR NOT (
      private.has_role('admin')
      OR private.has_role('data_entry_team')
      OR private.has_role('super_admin')
    )
  THEN
    RAISE EXCEPTION 'Authorized MFA staff session required' USING ERRCODE = '42501';
  END IF;

  IF _request_id IS NULL THEN
    RAISE EXCEPTION 'Request reference required';
  END IF;
  IF _requested_amount IS NULL
    OR _requested_amount::text IN ('NaN', 'Infinity', '-Infinity')
    OR _requested_amount <= 0
  THEN
    RAISE EXCEPTION 'Requested amount must be positive';
  END IF;
  IF _term_months IS NULL OR _term_months < 1 OR _term_months > 120 THEN
    RAISE EXCEPTION 'Repayment term must be between 1 and 120 months';
  END IF;

  SELECT *
    INTO v_profile
    FROM public.profiles
   WHERE user_id = _user_id
   FOR SHARE;

  IF NOT FOUND
    OR v_profile.account_status IS DISTINCT FROM 'active'
    OR COALESCE(v_profile.kyc_status::text, '') NOT IN ('COMPLETED', 'VERIFIED')
    OR private.is_privileged_role(_user_id)
  THEN
    RAISE EXCEPTION 'An active borrower with verified KYC is required' USING ERRCODE = '42501';
  END IF;

  SELECT *
    INTO v_existing
    FROM public.loan_applications
   WHERE assisted_by = auth.uid()
     AND staff_request_id = _request_id;

  IF FOUND THEN
    IF v_existing.user_id IS DISTINCT FROM _user_id
      OR v_existing.requested_amount IS DISTINCT FROM _requested_amount
      OR v_existing.selected_repayment_months IS DISTINCT FROM _term_months
      OR v_existing.selected_lender IS NOT NULL
    THEN
      RAISE EXCEPTION 'Request reference already used for different details';
    END IF;
    RETURN v_existing.id;
  END IF;

  INSERT INTO public.loan_applications (
    user_id,
    full_name,
    nrc_number,
    employer,
    employee_number,
    requested_amount,
    selected_lender,
    selected_interest_rate,
    selected_repayment_months,
    consent_accepted,
    signature_name,
    status,
    assisted_by,
    staff_request_id
  )
  VALUES (
    _user_id,
    v_profile.full_name,
    v_profile.nrc_number,
    v_profile.employer,
    v_profile.employee_number,
    _requested_amount,
    NULL,
    NULL,
    _term_months,
    false,
    NULL,
    'pending',
    auth.uid(),
    _request_id
  )
  RETURNING * INTO v_application;

  INSERT INTO public.audit_logs (
    user_id,
    role,
    action_performed,
    record_id,
    table_name,
    new_value
  )
  VALUES (
    auth.uid(),
    'staff',
    'create_assisted_application_draft',
    v_application.id::text,
    'loan_applications',
    jsonb_build_object(
      'borrower_id', _user_id,
      'requested_amount', _requested_amount,
      'term_months', _term_months,
      'lender_selected', false,
      'borrower_consent_recorded', false
    )
  );

  RETURN v_application.id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_assisted_application_draft(uuid, numeric, integer, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_assisted_application_draft(uuid, numeric, integer, uuid)
  TO authenticated;

-- A lender-free staff draft must not be promoted to a lender decision or assigned
-- a lender by directly editing loan_applications. A separate consented handoff
-- must be created through the existing authorization workflow.
CREATE OR REPLACE FUNCTION private.protect_assisted_application_draft()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF OLD.assisted_by IS NOT NULL AND OLD.selected_lender IS NULL THEN
    IF NEW.selected_lender IS NOT NULL OR NEW.selected_interest_rate IS NOT NULL THEN
      RAISE EXCEPTION 'A lender-free assisted draft cannot be assigned directly; create a lender-specific application after borrower consent';
    END IF;
    IF NEW.consent_accepted IS DISTINCT FROM false OR NEW.signature_name IS NOT NULL THEN
      RAISE EXCEPTION 'A lender-free assisted draft cannot record lender-specific consent';
    END IF;
    IF NEW.status IS DISTINCT FROM 'pending' THEN
      RAISE EXCEPTION 'A lender-free assisted draft must remain pending comparison';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.protect_assisted_application_draft() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS protect_assisted_application_draft ON public.loan_applications;
CREATE TRIGGER protect_assisted_application_draft
  BEFORE UPDATE ON public.loan_applications
  FOR EACH ROW
  EXECUTE FUNCTION private.protect_assisted_application_draft();

COMMIT;
