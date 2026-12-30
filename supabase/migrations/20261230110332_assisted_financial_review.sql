-- Staff-reviewed financial figures for assisted comparisons.
-- This is an auditable fallback while automated document analysis is pending.
-- It never marks documents malware-clean and never creates a lender handoff.

BEGIN;

-- A current clean scan is the point at which the financial worker may read
-- the exact document version. Requeue analysis when each relevant object clears.
CREATE OR REPLACE FUNCTION private.enqueue_financial_analysis_after_clean_scan()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid;
BEGIN
  IF NEW.verdict IS DISTINCT FROM 'clean' THEN
    RETURN NEW;
  END IF;

  SELECT d.user_id INTO v_user_id
  FROM storage.objects o
  JOIN public.kyc_documents d ON d.storage_path = o.name
  WHERE o.id = NEW.object_id
    AND o.version::text = NEW.object_version
    AND o.bucket_id = 'kyc-documents'
    AND d.document_type IN ('PAYSLIP','BANK_STATEMENT')
    AND d.validation_status IN ('VALID','PENDING')
  LIMIT 1;

  IF v_user_id IS NULL THEN
    RETURN NEW;
  END IF;

  INSERT INTO private.financial_analysis_jobs(user_id)
  VALUES (v_user_id)
  ON CONFLICT (user_id) DO UPDATE
  SET generation = private.financial_analysis_jobs.generation + 1,
      state = 'pending',
      requested_at = clock_timestamp(),
      next_attempt_at = clock_timestamp(),
      last_error = NULL,
      lease_token = NULL;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.enqueue_financial_analysis_after_clean_scan() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS financial_analysis_clean_scan_ready ON private.marketplace_storage_scans;
CREATE TRIGGER financial_analysis_clean_scan_ready
AFTER INSERT OR UPDATE OF verdict, object_version
ON private.marketplace_storage_scans
FOR EACH ROW
EXECUTE FUNCTION private.enqueue_financial_analysis_after_clean_scan();

CREATE TABLE private.assisted_financial_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  reviewed_by uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  source_payslip_ids uuid[] NOT NULL,
  source_bank_statement_id uuid NOT NULL,
  source_storage_versions jsonb NOT NULL CHECK (jsonb_typeof(source_storage_versions) = 'array' AND jsonb_array_length(source_storage_versions) = 4),
  gross_salary numeric(14,2) NOT NULL CHECK (gross_salary > 0),
  net_salary numeric(14,2) NOT NULL CHECK (net_salary > 0 AND net_salary <= gross_salary),
  payroll_deductions numeric(14,2) NOT NULL CHECK (payroll_deductions >= 0),
  external_monthly_repayments numeric(14,2) CHECK (external_monthly_repayments IS NULL OR external_monthly_repayments >= 0),
  estimated_monthly_expenses numeric(14,2) CHECK (estimated_monthly_expenses IS NULL OR estimated_monthly_expenses >= 0),
  source_scan_status text NOT NULL CHECK (source_scan_status IN ('clean','not_scanned','partial')),
  review_notes text CHECK (review_notes IS NULL OR length(review_notes) <= 1000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (cardinality(source_payslip_ids) = 3),
  CHECK (abs(gross_salary - payroll_deductions - net_salary) <= 0.05)
);

CREATE INDEX assisted_financial_reviews_user_created_idx
  ON private.assisted_financial_reviews(user_id, created_at DESC);

