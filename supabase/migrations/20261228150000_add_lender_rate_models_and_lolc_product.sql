-- Add explicit lender pricing semantics without changing existing products' current reducing-balance annual interpretation.
ALTER TABLE public.bank_products
  ADD COLUMN IF NOT EXISTS interest_rate_period text NOT NULL DEFAULT 'annual',
  ADD COLUMN IF NOT EXISTS interest_calculation_method text NOT NULL DEFAULT 'reducing_balance',
  ADD COLUMN IF NOT EXISTS min_term_months integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS rate_status text NOT NULL DEFAULT 'unverified';

ALTER TABLE public.bank_products
  DROP CONSTRAINT IF EXISTS bank_products_interest_rate_period_check,
  ADD CONSTRAINT bank_products_interest_rate_period_check
    CHECK (interest_rate_period IN ('annual', 'monthly')),
  DROP CONSTRAINT IF EXISTS bank_products_interest_calculation_method_check,
  ADD CONSTRAINT bank_products_interest_calculation_method_check
    CHECK (interest_calculation_method IN ('flat', 'reducing_balance')),
  DROP CONSTRAINT IF EXISTS bank_products_min_term_months_check,
  ADD CONSTRAINT bank_products_min_term_months_check
    CHECK (min_term_months >= 1 AND min_term_months <= max_term_months),
  DROP CONSTRAINT IF EXISTS bank_products_rate_status_check,
  ADD CONSTRAINT bank_products_rate_status_check
    CHECK (rate_status IN ('unverified', 'indicative', 'partner_confirmed'));

-- LOLC payroll product uses the publicly indicated 2.1% monthly flat benchmark.
-- Mark pricing as indicative pending written lender confirmation; do not represent it as a binding quote.
DO $$
DECLARE
  v_product_id uuid;
BEGIN
  SELECT id INTO v_product_id
  FROM public.bank_products
  WHERE lower(trim(bank_name)) = lower('LOLC Finance Zambia')
    AND product_type = 'loan_microfinance'
  ORDER BY created_at, id
  LIMIT 1;

  IF v_product_id IS NULL THEN
    INSERT INTO public.bank_products (
      bank_name, product_type, interest_rate, interest_rate_period,
      interest_calculation_method, min_term_months, max_term_months,
      min_amount, max_amount, processing_days, active, rate_status
    ) VALUES (
      'LOLC Finance Zambia', 'loan_microfinance', 2.1, 'monthly',
      'flat', 6, 60, 3000, 400000, 1, true, 'indicative'
    );
  ELSE
    UPDATE public.bank_products
    SET interest_rate = 2.1,
        interest_rate_period = 'monthly',
        interest_calculation_method = 'flat',
        min_term_months = 6,
        max_term_months = 60,
        min_amount = 3000,
        max_amount = 400000,
        processing_days = 1,
        active = true,
        rate_status = 'indicative'
    WHERE id = v_product_id;
  END IF;
END;
$$;


-- Extend the existing bank-product audit trigger to record changes to the new pricing fields.
DO $audit$
DECLARE
  v_definition text := pg_get_functiondef('public.audit_bank_product_change()'::regprocedure);
BEGIN
  v_definition := replace(
    v_definition,
    'IF OLD.interest_rate IS DISTINCT FROM NEW.interest_rate THEN changed_fields := changed_fields || jsonb_build_object(''interest_rate'', true); END IF;',
    'IF OLD.interest_rate IS DISTINCT FROM NEW.interest_rate THEN changed_fields := changed_fields || jsonb_build_object(''interest_rate'', true); END IF;
    IF OLD.interest_rate_period IS DISTINCT FROM NEW.interest_rate_period THEN changed_fields := changed_fields || jsonb_build_object(''interest_rate_period'', true); END IF;
    IF OLD.interest_calculation_method IS DISTINCT FROM NEW.interest_calculation_method THEN changed_fields := changed_fields || jsonb_build_object(''interest_calculation_method'', true); END IF;
    IF OLD.min_term_months IS DISTINCT FROM NEW.min_term_months THEN changed_fields := changed_fields || jsonb_build_object(''min_term_months'', true); END IF;
    IF OLD.rate_status IS DISTINCT FROM NEW.rate_status THEN changed_fields := changed_fields || jsonb_build_object(''rate_status'', true); END IF;'
  );
  IF position('interest_rate_period' in v_definition) = 0 THEN RAISE EXCEPTION 'Bank-product pricing audit fields were not added'; END IF;
  EXECUTE v_definition;
END;
$audit$;

-- Keep the server-generated handoff authorization consistent with the lender's configured rate basis.
DO $$
DECLARE
  v_signature regprocedure := to_regprocedure('private.authorize_application_handoff_internal(uuid,uuid,numeric,integer,text)');
  v_definition text;
BEGIN
  IF v_signature IS NOT NULL THEN
    v_definition := pg_get_functiondef(v_signature);
    IF position('Annual interest rate: %s%%' in v_definition) > 0 THEN
      v_definition := replace(
        v_definition,
        'Annual interest rate: %s%%',
        $replacement$Interest rate: %s%% per ' || v_product.interest_rate_period || ' (' || v_product.interest_calculation_method || ')$replacement$
      );
      EXECUTE v_definition;
    END IF;
  END IF;
END;
$$;
