BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
-- Existing Marketplace schema only; do not grant staff new roles or direct inserts.
ALTER TABLE public.application_handoffs
  ADD COLUMN IF NOT EXISTS consent_method text CHECK (consent_method IN ('verbal','phone')),
  ADD COLUMN IF NOT EXISTS consented_at timestamptz,
  ADD COLUMN IF NOT EXISTS consent_recorded_by uuid,
  ADD COLUMN IF NOT EXISTS consent_notes text,
  ADD COLUMN IF NOT EXISTS staff_request_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS application_handoffs_staff_request_idx
  ON public.application_handoffs(consent_recorded_by, staff_request_id)
  WHERE staff_request_id IS NOT NULL;

-- Invoker trigger rejects direct API writes; trusted RPC writes run as its owner.
CREATE OR REPLACE FUNCTION public.protect_staff_handoff_consent()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF current_user IN ('authenticated','anon') THEN
    IF TG_OP = 'INSERT' THEN
      IF NEW.consent_method IS NOT NULL OR NEW.consented_at IS NOT NULL OR NEW.consent_recorded_by IS NOT NULL
        OR NEW.consent_notes IS NOT NULL OR NEW.staff_request_id IS NOT NULL THEN
        RAISE EXCEPTION 'Staff consent must be recorded through the authorized workflow';
      END IF;
    ELSIF NEW.consent_method IS DISTINCT FROM OLD.consent_method OR NEW.consented_at IS DISTINCT FROM OLD.consented_at
      OR NEW.consent_recorded_by IS DISTINCT FROM OLD.consent_recorded_by OR NEW.consent_notes IS DISTINCT FROM OLD.consent_notes
      OR NEW.staff_request_id IS DISTINCT FROM OLD.staff_request_id THEN
      RAISE EXCEPTION 'Staff consent records cannot be changed directly';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.protect_staff_handoff_consent() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER protect_staff_handoff_consent BEFORE INSERT OR UPDATE ON public.application_handoffs
  FOR EACH ROW EXECUTE FUNCTION public.protect_staff_handoff_consent();

