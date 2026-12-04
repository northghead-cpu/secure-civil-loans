BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- A user may hold one staff function at a time. The two legacy Customer
-- Support assignments are treated as the same function. Existing conflicting
-- assignments fail closed until a Super Admin resolves them.
CREATE OR REPLACE FUNCTION private.has_conflicting_staff_roles(_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  WITH role_groups AS (
    SELECT
      bool_or(role::text IN ('admin','data_entry_team')) AS customer_support,
      bool_or(role::text = 'compliance_team') AS compliance,
      bool_or(role::text = 'super_admin') AS super_admin,
      bool_or(role::text = 'super_user') AS legacy_super_user
    FROM public.user_roles
    WHERE user_id = _user_id
  )
  SELECT
    (CASE WHEN COALESCE(customer_support,false) THEN 1 ELSE 0 END
     + CASE WHEN COALESCE(compliance,false) THEN 1 ELSE 0 END
     + CASE WHEN COALESCE(super_admin,false) THEN 1 ELSE 0 END
     + CASE WHEN COALESCE(legacy_super_user,false) THEN 1 ELSE 0 END) > 1
  FROM role_groups;
$function$;
REVOKE ALL ON FUNCTION private.has_conflicting_staff_roles(uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.has_role(required_role text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT NOT private.has_conflicting_staff_roles((SELECT auth.uid()))
    AND EXISTS (
      SELECT 1
      FROM public.user_roles r
      JOIN public.profiles p ON p.user_id = r.user_id
      WHERE r.user_id = (SELECT auth.uid())
        AND r.role::text = required_role
        AND p.account_status = 'active'
    );
$function$;

CREATE OR REPLACE FUNCTION private.has_role(_user_id uuid, _role public.app_role)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT NOT private.has_conflicting_staff_roles(_user_id)
    AND EXISTS (
      SELECT 1
      FROM public.user_roles r
      JOIN public.profiles p ON p.user_id = r.user_id
      WHERE r.user_id = _user_id
        AND r.role = _role
        AND p.account_status = 'active'
    );
$function$;

CREATE OR REPLACE FUNCTION private.has_any_role(VARIADIC requested_roles text[])
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO ''
AS $function$
  SELECT NOT private.has_conflicting_staff_roles((SELECT auth.uid()))
    AND EXISTS (
      SELECT 1 FROM public.user_roles
      WHERE user_id = (SELECT auth.uid())
        AND role::text = ANY(requested_roles)
    );
$function$;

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
    WHEN 'admin' THEN 'customer_support'
    WHEN 'data_entry_team' THEN 'customer_support'
    WHEN 'user' THEN NULL
    ELSE NEW.role::text
  END;
  IF v_new_group IS NULL THEN RETURN NEW; END IF;

  IF EXISTS (
    SELECT 1
    FROM public.user_roles r
    WHERE r.user_id = NEW.user_id
      AND r.id IS DISTINCT FROM NEW.id
      AND r.role::text IN ('super_admin','admin','data_entry_team','compliance_team','super_user')
      AND CASE r.role::text
        WHEN 'admin' THEN 'customer_support'
        WHEN 'data_entry_team' THEN 'customer_support'
        WHEN 'user' THEN NULL
        ELSE r.role::text
      END IS DISTINCT FROM v_new_group
  ) THEN
    RAISE EXCEPTION 'Staff accounts may hold only one operational role. Remove the existing staff role before assigning another.';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION private.enforce_staff_role_separation() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS enforce_staff_role_separation ON public.user_roles;
CREATE TRIGGER enforce_staff_role_separation
  BEFORE INSERT OR UPDATE ON public.user_roles
  FOR EACH ROW EXECUTE FUNCTION private.enforce_staff_role_separation();

-- User and role administration is reserved for active Super Administrators.
-- Keep the restrictive active-account, interactive-session and MFA policies.
DROP POLICY IF EXISTS "Admins can insert roles" ON public.user_roles;
DROP POLICY IF EXISTS "Admins can update roles" ON public.user_roles;
DROP POLICY IF EXISTS "Admins can delete roles" ON public.user_roles;
DROP POLICY IF EXISTS roles_admin_only ON public.user_roles;
DROP POLICY IF EXISTS roles_admin_write ON public.user_roles;
DROP POLICY IF EXISTS user_roles_read_self ON public.user_roles;

CREATE POLICY user_roles_read_self_or_super_admin
  ON public.user_roles FOR SELECT TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    OR (
      private.has_role('super_admin')
      AND COALESCE((SELECT auth.jwt() ->> 'aal'), '') = 'aal2'
    )
  );
CREATE POLICY user_roles_super_admin_insert
  ON public.user_roles FOR INSERT TO authenticated
  WITH CHECK (
    private.has_role('super_admin')
    AND COALESCE((SELECT auth.jwt() ->> 'aal'), '') = 'aal2'
  );
CREATE POLICY user_roles_super_admin_update
  ON public.user_roles FOR UPDATE TO authenticated
  USING (
    private.has_role('super_admin')
    AND COALESCE((SELECT auth.jwt() ->> 'aal'), '') = 'aal2'
  )
  WITH CHECK (
    private.has_role('super_admin')
    AND COALESCE((SELECT auth.jwt() ->> 'aal'), '') = 'aal2'
  );
CREATE POLICY user_roles_super_admin_delete
  ON public.user_roles FOR DELETE TO authenticated
  USING (
    private.has_role('super_admin')
    AND COALESCE((SELECT auth.jwt() ->> 'aal'), '') = 'aal2'
  );

-- The existing admin and data-entry assignments now form one Customer Support
-- operating role. Compliance remains read-only on loan records.
ALTER POLICY profiles_update_authority ON public.profiles
  USING (
    user_id = (SELECT auth.uid())
    OR private.has_role('admin')
    OR private.has_role('data_entry_team')
    OR private.has_role('super_admin')
  )
  WITH CHECK (
    user_id = (SELECT auth.uid())
    OR private.has_role('admin')
    OR private.has_role('data_entry_team')
    OR private.has_role('super_admin')
  );
ALTER POLICY profiles_update_policy ON public.profiles
  USING (
    user_id = (SELECT auth.uid())
    OR private.has_role('admin')
    OR private.has_role('data_entry_team')
    OR private.has_role('super_admin')
  )
  WITH CHECK (
    user_id = (SELECT auth.uid())
    OR private.has_role('admin')
    OR private.has_role('data_entry_team')
    OR private.has_role('super_admin')
  );

ALTER POLICY loan_applications_select_own_or_staff ON public.loan_applications
  USING (
    user_id = (SELECT auth.uid())
    OR private.has_role('admin')
    OR private.has_role('data_entry_team')
    OR private.has_role('super_admin')
    OR private.has_role('compliance_team')
  );
DROP POLICY IF EXISTS loan_applications_update ON public.loan_applications;
DROP POLICY IF EXISTS loan_update_admin ON public.loan_applications;
DROP POLICY IF EXISTS "Admins can update applications" ON public.loan_applications;
DROP POLICY IF EXISTS "Super users can update applications" ON public.loan_applications;
CREATE POLICY loan_applications_customer_support_update
  ON public.loan_applications FOR UPDATE TO authenticated
  USING (
    private.has_role('admin')
    OR private.has_role('data_entry_team')
    OR private.has_role('super_admin')
  )
  WITH CHECK (
    private.has_role('admin')
    OR private.has_role('data_entry_team')
    OR private.has_role('super_admin')
  );

-- Compliance and Super Admin may inspect the audit trail; Customer Support may not.
DROP POLICY IF EXISTS audit_admin_only ON public.audit_logs;
DROP POLICY IF EXISTS audit_super_user_read ON public.audit_logs;
CREATE POLICY audit_compliance_super_admin_read
  ON public.audit_logs FOR SELECT TO authenticated
  USING (private.has_role('compliance_team') OR private.has_role('super_admin'));

-- Customer Support may read and process handoffs, but Compliance cannot advance them.
ALTER POLICY "Users can view own application handoffs" ON public.application_handoffs
  USING (
    user_id = (SELECT auth.uid())
    OR private.has_role('admin')
    OR private.has_role('data_entry_team')
    OR private.has_role('super_admin')
    OR private.has_role('compliance_team')
  );
DROP POLICY IF EXISTS handoffs_super_user_read ON public.application_handoffs;
DROP POLICY IF EXISTS "Admins can update application handoffs" ON public.application_handoffs;
CREATE POLICY application_handoffs_customer_support_update
  ON public.application_handoffs FOR UPDATE TO authenticated
  USING (
    private.has_role('admin')
    OR private.has_role('data_entry_team')
    OR private.has_role('super_admin')
  )
  WITH CHECK (
    private.has_role('admin')
    OR private.has_role('data_entry_team')
    OR private.has_role('super_admin')
  );

-- Lender product administration is not part of Customer Support.
ALTER POLICY bank_admin_delete ON public.bank_products
  USING (private.has_role('super_admin'));
ALTER POLICY bank_admin_insert ON public.bank_products
  WITH CHECK (private.has_role('super_admin'));
ALTER POLICY bank_admin_update ON public.bank_products
  USING (private.has_role('super_admin'))
  WITH CHECK (private.has_role('super_admin'));

-- Business finance, payroll administration, automation, credit-check and
-- incident-management records are not available to operational staff.
ALTER POLICY lender_commission_settings_admin_read ON public.lender_commission_settings
  USING (private.has_role('super_admin'));
ALTER POLICY "Admins can view all payouts" ON public.payouts
  USING (private.has_role('super_admin'));
ALTER POLICY "Payment receipts owner or financial admin" ON public.payment_receipts
  USING (
    user_id = (SELECT auth.uid())
    OR private.has_role('super_admin')
  );
ALTER POLICY automation_rules_select_admin ON public.automation_rules
  USING (private.has_role('super_admin'));
ALTER POLICY "Admins can insert credit checks" ON public.credit_checks
  WITH CHECK (private.has_role('super_admin'));
ALTER POLICY "Admins can view all credit checks" ON public.credit_checks
  USING (private.has_role('super_admin'));
ALTER POLICY incidents_admin_select ON public.incidents
  USING (private.has_role('super_admin'));
ALTER POLICY incidents_admin_update ON public.incidents
  USING (private.has_role('super_admin'))
  WITH CHECK (private.has_role('super_admin'));
ALTER POLICY incident_actions_admin_select ON public.incident_actions
  USING (private.has_role('super_admin'));
ALTER POLICY payroll_integrations_admin_read ON public.payroll_integrations
  USING (private.has_role('super_admin'));

-- Payroll deduction administration and staff visibility are Super Admin-only.
DROP POLICY IF EXISTS "Admins can revoke authorizations" ON public.payroll_deduction_authorizations;
CREATE POLICY payroll_authorization_super_admin_update
  ON public.payroll_deduction_authorizations FOR UPDATE TO authenticated
  USING (private.has_role('super_admin'))
  WITH CHECK (private.has_role('super_admin'));
ALTER POLICY "Users view own authorization" ON public.payroll_deduction_authorizations
  USING (
    user_id = (SELECT auth.uid())
    OR private.has_role('super_admin')
  );

-- Customer Support can work support cases; the Compliance role remains independent.
DROP POLICY IF EXISTS support_cases_read_own_or_staff ON public.support_cases;
CREATE POLICY support_cases_read_own_or_customer_support
  ON public.support_cases FOR SELECT TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    OR private.has_role('admin')
    OR private.has_role('data_entry_team')
    OR private.has_role('super_admin')
  );
DROP POLICY IF EXISTS support_messages_read_own_or_staff ON public.support_messages;
CREATE POLICY support_messages_read_own_or_customer_support
  ON public.support_messages FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.support_cases c
      WHERE c.id = support_messages.case_id
        AND (
          c.user_id = (SELECT auth.uid())
          OR private.has_role('admin')
          OR private.has_role('data_entry_team')
          OR private.has_role('super_admin')
        )
    )
  );