ALTER TABLE private.assisted_financial_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.assisted_financial_reviews FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.save_assisted_financial_review(
  _user_id uuid,
  _gross_salary numeric,
  _net_salary numeric,
  _payroll_deductions numeric,
  _external_monthly_repayments numeric DEFAULT NULL,
  _estimated_monthly_expenses numeric DEFAULT NULL,
  _review_notes text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_profile public.profiles%ROWTYPE;
  v_payslip_ids uuid[];
  v_bank_statement_id uuid;
  v_document_count integer;
  v_clean_count integer;
  v_scan_status text;
  v_source_versions jsonb;
  v_review_id uuid;
BEGIN
  PERFORM private.require_interactive_session();

  IF auth.uid() IS NULL
    OR NOT private.is_account_active()
    OR COALESCE(auth.jwt()->>'aal', '') <> 'aal2'
    OR NOT (private.has_role('admin') OR private.has_role('super_admin'))
  THEN
    RAISE EXCEPTION 'Authorized MFA admin session required' USING ERRCODE = '42501';
  END IF;

  IF _user_id IS NULL
    OR _gross_salary IS NULL OR _gross_salary::text IN ('NaN','Infinity','-Infinity') OR _gross_salary <= 0
    OR _net_salary IS NULL OR _net_salary::text IN ('NaN','Infinity','-Infinity') OR _net_salary <= 0
    OR _net_salary > _gross_salary
    OR _payroll_deductions IS NULL OR _payroll_deductions::text IN ('NaN','Infinity','-Infinity') OR _payroll_deductions < 0
    OR abs(_gross_salary - _payroll_deductions - _net_salary) > 0.05
    OR (_external_monthly_repayments IS NOT NULL AND (_external_monthly_repayments::text IN ('NaN','Infinity','-Infinity') OR _external_monthly_repayments < 0))
    OR (_estimated_monthly_expenses IS NOT NULL AND (_estimated_monthly_expenses::text IN ('NaN','Infinity','-Infinity') OR _estimated_monthly_expenses < 0))
    OR length(coalesce(_review_notes,'')) > 1000
  THEN
    RAISE EXCEPTION 'Enter valid figures that reconcile gross salary, deductions and net salary' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_profile
  FROM public.profiles
  WHERE user_id = _user_id
  FOR SHARE;

  IF NOT FOUND OR v_profile.account_status IS DISTINCT FROM 'active'
    OR COALESCE(v_profile.kyc_status,'') NOT IN ('VERIFIED','COMPLETED')
    OR private.is_privileged_role(_user_id)
  THEN
    RAISE EXCEPTION 'An active borrower with verified KYC is required' USING ERRCODE = '42501';
  END IF;

  SELECT array_agg(id ORDER BY pay_period DESC)
  INTO v_payslip_ids
  FROM (
    SELECT id, pay_period
    FROM public.kyc_documents
    WHERE user_id = _user_id
      AND document_type = 'PAYSLIP'
      AND validation_status = 'VALID'
      AND pay_period IS NOT NULL
    ORDER BY pay_period DESC, updated_at DESC, id
    LIMIT 3
  ) latest_payslips;

  IF coalesce(cardinality(v_payslip_ids),0) <> 3
    OR (SELECT count(DISTINCT d.pay_period) FROM public.kyc_documents d WHERE d.id = ANY(v_payslip_ids)) <> 3
  THEN
    RAISE EXCEPTION 'Three distinct valid payslip periods are required' USING ERRCODE = '55000';
  END IF;

  SELECT id INTO v_bank_statement_id
  FROM public.kyc_documents
  WHERE user_id = _user_id
    AND document_type = 'BANK_STATEMENT'
    AND validation_status = 'VALID'
  ORDER BY updated_at DESC, id
  LIMIT 1;

  IF v_bank_statement_id IS NULL THEN
    RAISE EXCEPTION 'A valid bank statement is required' USING ERRCODE = '55000';
  END IF;

  SELECT count(*), count(*) FILTER (WHERE s.verdict = 'clean' AND s.object_version = o.version::text)
  INTO v_document_count, v_clean_count
  FROM public.kyc_documents d
  JOIN storage.objects o
    ON o.bucket_id = 'kyc-documents'
   AND o.name = d.storage_path
  LEFT JOIN private.marketplace_storage_scans s ON s.object_id = o.id
  WHERE d.user_id = _user_id
    AND d.id = ANY(v_payslip_ids || ARRAY[v_bank_statement_id]::uuid[])
    AND d.validation_status = 'VALID'
    AND d.storage_path LIKE _user_id::text || '/%';

  IF v_document_count <> 4 THEN
    RAISE EXCEPTION 'The selected source documents are unavailable or no longer current' USING ERRCODE = '55000';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.kyc_documents d
    JOIN storage.objects o ON o.bucket_id = 'kyc-documents' AND o.name = d.storage_path
    JOIN private.marketplace_storage_scans s ON s.object_id = o.id
    WHERE d.user_id = _user_id
      AND d.id = ANY(v_payslip_ids || ARRAY[v_bank_statement_id]::uuid[])
      AND (s.verdict <> 'clean' OR s.object_version IS DISTINCT FROM o.version::text)
  ) THEN
    RAISE EXCEPTION 'A source document has a failed or stale malware scan and cannot be used' USING ERRCODE = '55000';
  END IF;

  IF v_clean_count <> 4 THEN
    RAISE EXCEPTION 'All source documents require current clean malware scans before financial review' USING ERRCODE = '55000';
  END IF;

  v_scan_status := 'clean';

  SELECT jsonb_agg(jsonb_build_object(
    'document_id', d.id,
    'storage_object_id', o.id,
    'object_version', o.version::text
  ) ORDER BY d.document_type, d.pay_period, d.id)
  INTO v_source_versions
  FROM public.kyc_documents d
  JOIN storage.objects o ON o.bucket_id = 'kyc-documents' AND o.name = d.storage_path
  WHERE d.user_id = _user_id
    AND d.id = ANY(v_payslip_ids || ARRAY[v_bank_statement_id]::uuid[])
    AND d.validation_status = 'VALID';

  INSERT INTO private.assisted_financial_reviews (
    user_id, reviewed_by, source_payslip_ids, source_bank_statement_id, source_storage_versions,
    gross_salary, net_salary, payroll_deductions,
    external_monthly_repayments, estimated_monthly_expenses,
    source_scan_status, review_notes
  ) VALUES (
    _user_id, auth.uid(), v_payslip_ids, v_bank_statement_id, v_source_versions,
    _gross_salary, _net_salary, _payroll_deductions,
    _external_monthly_repayments, _estimated_monthly_expenses,
    v_scan_status, nullif(btrim(_review_notes),'')
  )
  RETURNING id INTO v_review_id;

  INSERT INTO public.audit_logs (
    user_id, role, action_performed, record_id, table_name, new_value
  ) VALUES (
    auth.uid(),
    CASE WHEN private.has_role('super_admin') THEN 'super_admin' ELSE 'admin' END,
    'assisted_financial_review_recorded',
    v_review_id::text,
    'private.assisted_financial_reviews',
    jsonb_build_object(
      'borrower_id', _user_id,
      'source_payslip_ids', v_payslip_ids,
      'source_bank_statement_id', v_bank_statement_id,
      'source_scan_status', v_scan_status
    )
  );

  RETURN v_review_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_assisted_financial_review(_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_review private.assisted_financial_reviews%ROWTYPE;
BEGIN
  PERFORM private.require_interactive_session();

  IF auth.uid() IS NULL
    OR NOT private.is_account_active()
    OR COALESCE(auth.jwt()->>'aal', '') <> 'aal2'
    OR NOT (private.has_role('admin') OR private.has_role('super_admin'))
  THEN
    RAISE EXCEPTION 'Authorized MFA admin session required' USING ERRCODE = '42501';
  END IF;

  IF _user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.user_id = _user_id
      AND p.account_status = 'active'
      AND p.kyc_status IN ('VERIFIED','COMPLETED')
      AND NOT private.is_privileged_role(p.user_id)
  ) THEN
    RAISE EXCEPTION 'An active borrower with verified KYC is required' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_review
  FROM private.assisted_financial_reviews
  WHERE user_id = _user_id
  ORDER BY created_at DESC, id DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('state','not_reviewed');
  END IF;

  IF v_review.source_payslip_ids IS DISTINCT FROM (
    SELECT array_agg(id ORDER BY pay_period DESC)
    FROM (
      SELECT id, pay_period
      FROM public.kyc_documents
      WHERE user_id = _user_id
        AND document_type = 'PAYSLIP'
        AND validation_status = 'VALID'
        AND pay_period IS NOT NULL
      ORDER BY pay_period DESC, updated_at DESC, id
      LIMIT 3
    ) latest_payslips
  ) OR v_review.source_bank_statement_id IS DISTINCT FROM (
    SELECT id
    FROM public.kyc_documents
    WHERE user_id = _user_id
      AND document_type = 'BANK_STATEMENT'
      AND validation_status = 'VALID'
    ORDER BY updated_at DESC, id
    LIMIT 1
  ) THEN
    RETURN jsonb_build_object('state','stale');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_review.source_storage_versions) AS source(value)
    LEFT JOIN public.kyc_documents d
      ON d.id = (source.value->>'document_id')::uuid
     AND d.user_id = _user_id
    LEFT JOIN storage.objects o
      ON o.id = (source.value->>'storage_object_id')::uuid
     AND o.bucket_id = 'kyc-documents'
     AND o.name = d.storage_path
    LEFT JOIN private.marketplace_storage_scans s
      ON s.object_id = o.id
    WHERE d.id IS NULL OR d.validation_status <> 'VALID'
       OR o.id IS NULL OR o.version::text IS DISTINCT FROM source.value->>'object_version'
       OR s.object_id IS NULL OR s.verdict <> 'clean'
       OR s.object_version IS DISTINCT FROM o.version::text
  ) THEN
    RETURN jsonb_build_object('state','stale');
  END IF;

  RETURN jsonb_build_object(
    'state','reviewed',
    'review', jsonb_build_object(
      'id', v_review.id,
      'grossSalary', v_review.gross_salary,
      'netSalary', v_review.net_salary,
      'payrollDeductions', v_review.payroll_deductions,
      'externalMonthlyRepayments', v_review.external_monthly_repayments,
      'estimatedMonthlyExpenses', v_review.estimated_monthly_expenses,
      'sourceScanStatus', v_review.source_scan_status,
      'reviewNotes', v_review.review_notes,
      'reviewedAt', v_review.created_at,
      'sourcePayslipIds', v_review.source_payslip_ids,
      'sourceBankStatementId', v_review.source_bank_statement_id,
      'sourceStorageVersions', v_review.source_storage_versions
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.save_assisted_financial_review(uuid,numeric,numeric,numeric,numeric,numeric,text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_assisted_financial_review(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_assisted_financial_review(uuid,numeric,numeric,numeric,numeric,numeric,text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_assisted_financial_review(uuid) TO authenticated;

COMMIT;