CREATE OR REPLACE FUNCTION public.create_assisted_application_handoff(
  _user_id uuid, _lender_product_id uuid, _requested_amount numeric, _term_months integer,
  _consent_method text, _consented_at timestamptz, _consent_notes text, _confirmed boolean, _request_id uuid
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_profile public.profiles;
  v_product public.bank_products;
  v_handoff public.application_handoffs;
  v_monthly numeric;
  v_rate numeric;
  v_growth numeric;
  v_text text;
BEGIN
  PERFORM private.require_interactive_session();
  IF auth.uid() IS NULL OR NOT private.is_account_active()
    OR COALESCE(auth.jwt()->>'aal','') <> 'aal2'
    OR NOT (private.has_role('admin') OR private.has_role('data_entry_team') OR private.has_role('super_admin')) THEN
    RAISE EXCEPTION 'Authorized MFA Customer Support session required';
  END IF;
  IF _confirmed IS DISTINCT FROM true THEN RAISE EXCEPTION 'Confirm borrower identity, consent and application details'; END IF;
  IF _request_id IS NULL THEN RAISE EXCEPTION 'Request reference required'; END IF;
  IF _consent_method IS NULL OR _consent_method NOT IN ('verbal','phone') THEN RAISE EXCEPTION 'Verbal or phone consent required'; END IF;
  IF _consented_at IS NULL OR NOT isfinite(_consented_at) OR _consented_at > clock_timestamp() THEN RAISE EXCEPTION 'Valid consent time required'; END IF;
  IF length(trim(COALESCE(_consent_notes,''))) NOT BETWEEN 10 AND 2000 THEN RAISE EXCEPTION 'Record borrower identity checks and lender-specific consent'; END IF;
  -- Lock the borrower to serialize retries and recheck clearance at save time.
  SELECT * INTO v_profile FROM public.profiles WHERE user_id = _user_id FOR UPDATE;
  IF NOT FOUND OR v_profile.account_status IS DISTINCT FROM 'active'
    OR COALESCE(v_profile.kyc_status::text,'') NOT IN ('COMPLETED','VERIFIED') THEN
    RAISE EXCEPTION 'Completed KYC clearance required';
  END IF;
  SELECT * INTO v_handoff FROM public.application_handoffs
    WHERE consent_recorded_by = auth.uid() AND staff_request_id = _request_id;
  IF FOUND THEN
    IF v_handoff.user_id IS DISTINCT FROM _user_id OR v_handoff.lender_product_id IS DISTINCT FROM _lender_product_id
      OR v_handoff.requested_amount IS DISTINCT FROM _requested_amount OR v_handoff.term_months IS DISTINCT FROM _term_months
      OR v_handoff.consent_method IS DISTINCT FROM _consent_method OR v_handoff.consented_at IS DISTINCT FROM _consented_at
      OR v_handoff.consent_notes IS DISTINCT FROM trim(_consent_notes) THEN RAISE EXCEPTION 'Request reference already used for different details'; END IF;
    RETURN v_handoff.id;
  END IF;
  SELECT * INTO v_product FROM public.bank_products WHERE id = _lender_product_id AND active = true FOR SHARE;
  IF NOT FOUND OR v_product.interest_rate IS NULL OR v_product.interest_rate < 0
    OR v_product.interest_rate::text IN ('NaN','Infinity','-Infinity')
    OR v_product.min_amount IS NULL OR v_product.max_amount IS NULL OR v_product.max_term_months IS NULL THEN
    RAISE EXCEPTION 'Selected lender product is unavailable or incomplete';
  END IF;
  IF _requested_amount IS NULL OR _requested_amount::text IN ('NaN','Infinity','-Infinity') OR _requested_amount <= 0
    OR _requested_amount < v_product.min_amount OR _requested_amount > v_product.max_amount THEN RAISE EXCEPTION 'Amount outside lender limits'; END IF;
  IF _term_months IS NULL OR _term_months < COALESCE(v_product.min_term_months, 1) OR _term_months > v_product.max_term_months THEN RAISE EXCEPTION 'Term outside lender limits'; END IF;
  IF v_profile.net_salary IS NULL OR v_profile.net_salary <= 0 OR v_profile.net_salary::text IN ('NaN','Infinity','-Infinity') THEN RAISE EXCEPTION 'Verified net salary required'; END IF;
  v_rate := CASE WHEN v_product.interest_rate_period = 'monthly'
    THEN v_product.interest_rate / 100
    ELSE v_product.interest_rate / 1200 END;
  IF v_product.interest_calculation_method = 'flat' THEN
    v_monthly := (_requested_amount + (_requested_amount * v_rate * _term_months)) / _term_months;
  ELSIF v_rate = 0 THEN
    v_monthly := _requested_amount / _term_months;
  ELSE
    v_growth := power(1 + v_rate, _term_months);
    v_monthly := _requested_amount * v_rate * v_growth / (v_growth - 1);
  END IF;
  IF v_monthly > v_profile.net_salary / 3 THEN RAISE EXCEPTION 'Repayment exceeds one-third of net salary'; END IF;
  v_text := format('STAFF-RECORDED INFORMATION-SHARING AUTHORIZATION (assisted-handoff-v1)\n\nBorrower: %s\nLender: %s\nAmount: ZMW %s\nTerm: %s months\nInterest rate: %s%% per %s (%s)\nPricing status: %s\nConsent method: %s\nConsent time: %s\nRecorded by staff: %s\nConsent record: %s\n\nStaff attested that the borrower authorized this lender selection and sharing identity, employment, income, verification results and relevant supporting documents. This is a staff record of verbal/phone consent, not a borrower signature, payroll deduction authorization or lending decision.',
    v_profile.full_name, v_product.bank_name, _requested_amount, _term_months, v_product.interest_rate, v_product.interest_rate_period, v_product.interest_calculation_method, v_product.rate_status, _consent_method, _consented_at, auth.uid(), trim(_consent_notes));
  INSERT INTO public.application_handoffs(user_id,lender_product_id,lender_name,product_name,requested_amount,term_months,interest_rate,
    estimated_monthly_repayment,total_repayment,information_categories,authorization_text,authorization_version,authorized_at,authorization_signature,status,
    consent_method,consented_at,consent_recorded_by,consent_notes,staff_request_id)
  VALUES (_user_id,v_product.id,v_product.bank_name,v_product.bank_name,_requested_amount,_term_months,v_product.interest_rate,
    v_monthly,v_monthly*_term_months,ARRAY['Identity information','Employment information','Income information','Verification results','Relevant supporting documents'],
    v_text,'assisted-handoff-v1',_consented_at,NULL,'authorized',_consent_method,_consented_at,auth.uid(),trim(_consent_notes),_request_id)
  RETURNING * INTO v_handoff;
  INSERT INTO private.application_handoff_secrets(handoff_id,authorization_hash)
    VALUES (v_handoff.id,encode(sha256(convert_to(v_text,'UTF8')),'hex'));
  INSERT INTO public.audit_logs(user_id,role,action_performed,record_id,table_name,new_value)
    VALUES (auth.uid(),'staff','create_assisted_application_handoff',v_handoff.id::text,'application_handoffs',
      jsonb_build_object('borrower_id',_user_id,'lender_product_id',v_product.id,'requested_amount',_requested_amount,'term_months',_term_months,'consent_method',_consent_method,'consented_at',_consented_at));
  INSERT INTO public.notifications(user_id,title,message)
    VALUES (_user_id,'Application recorded',format('Riverbanc staff recorded your %s consent to share your information with %s for an application of ZMW %s over %s months. Contact support if these details are incorrect.',_consent_method,v_product.bank_name,_requested_amount,_term_months));
  RETURN v_handoff.id;
END;
$$;
REVOKE ALL ON FUNCTION public.create_assisted_application_handoff(uuid,uuid,numeric,integer,text,timestamptz,text,boolean,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_assisted_application_handoff(uuid,uuid,numeric,integer,text,timestamptz,text,boolean,uuid) TO authenticated;
COMMIT;