CREATE OR REPLACE FUNCTION public.reply_support_case(p_case_id uuid, p_message text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_case public.support_cases%rowtype;
  v_is_staff boolean;
  v_message_id uuid;
BEGIN
  PERFORM private.require_interactive_session();
  IF auth.uid() IS NULL OR NOT private.is_account_active() THEN RAISE EXCEPTION 'Active account required'; END IF;
  IF v_user_id IS NULL THEN RAISE EXCEPTION 'Authentication required'; END IF;
  IF p_message IS NULL OR char_length(btrim(p_message)) NOT BETWEEN 1 AND 10000 THEN
    RAISE EXCEPTION 'Message must be between 1 and 10000 characters';
  END IF;
  v_is_staff := COALESCE((SELECT private.has_role('admin')), false)
    OR COALESCE((SELECT private.has_role('data_entry_team')), false)
    OR COALESCE((SELECT private.has_role('super_admin')), false);
  SELECT * INTO v_case FROM public.support_cases WHERE id = p_case_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Support case not found'; END IF;
  IF v_case.user_id <> v_user_id AND NOT COALESCE(v_is_staff, false) THEN RAISE EXCEPTION 'Access denied'; END IF;
  IF v_case.status = 'closed' THEN RAISE EXCEPTION 'This case is closed'; END IF;
  INSERT INTO public.support_messages (case_id, sender_id, body, is_staff_reply)
  VALUES (p_case_id, v_user_id, btrim(p_message), v_is_staff)
  RETURNING id INTO v_message_id;
  UPDATE public.support_cases
  SET last_message_at = now(), updated_at = now(),
      status = CASE WHEN NOT v_is_staff AND status = 'resolved' THEN 'open' ELSE status END
  WHERE id = p_case_id;
  RETURN v_message_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.update_support_case(p_case_id uuid, p_status text, p_priority text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
BEGIN
  PERFORM private.require_interactive_session();
  IF auth.uid() IS NULL OR NOT private.is_account_active() THEN RAISE EXCEPTION 'Active account required'; END IF;
  IF NOT COALESCE(
    (SELECT private.has_role('admin'))
    OR (SELECT private.has_role('data_entry_team'))
    OR (SELECT private.has_role('super_admin')),
    false
  ) THEN RAISE EXCEPTION 'Access denied'; END IF;
  IF p_status IS NULL OR p_status NOT IN ('open', 'in_progress', 'waiting_on_customer', 'resolved', 'closed') THEN
    RAISE EXCEPTION 'Invalid case status';
  END IF;
  IF p_priority IS NULL OR p_priority NOT IN ('normal', 'high', 'urgent') THEN
    RAISE EXCEPTION 'Invalid case priority';
  END IF;
  UPDATE public.support_cases
  SET status = p_status,
      priority = p_priority,
      updated_at = now(),
      closed_at = CASE WHEN p_status = 'closed' THEN COALESCE(closed_at, now()) ELSE NULL END
  WHERE id = p_case_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Support case not found'; END IF;
END;
$function$;

-- KYC decisions are made by Compliance, with Super Admin retained as audited break-glass.
CREATE OR REPLACE FUNCTION private.review_kyc_verification(_user_id uuid, _status text, _reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  PERFORM private.require_interactive_session();
  IF auth.uid() IS NULL OR NOT private.is_account_active()
    OR COALESCE(auth.jwt()->>'aal','') <> 'aal2'
    OR NOT (private.has_role('compliance_team') OR private.has_role('super_admin')) THEN
    RAISE EXCEPTION 'Authorized Compliance or Super Admin session required';
  END IF;
  IF _status NOT IN ('COMPLETED','REJECTED') THEN RAISE EXCEPTION 'Invalid review result'; END IF;
  PERFORM 1 FROM public.profiles WHERE user_id = _user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Profile not found'; END IF;
  IF _status = 'COMPLETED' AND (
    (SELECT count(*) FROM public.kyc_documents WHERE user_id = _user_id AND validation_status <> 'REJECTED') <> 6
    OR (SELECT count(DISTINCT document_type) FROM public.kyc_documents WHERE user_id = _user_id AND validation_status <> 'REJECTED') <> 4
    OR (SELECT count(DISTINCT pay_period) FROM public.kyc_documents WHERE user_id = _user_id AND document_type = 'PAYSLIP' AND validation_status <> 'REJECTED') <> 3
  ) THEN RAISE EXCEPTION 'Review requires a complete document submission'; END IF;
  IF _status = 'REJECTED' AND length(trim(COALESCE(_reason,''))) < 5 THEN
    RAISE EXCEPTION 'Give a reason so the borrower can correct the submission';
  END IF;
  UPDATE public.kyc_documents
  SET validation_status = CASE WHEN _status = 'COMPLETED' THEN 'VALID' ELSE 'REJECTED' END,
      rejection_reason = CASE WHEN _status = 'REJECTED' THEN trim(_reason) ELSE NULL END,
      updated_at = now()
  WHERE user_id = _user_id AND validation_status <> 'REJECTED';
  UPDATE public.profiles SET kyc_status = _status WHERE user_id = _user_id;
  INSERT INTO public.notifications(user_id, title, message)
  VALUES (_user_id, 'Verification update',
    CASE WHEN _status = 'COMPLETED' THEN 'Your identity and employment verification is complete.'
         ELSE 'Please resubmit verification: ' || trim(_reason) END);
END;
$function$;
REVOKE ALL ON FUNCTION private.review_kyc_verification(uuid,text,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.review_kyc_verification(uuid,text,text) TO authenticated;

CREATE OR REPLACE FUNCTION private.review_kyc_verification(
  _user_id uuid, _status text, _reason text, _expected_revision uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  p public.profiles;
BEGIN
  PERFORM private.require_interactive_session();
  IF NOT (private.has_role('compliance_team') OR private.has_role('super_admin')) THEN
    RAISE EXCEPTION 'Authorized Compliance or Super Admin session required';
  END IF;
  SELECT * INTO STRICT p FROM public.profiles WHERE user_id = _user_id FOR UPDATE;
  IF _expected_revision IS NULL OR p.kyc_review_revision <> _expected_revision OR p.kyc_status <> 'IN_REVIEW' THEN
    RAISE EXCEPTION 'KYC submission changed; refresh the evidence before reviewing';
  END IF;
  PERFORM private.review_kyc_verification(_user_id, _status, _reason);
END;
$function$;
REVOKE ALL ON FUNCTION private.review_kyc_verification(uuid,text,text,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.review_kyc_verification(uuid,text,text,uuid) TO authenticated;
CREATE OR REPLACE FUNCTION public.review_kyc_verification(
  _user_id uuid, _status text, _reason text, _expected_revision uuid
)
RETURNS void
LANGUAGE sql
SECURITY INVOKER
SET search_path TO ''
AS $function$
  SELECT private.review_kyc_verification(_user_id, _status, _reason, _expected_revision);
$function$;
REVOKE ALL ON FUNCTION public.review_kyc_verification(uuid,text,text,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.review_kyc_verification(uuid,text,text,uuid) TO authenticated;
REVOKE ALL ON FUNCTION public.review_kyc_verification(uuid,text,text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.review_kyc_verification(uuid,text,text) FROM PUBLIC, anon, authenticated;

-- Customer Support may correct identity/employment details after clearance.
-- Material corrections automatically return KYC to IN_REVIEW; only Compliance
-- may complete or reject that review. Existing audit triggers remain in place.
CREATE OR REPLACE FUNCTION public.protect_profile_security_fields()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_material_change boolean;
BEGIN
  IF private.has_role('super_admin') THEN
    RETURN NEW;
  END IF;

  v_material_change :=
    OLD.full_name IS DISTINCT FROM NEW.full_name
    OR OLD.nrc_number IS DISTINCT FROM NEW.nrc_number
    OR OLD.employer IS DISTINCT FROM NEW.employer
    OR OLD.employee_number IS DISTINCT FROM NEW.employee_number
    OR OLD.salary IS DISTINCT FROM NEW.salary
    OR OLD.gov_id_type IS DISTINCT FROM NEW.gov_id_type
    OR OLD.gov_id_number IS DISTINCT FROM NEW.gov_id_number
    OR OLD.kyc_signature IS DISTINCT FROM NEW.kyc_signature;

  NEW.nrc_verified := OLD.nrc_verified;
  NEW.phone_verified := OLD.phone_verified;
  NEW.account_status := OLD.account_status;

  IF (private.has_role('admin') OR private.has_role('data_entry_team') OR auth.uid() = OLD.user_id)
    AND upper(COALESCE(OLD.kyc_status,'')) IN ('VERIFIED','COMPLETED')
    AND v_material_change THEN
    NEW.kyc_status := 'IN_REVIEW';
    NEW.kyc_submitted_at := now();
  ELSIF private.has_role('compliance_team')
    AND OLD.kyc_status = 'IN_REVIEW'
    AND NEW.kyc_status IN ('COMPLETED','REJECTED') THEN
    NULL;
  ELSIF auth.uid() = OLD.user_id
    AND NEW.kyc_status = 'IN_REVIEW'
    AND COALESCE(OLD.kyc_status,'INCOMPLETE') IN ('INCOMPLETE','PENDING','REJECTED','IN_REVIEW') THEN
    NULL;
  ELSE
    NEW.kyc_status := OLD.kyc_status;
  END IF;
  RETURN NEW;
END;
$function$;

-- Decision, fraud, verification, underwriting and pricing fields are not
-- editable by Customer Support, even though they may process the application.
CREATE OR REPLACE FUNCTION public.sanitize_loan_application_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  IF NOT private.has_role('super_admin') THEN
    NEW.decision := OLD.decision;
    NEW.decision_reason := OLD.decision_reason;
    NEW.fraud_flag := OLD.fraud_flag;
    NEW.fraud_score := OLD.fraud_score;
    NEW.underwriting_score := OLD.underwriting_score;
    NEW.verification_passed := OLD.verification_passed;
    NEW.verification_notes := OLD.verification_notes;
    NEW.credit_score := OLD.credit_score;
    NEW.crb_status := OLD.crb_status;
    NEW.admin_notes := OLD.admin_notes;
    NEW.risk_level := OLD.risk_level;
    NEW.interest_rate := OLD.interest_rate;
  END IF;
  RETURN NEW;
END;
$function$;

-- The existing constrained handoff RPC remains the only operational status
-- writer. Customer Support can advance it; Compliance cannot.
CREATE OR REPLACE FUNCTION private.advance_application_handoff(_id uuid, _status text, _reference text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_handoff public.application_handoffs;
BEGIN
  IF auth.uid() IS NULL OR NOT private.is_account_active()
    OR COALESCE(auth.jwt()->>'aal','') <> 'aal2'
    OR NOT (private.has_role('admin') OR private.has_role('data_entry_team') OR private.has_role('super_admin')) THEN
    RAISE EXCEPTION 'Authorized MFA Customer Support session required';
  END IF;
  SELECT * INTO STRICT v_handoff FROM public.application_handoffs WHERE id = _id FOR UPDATE;
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.user_id = v_handoff.user_id
      AND upper(COALESCE(p.kyc_status,'')) IN ('COMPLETED','VERIFIED')
  ) THEN
    RAISE EXCEPTION 'Compliance clearance required before lender handoff';
  END IF;
  IF NOT ((_status = 'preparing' AND v_handoff.status = 'authorized')
      OR (_status = 'sent_to_lender' AND v_handoff.status = 'preparing')) THEN
    RAISE EXCEPTION 'Invalid handoff transition';
  END IF;
  IF _status = 'sent_to_lender' AND length(trim(COALESCE(_reference,''))) < 5 THEN
    RAISE EXCEPTION 'Record the actual delivery reference before marking sent';
  END IF;
  UPDATE public.application_handoffs
  SET status = _status, delivery_reference = NULLIF(trim(_reference),''), updated_at = now()
  WHERE id = _id;
  INSERT INTO public.notifications(user_id,title,message)
  VALUES (
    v_handoff.user_id,
    'Application handoff update',
    CASE WHEN _status = 'preparing' THEN 'Your authorized information is being prepared for '
         ELSE 'Your authorized information was sent to ' END || v_handoff.lender_name
  );
  INSERT INTO public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
  VALUES (
    auth.uid(),'staff','advance_application_handoff',_id::text,'application_handoffs',
    jsonb_build_object('status',_status,'delivery_reference',_reference)
  );
END;
$function$;

COMMIT;
